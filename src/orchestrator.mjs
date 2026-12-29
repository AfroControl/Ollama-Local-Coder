import fs from 'node:fs/promises';
import path from 'node:path';
import { checkpoint, getDiffStat, prepareWorkBranch, rollbackStep } from './git-guard.mjs';
import { recommendModelsFromInstalled } from './model-catalog.mjs';
import { applyPatchBatch, assertSafeRepoPath } from './patch-engine.mjs';
import { discoverRelevantFiles, resolveCandidatePath } from './path-resolver.mjs';
import { runWebResearch } from './web-research.mjs';

const PLAN_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    verify_command: { type: 'string' },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          description: { type: 'string' },
          files: { type: 'array', items: { type: 'string' } },
          action: { type: 'string', enum: ['edit', 'create', 'mixed'] },
        },
        required: ['id', 'description', 'files', 'action'],
        additionalProperties: false,
      },
    },
  },
  required: ['summary', 'verify_command', 'steps'],
  additionalProperties: false,
};

const PATCH_SCHEMA = {
  type: 'object',
  properties: {
    operations: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['edit', 'create'] },
          path: { type: 'string' },
          search: { type: 'string' },
          replace: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['type', 'path'],
        additionalProperties: false,
      },
    },
    notes: { type: 'string' },
  },
  required: ['operations', 'notes'],
  additionalProperties: false,
};

/**
 * Parse a command string into { command, args } without shell interpolation.
 */
export function parseCommandString(cmdStr) {
  if (typeof cmdStr !== 'string' || !cmdStr.trim()) return null;
  const tokens = [];
  let current = '';
  let quote = null;
  let escaping = false;

  for (const ch of cmdStr.trim()) {
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  if (tokens.length === 0) return null;
  if (tokens.length >= 4 && tokens[0] === 'cd' && (tokens[2] === '&&' || tokens[2] === ';')) {
    return { command: tokens[3], args: tokens.slice(4), cwdSubdir: tokens[1] };
  }
  if (tokens.length >= 3 && tokens[0] === 'cd' && tokens[1].endsWith(';') && tokens[1].length > 1) {
    return { command: tokens[2], args: tokens.slice(3), cwdSubdir: tokens[1].slice(0, -1) };
  }
  return { command: tokens[0], args: tokens.slice(1) };
}

export async function resolveVerifyCwd(repoDir, parsedVerify) {
  if (!parsedVerify?.cwdSubdir) return repoDir;
  const { absPath } = await assertSafeRepoPath(repoDir, parsedVerify.cwdSubdir);
  return absPath;
}

export async function resolveVerifyCommandForStep({
  repoDir,
  parsedVerify,
  effectiveVerifyStr = '',
  remainingSteps = [],
}) {
  if (!parsedVerify || !Array.isArray(remainingSteps) || remainingSteps.length === 0) {
    return { parsedVerify, displayCommand: effectiveVerifyStr, deferred: false };
  }

  const futureMissing = [];
  const seen = new Set();
  for (const st of remainingSteps) {
    for (const rel of Array.isArray(st?.files) ? st.files : []) {
      const clean = normalizeRelScopePath(rel);
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      try {
        await fs.access(path.resolve(repoDir, clean));
      } catch {
        futureMissing.push(clean);
      }
    }
  }

  if (futureMissing.length === 0) {
    return { parsedVerify, displayCommand: effectiveVerifyStr, deferred: false };
  }

  const args = Array.isArray(parsedVerify.args) ? parsedVerify.args : [];
  const referencesMissingFutureFile = futureMissing.some((rel) => {
    const base = path.posix.basename(rel);
    const stem = base.replace(/\.[^.]+$/, '');
    const lowerRel = rel.toLowerCase();
    const lowerBase = base.toLowerCase();
    const lowerStem = stem.toLowerCase();
    for (let i = 0; i < args.length; i += 1) {
      const arg = String(args[i] || '').replace(/\\/g, '/').toLowerCase();
      if (!arg) continue;
      if (arg === lowerRel || arg.endsWith(`/${lowerRel}`) || arg === lowerBase || arg.endsWith(`/${lowerBase}`)) {
        return true;
      }
      if (lowerStem && (arg === lowerStem || arg.endsWith(`.${lowerStem}`))) {
        return true;
      }
    }
    return false;
  });

  if (!referencesMissingFutureFile) {
    return { parsedVerify, displayCommand: effectiveVerifyStr, deferred: false };
  }

  if (/gradlew(\.bat)?$/i.test(String(parsedVerify.command || ''))) {
    const compileArgs = [];
    for (let i = 0; i < args.length; i += 1) {
      const arg = String(args[i] || '');
      if (arg === '--tests') {
        i += 1;
        continue;
      }
      if (arg.startsWith('--tests=')) {
        continue;
      }
      const unitMatch = arg.match(/^(.*):test([A-Za-z0-9]+)UnitTest$/);
      if (unitMatch) {
        compileArgs.push(`${unitMatch[1]}:compile${unitMatch[2]}Kotlin`);
        continue;
      }
      const modTestMatch = arg.match(/^(.*):test$/);
      if (modTestMatch) {
        compileArgs.push(`${modTestMatch[1]}:compileKotlin`);
        continue;
      }
      if (arg === 'test') {
        compileArgs.push('compileKotlin');
        continue;
      }
      compileArgs.push(arg);
    }
    if (compileArgs.length > 0) {
      return {
        parsedVerify: { ...parsedVerify, args: compileArgs },
        displayCommand: [parsedVerify.command, ...compileArgs].join(' '),
        deferred: true,
      };
    }
  }

  return { parsedVerify: null, displayCommand: '', deferred: true };
}

function isNoOpStepDescription(desc) {
  return /\b(ensure|verify|confirm|keep|leave)\b.{0,120}\b(no changes?|unchanged|untouched|unmodified|not modified|remains?\s+unchanged)\b/i.test(
    String(desc || '')
  );
}

function normalizeRelScopePath(p) {
  return String(p || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

function parseGeneratedJson(res, label) {
  if (res && typeof res === 'object' && !Array.isArray(res)) {
    if (res.parsed && typeof res.parsed === 'object') return res.parsed;
    if (typeof res.response !== 'string' && typeof res.raw !== 'string') {
      return res;
    }
  }
  const raw =
    typeof res === 'string'
      ? res.trim()
      : typeof res?.response === 'string'
        ? res.response.trim()
        : typeof res?.raw === 'string'
          ? res.raw.trim()
          : '';
  const cleaned = raw
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!cleaned) {
    throw new Error(`${label} returned an empty response.`);
  }
  try {
    return JSON.parse(cleaned);
  } catch (err) {
    throw new Error(`${label} returned invalid JSON: ${err.message}`);
  }
}

const EXCERPT_STOP_WORDS = new Set([
  'this', 'that', 'with', 'from', 'into', 'file', 'files', 'step', 'steps',
  'edit', 'create', 'update', 'function', 'class', 'return', 'import', 'const',
  'export', 'async', 'await', 'void', 'true', 'false', 'null', 'none', 'when',
  'where', 'should', 'using', 'only', 'make', 'sure', 'also', 'need', 'code',
]);

function extractHintKeywords(text) {
  if (!text || typeof text !== 'string') return [];
  const matches = text.match(/[A-Za-z_][A-Za-z0-9_]{3,}/g) || [];
  const seen = new Set();
  const keywords = [];
  for (const raw of matches) {
    const lower = raw.toLowerCase();
    if (EXCERPT_STOP_WORDS.has(lower) || seen.has(lower)) continue;
    seen.add(lower);
    keywords.push(lower);
    if (keywords.length >= 24) break;
  }
  return keywords;
}

function mergeLineRanges(ranges) {
  if (ranges.length === 0) return [];
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const merged = [[sorted[0][0], sorted[0][1]]];
  for (let i = 1; i < sorted.length; i += 1) {
    const [s, e] = sorted[i];
    const last = merged[merged.length - 1];
    if (s <= last[1] + 2) {
      last[1] = Math.max(last[1], e);
    } else {
      merged.push([s, e]);
    }
  }
  return merged;
}

export function formatNumberedFileSnippet(relPath, content, maxChars = 12000, hintText = '') {
  const lines = content.split('\n');
  const numberedLines = lines.map((l, idx) => `${idx + 1}: ${l}`);
  const numbered = numberedLines.join('\n');
  if (numbered.length <= maxChars) {
    return `FILE: ${relPath}\n\`\`\`\n${numbered}\n\`\`\``;
  }

  const keywords = extractHintKeywords(hintText);
  if (keywords.length > 0) {
    const scored = [];
    for (let idx = 0; idx < lines.length; idx += 1) {
      const lower = lines[idx].toLowerCase();
      if (!lower.trim()) continue;
      let score = 0;
      for (const kw of keywords) {
        if (lower.includes(kw)) score += 1;
      }
      if (score > 0) scored.push({ idx, score });
    }

    if (scored.length > 0) {
      scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
      const budget = Math.max(1200, maxChars - 1200);
      const headerEnd = Math.min(
        lines.length - 1,
        Math.max(4, Math.min(34, Math.floor((maxChars * 0.25) / 80)))
      );
      const chosen = [[0, headerEnd]];

      const renderRanges = (ranges) => {
        const merged = mergeLineRanges(ranges);
        const parts = [];
        for (let r = 0; r < merged.length; r += 1) {
          const [s, e] = merged[r];
          if (r > 0) {
            const prevEnd = merged[r - 1][1];
            parts.push(`... (lines ${prevEnd + 2}-${s} omitted) ...`);
          } else if (s > 0) {
            parts.push(`... (lines 1-${s} omitted) ...`);
          }
          parts.push(numberedLines.slice(s, e + 1).join('\n'));
          if (r === merged.length - 1 && e < lines.length - 1) {
            parts.push(`... (lines ${e + 2}-${lines.length} omitted) ...`);
          }
        }
        return parts.join('\n');
      };

      const maxWindowChars = Math.max(budget, maxChars);
      let currentLen = renderRanges(chosen).length;

      const radii = maxChars >= 8000 ? [22, 12, 6, 2] : [12, 6, 3, 1, 0];
      for (const hit of scored) {
        let added = false;
        for (const radius of radii) {
          const winStart = Math.max(0, hit.idx - radius);
          const winEnd = Math.min(lines.length - 1, hit.idx + radius);
          const candidate = [...chosen, [winStart, winEnd]];
          const candidateLen = renderRanges(candidate).length;
          if (candidateLen <= maxWindowChars && (currentLen < budget || chosen.length === 1)) {
            chosen.length = 0;
            chosen.push(...mergeLineRanges(candidate));
            currentLen = candidateLen;
            added = true;
            break;
          }
        }
        if (added && currentLen >= budget && chosen.length >= 2) break;
      }

      // Include a compact tail range if budget permits
      if (lines.length > 40) {
        const tailRange = [Math.max(0, lines.length - 20), lines.length - 1];
        const withTail = mergeLineRanges([...chosen, tailRange]);
        if (renderRanges(withTail).length <= maxChars) {
          chosen.length = 0;
          chosen.push(...withTail);
        }
      }

      const body = renderRanges(chosen);
      if (body.length <= maxChars) {
        return `FILE: ${relPath} (excerpted — edit only visible lines)\n\`\`\`\n${body}\n\`\`\``;
      }
      return `FILE: ${relPath} (excerpted — edit only visible lines)\n\`\`\`\n${body.slice(0, maxChars)}\n\`\`\``;
    }
  }

  const head = numbered.slice(0, Math.floor(maxChars * 0.6));
  const tail = numbered.slice(-Math.floor(maxChars * 0.35));
  return `FILE: ${relPath} (truncated)\n\`\`\`\n${head}\n...\n${tail}\n\`\`\``;
}

async function loadStepFiles(repoDir, files, maxCharsPerFile, hintText = '') {
  const blocks = [];
  for (const rel of files) {
    try {
      const { absPath, relPath } = await assertSafeRepoPath(repoDir, rel);
      const text = await fs.readFile(absPath, 'utf8');
      blocks.push(formatNumberedFileSnippet(relPath, text, maxCharsPerFile, hintText));
    } catch (err) {
      if (err?.code === 'ENOENT') {
        blocks.push(`FILE: ${rel} (does not exist yet; use type: "create" with full "content")`);
      } else {
        blocks.push(`FILE: ${rel} (unreadable: ${err.message})`);
      }
    }
  }
  return blocks.join('\n\n');
}

function resolveStepFiles(step, knownPaths, repoDir) {
  const resolved = [];
  const seen = new Set();
  for (const fp of Array.isArray(step.files) ? step.files : []) {
    const r = resolveCandidatePath(fp, knownPaths, repoDir);
    if (r.resolved && !seen.has(r.resolved)) {
      seen.add(r.resolved);
      resolved.push(r.resolved);
    } else if (!r.resolved && (step.action === 'create' || step.action === 'mixed')) {
      const clean = String(fp || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
      if (clean && !clean.startsWith('..') && !path.isAbsolute(clean) && !seen.has(clean)) {
        seen.add(clean);
        resolved.push(clean);
      }
    }
  }
  return resolved;
}

/**
 * Deterministic 14B -> 7B state-machine orchestrator:
 *   Discover (0-token repo_map + semantic search)
 *   -> Extract (7B)
 *   -> Plan (14B JSON + optional [y/N] confirmation)
 *   -> GitGuard (branch local-coder/*)
 *   -> Implement & Verify loop (7B x2 -> 14B x1 -> rollback on failure)
 *   -> Final Review (14B ollama_review_changes)
 */
export async function runOrchestratedTask(options) {
  const {
    mcpClient,
    repoDir: rawRepoDir,
    task,
    specText = '',
    explicitFiles = [],
    verifyCmd = '',
    dryRun = false,
    allowDirty = false,
    yes = false,
    maxSteps = 5,
    maxMinutes = 15,
    numCtx = 8192,
    codeModel: codeModelOverride,
    verifyModel: verifyModelOverride,
    confirmPlan = null,
    onEvent = () => {},
    web = false,
    webQuery = '',
    webProvider = '',
    fetchImpl = undefined,
    webEnv = process.env,
    reuseBranchInfo = null,
    skipFinalReview = false,
    abortSignal = null,
  } = options;

  const isAborted = () => Boolean(abortSignal?.aborted);
  const makeCancelledReport = (reason = 'Cancelled by user.') => ({
    status: 'cancelled',
    mode: 'run',
    repoDir,
    task,
    branch: branchInfo,
    plan,
    steps: stepResults,
    review: null,
    diffStat: '',
    blockedReason: reason,
    webResearch,
    models: { code: codeModel, verify: verifyModel },
    durationMs: Date.now() - startedAt,
  });

  const startedAt = Date.now();
  const repoDir = path.resolve(rawRepoDir);
  const deadlineMs = startedAt + Math.max(1, maxMinutes) * 60_000;
  const stepResults = [];
  let branchInfo = reuseBranchInfo || null;
  let plan = null;
  let review = null;
  let diffStat = '';
  let blockedReason = null;
  let webResearch = null;

  const emit = (stage, detail = {}) => {
    onEvent({ stage, elapsedMs: Date.now() - startedAt, ...detail });
  };

  // Resolve active role models from ollama_status unless overridden
  const status = await mcpClient.callToolJson('ollama_status', {}, 30000);
  let codeModel = codeModelOverride || status?.roleModels?.code || status?.defaultModel;
  let verifyModel = verifyModelOverride || status?.roleModels?.verify || codeModel;

  if (
    !codeModelOverride &&
    !verifyModelOverride &&
    Array.isArray(status?.installedModels) &&
    status.installedModels.length > 0 &&
    codeModel &&
    verifyModel &&
    codeModel === verifyModel
  ) {
    const { suggested } = recommendModelsFromInstalled(status.installedModels, status?.roleModels || {});
    if (
      suggested.codeModel &&
      suggested.verifyModel &&
      (suggested.codeModel !== codeModel || suggested.verifyModel !== verifyModel)
    ) {
      codeModel = suggested.codeModel;
      verifyModel = suggested.verifyModel;
    }
  }

  emit('models_resolved', { code: codeModel, verify: verifyModel });

  if (isAborted()) return makeCancelledReport();

  // Stage 1: Discover (0 LLM tokens + optional nomic-embed-text)
  emit('discover_start', { repoDir, models: { code: codeModel, verify: verifyModel } });
  const discovery = await discoverRelevantFiles({
    mcpClient,
    repoDir,
    task,
    specText,
    explicitFiles,
    topK: 6,
  });
  emit('discover_done', {
    files: discovery.files,
    knownCount: discovery.knownPaths.length,
    unresolvedHints: discovery.unresolvedHints,
  });

  // Optional Stage 1.5: Bounded read-only web research (Tavily / Brave)
  if (web) {
    const query = String(webQuery || task || '').trim();
    emit('web_research_start', { model: codeModel, query });
    try {
      webResearch = await runWebResearch({
        mcpClient,
        query,
        model: codeModel,
        numCtx,
        provider: webProvider,
        env: webEnv,
        abortSignal,
        ...(fetchImpl ? { fetchImpl } : {}),
      });
      if (isAborted()) return makeCancelledReport();
      emit('web_research_done', {
        ok: Boolean(webResearch.ok),
        provider: webResearch.provider || null,
        skipped: Boolean(webResearch.skipped),
        sources: webResearch.sources || [],
        reason: webResearch.reason || null,
      });
    } catch (err) {
      if (isAborted()) return makeCancelledReport();
      webResearch = {
        enabled: true,
        ok: false,
        skipped: false,
        reason: err.message,
        query,
        summaryText: '',
        sources: [],
      };
      emit('web_research_warning', { error: err.message });
    }
  }

  // Stage 2: Extract (7B)
  let extractedSummary = '';
  const extractTargets = discovery.files.slice(0, 5);
  if (extractTargets.length > 0) {
    emit('extract_start', { model: codeModel, files: extractTargets });
    try {
      const extractRes = await mcpClient.callToolJson(
        'ollama_extract',
        {
          root_dir: repoDir,
          files: extractTargets,
          question: `Summarize the exact relevant symbols, signatures, behavior, and line ranges needed for this task: ${task}`,
          deep: false,
          think: false,
          num_ctx: numCtx,
        },
        240000
      );
      extractedSummary = JSON.stringify(
        {
          answer: extractRes?.answer || '',
          excerpts: extractRes?.excerpts || [],
        },
        null,
        2
      );
      emit('extract_done', { found: Boolean(extractRes?.found) });
    } catch (err) {
      if (isAborted()) return makeCancelledReport();
      emit('extract_warning', { error: err.message });
    }
  }

  // Build explicit target list (including brand-new files not yet on disk)
  const explicitTargets = [];
  const seenExplicit = new Set();
  for (const rawFp of Array.isArray(explicitFiles) ? explicitFiles : []) {
    const clean = normalizeRelScopePath(rawFp);
    if (!clean || clean.startsWith('..') || path.isAbsolute(clean) || seenExplicit.has(clean)) continue;
    seenExplicit.add(clean);
    let exists = false;
    try {
      await fs.access(path.resolve(repoDir, clean));
      exists = true;
    } catch {
      exists = false;
    }
    explicitTargets.push({ path: clean, exists });
  }

  // Stage 3: Plan (14B, strict JSON)
  emit('plan_start', { model: verifyModel });
  const planPrompt = [
    `Create a minimal, concrete execution plan (at most ${Math.max(1, maxSteps)} steps) for the following coding task.`,
    `Task:\n${task}`,
    specText ? `Specification:\n${specText.slice(0, 6000)}` : '',
    verifyCmd
      ? `Required verify command (copy verbatim into verify_command): ${verifyCmd}`
      : 'Suggest a safe verify_command (e.g. "node --test", "./gradlew test", "pytest") or empty string if none applies.',
    explicitTargets.length > 0
      ? `Required target files from task/phase spec (COPY these EXACT relative paths verbatim — do NOT invent alternative packages or directories, and do NOT add steps for files outside this list):\n${explicitTargets.map((t) => `- ${t.path} (${t.exists ? 'existing file — use action: "edit"' : 'NEW file — use action: "create"'})`).join('\n')}`
      : '',
    `Resolved candidate files:\n${discovery.files.map((f) => `- ${f}`).join('\n') || '(none)'}`,
    discovery.knownPaths.length > 0
      ? `Known repository paths (sample):\n${discovery.knownPaths.slice(0, 80).join('\n')}`
      : '',
    extractedSummary ? `Extracted context:\n${extractedSummary.slice(0, 4000)}` : '',
    webResearch?.ok && webResearch.summaryText ? webResearch.summaryText : '',
    'Rules: Use ONLY exact relative paths from the repository for existing files. Prefer minimal edits (1-3 files). Do not invent nonexistent paths unless action is "create". NEVER create no-op steps whose goal is to leave a file unchanged, verify no changes, or "ensure X remains unchanged"; every step MUST actually create or edit at least one file.',
  ]
    .filter(Boolean)
    .join('\n\n');

  let planRes;
  try {
    planRes = await mcpClient.callToolJson(
      'ollama_generate',
      {
        model: verifyModel,
        system:
          'You are a careful local software architect. Output a minimal, executable JSON plan strictly matching the schema.',
        prompt: planPrompt,
        format: PLAN_SCHEMA,
        validate_json: true,
        think: false,
        temperature: 0.1,
        num_ctx: numCtx,
        max_tokens: 2048,
      },
      600000
    );
  } catch (err) {
    if (isAborted()) return makeCancelledReport();
    throw err;
  }
  if (isAborted()) return makeCancelledReport();

  const rawPlan = parseGeneratedJson(planRes, 'Plan generator');
  let normalizedSteps = (Array.isArray(rawPlan.steps) ? rawPlan.steps : [])
    .slice(0, Math.max(1, maxSteps))
    .map((s, idx) => ({
      description: String(s.description || `Step ${idx + 1}`).trim(),
      action: s.action === 'create' || s.action === 'mixed' ? s.action : 'edit',
      files: resolveStepFiles(s, discovery.knownPaths, repoDir),
    }))
    .filter((s) => s.files.length > 0)
    .filter((s) => !(s.action === 'edit' && isNoOpStepDescription(s.description)))
    .map((s, idx) => ({ id: idx + 1, ...s }));

  // Remap hallucinated basenames and drop extraneous steps when explicitFiles are provided
  if (explicitTargets.length > 0 && normalizedSteps.length > 0) {
    const explicitSet = new Set(explicitTargets.map((t) => t.path));
    const existsByPath = new Map(explicitTargets.map((t) => [t.path, t.exists]));
    const baseCounts = new Map();
    const byBasename = new Map();
    for (const t of explicitTargets) {
      const base = path.posix.basename(t.path).toLowerCase();
      baseCounts.set(base, (baseCounts.get(base) || 0) + 1);
      byBasename.set(base, t.path);
    }
    for (const [base, count] of baseCounts.entries()) {
      if (count > 1) byBasename.delete(base);
    }

    const remapped = normalizedSteps
      .map((s) => {
        const seenStepFiles = new Set();
        const mappedFiles = [];
        for (const fp of s.files) {
          const norm = normalizeRelScopePath(fp);
          const candidate = explicitSet.has(norm)
            ? norm
            : byBasename.get(path.posix.basename(norm).toLowerCase()) || norm;
          if (explicitSet.has(candidate) && !seenStepFiles.has(candidate)) {
            seenStepFiles.add(candidate);
            mappedFiles.push(candidate);
          }
        }
        if (mappedFiles.length === 0) return null;
        const allNew = mappedFiles.every((fp) => existsByPath.get(fp) === false);
        const action = allNew && s.action === 'edit' ? 'create' : s.action;
        return { ...s, action, files: mappedFiles };
      })
      .filter(Boolean);

    if (remapped.length > 0) {
      normalizedSteps = remapped.map((s, idx) => ({ ...s, id: idx + 1 }));
    }
  }

  if (normalizedSteps.length === 0) {
    return {
      status: 'failed',
      mode: 'run',
      repoDir,
      task,
      branch: null,
      plan: { summary: rawPlan.summary || '', verify_command: verifyCmd || rawPlan.verify_command || '', steps: [] },
      steps: [],
      review: null,
      diffStat: '',
      blockedReason: 'Planner returned zero valid target files.',
      webResearch,
      models: { code: codeModel, verify: verifyModel },
      durationMs: Date.now() - startedAt,
    };
  }

  const effectiveVerifyStr = verifyCmd || String(rawPlan.verify_command || '').trim();
  const parsedVerify = parseCommandString(effectiveVerifyStr);

  plan = {
    summary: String(rawPlan.summary || task).trim(),
    verify_command: effectiveVerifyStr,
    steps: normalizedSteps,
  };
  emit('plan_done', { plan });

  // Interactive confirmation before modifying git/disk
  if (!yes && !dryRun && typeof confirmPlan === 'function') {
    const approved = await confirmPlan(plan);
    if (!approved) {
      return {
        status: 'cancelled',
        mode: 'run',
        repoDir,
        task,
        branch: null,
        plan,
        steps: [],
        review: null,
        diffStat: '',
        blockedReason: 'Cancelled by user before execution.',
        webResearch,
        models: { code: codeModel, verify: verifyModel },
        durationMs: Date.now() - startedAt,
      };
    }
  }

  // Stage 4: GitGuard branch creation (or reuse shared plan-dir branch)
  if (reuseBranchInfo) {
    branchInfo = reuseBranchInfo;
  } else {
    branchInfo = await prepareWorkBranch({
      repoDir,
      slug: task,
      allowDirty,
      dryRun,
    });
  }
  emit('branch_ready', branchInfo);

  // Stage 5: Implement & Verify loop (7B x2 -> 14B x1 -> rollback)
  let committedSteps = 0;

  for (let stepIdx = 0; stepIdx < plan.steps.length; stepIdx += 1) {
    const step = plan.steps[stepIdx];
    if (isAborted()) {
      blockedReason = 'Cancelled by user.';
      return makeCancelledReport(blockedReason);
    }
    if (Date.now() > deadlineMs) {
      blockedReason = `Time budget exceeded (${maxMinutes} min) before step ${step.id}.`;
      emit('budget_exceeded', { stepId: step.id, blockedReason });
      break;
    }

    const attemptsPlan = [
      { attempt: 1, model: codeModel, role: 'code' },
      { attempt: 2, model: codeModel, role: 'code' },
      ...(verifyModel && verifyModel !== codeModel
        ? [{ attempt: 3, model: verifyModel, role: 'verify' }]
        : [{ attempt: 3, model: codeModel, role: 'code' }]),
    ];

    let feedback = '';
    let stepSucceeded = false;
    let lastTouched = [];
    let lastCreated = [];
    let lastDiffs = [];
    let attemptsUsed = 0;
    let lastModelUsed = codeModel;
    let lastError = null;

    for (const { attempt, model, role } of attemptsPlan) {
      if (isAborted()) {
        if (!dryRun && (lastTouched.length > 0 || lastCreated.length > 0)) {
          await rollbackStep({ repoDir, touchedFiles: lastTouched, createdFiles: lastCreated, allowDirty });
        }
        return makeCancelledReport('Cancelled by user during step execution.');
      }
      if (Date.now() > deadlineMs) {
        blockedReason = `Time budget exceeded (${maxMinutes} min) during step ${step.id}.`;
        lastError = blockedReason;
        break;
      }

      attemptsUsed = attempt;
      lastModelUsed = model;
      emit('step_attempt_start', {
        stepId: step.id,
        attempt,
        model,
        role,
        description: step.description,
        files: step.files || [],
      });

      const maxCharsPerFile = Math.max(
        8000,
        Math.min(18000, Math.floor((numCtx * 3) / Math.max(1, (step.files || []).length)))
      );
      const hintText = [step.description, task, feedback].filter(Boolean).join('\n');
      const fileContext = await loadStepFiles(repoDir, step.files, maxCharsPerFile, hintText);
      const patchMaxTokens =
        role === 'verify'
          ? 4096
          : step.action === 'create' || step.action === 'mixed'
            ? numCtx <= 4096
              ? 3072
              : 6144
            : 3072;
      const patchPrompt = [
        `Implement step ${step.id} of the plan using exact surgical SEARCH/REPLACE edits.`,
        `Overall task:\n${task}`,
        `Step goal:\n${step.description}`,
        specText ? `Spec excerpt:\n${specText.slice(0, 3000)}` : '',
        extractedSummary ? `Relevant codebase context (read-only reference):\n${extractedSummary.slice(0, 2500)}` : '',
        webResearch?.ok && webResearch.summaryText ? webResearch.summaryText : '',
        feedback ? `Previous attempt failed — fix this exact error:\n${feedback.slice(0, 3000)}` : '',
        `Current file contents (line numbers are for reference only — do NOT include line numbers in search/replace/content):\n\n${fileContext}`,
        [
          'Strict output rules:',
          '- For existing files, use type: "edit" with exact verbatim "search" and "replace" strings (must match exactly ONE location).',
          '- ONLY emit operations for paths assigned to this step; never modify unrelated files outside this step.',
          '- Never pass an empty "search" for type: "edit"; to append to a file, copy the last 2-3 existing lines into "search" and repeat them followed by the new lines in "replace".',
          '- Never include line number prefixes like "1: " inside "search", "replace", or "content".',
          '- For brand-new files only, use type: "create" with full "content".',
          '- Keep changes minimal and strictly scoped to the step goal.',
        ].join('\n'),
      ]
        .filter(Boolean)
        .join('\n\n');

      let patchPayload;
      try {
        const genRes = await mcpClient.callToolJson(
          'ollama_generate',
          {
            model,
            system:
              'You are a surgical code editor. Return ONLY valid JSON matching the schema with exact SEARCH/REPLACE edits.',
            prompt: patchPrompt,
            format: PATCH_SCHEMA,
            validate_json: true,
            think: false,
            temperature: 0.1,
            num_ctx: numCtx,
            max_tokens: patchMaxTokens,
          },
          role === 'verify' ? 600000 : 240000
        );
        patchPayload = parseGeneratedJson(genRes, `Patch generator (${model})`);
      } catch (err) {
        if (isAborted()) return makeCancelledReport('Cancelled by user during step execution.');
        lastError = err.message;
        const truncatedHint = /unterminated|unexpected end/i.test(err.message)
          ? ' (Output was truncated mid-JSON. Keep code/comments concise and avoid repetitive boilerplate so the JSON completes cleanly.)'
          : '';
        feedback = `Patch generation error: ${err.message}${truncatedHint}`;
        emit('step_attempt_failed', { stepId: step.id, attempt, phase: 'generate', error: err.message });
        continue;
      }

      const plannedOps = Array.isArray(patchPayload?.operations) ? patchPayload.operations : [];
      const allowedFiles = new Set((step.files || []).map(normalizeRelScopePath));
      const outOfScopeOp = plannedOps.find((op) => {
        const normPath = normalizeRelScopePath(op?.path);
        return !normPath || !allowedFiles.has(normPath);
      });
      if (outOfScopeOp) {
        const badPath = normalizeRelScopePath(outOfScopeOp?.path) || '(empty)';
        lastError = `Scope error: operation targets "${badPath}" which is outside this step's assigned files (${step.files.join(', ')}). Only emit operations for the assigned files.`;
        feedback = lastError;
        emit('step_attempt_failed', { stepId: step.id, attempt, phase: 'scope', error: lastError });
        continue;
      }

      emit('patch_apply_start', {
        stepId: step.id,
        attempt,
        operations: plannedOps.length,
      });
      const patchResult = await applyPatchBatch({
        repoDir,
        operations: plannedOps,
        dryRun,
      });

      if (!patchResult.ok) {
        lastError = patchResult.error;
        feedback = `Patch validation error (${patchResult.code}): ${patchResult.error}`;
        emit('step_attempt_failed', { stepId: step.id, attempt, phase: 'patch', error: patchResult.error });
        continue;
      }

      lastTouched = patchResult.touchedFiles;
      lastCreated = patchResult.createdFiles;
      lastDiffs = patchResult.diffs;

      if (dryRun) {
        stepSucceeded = true;
        emit('step_dry_run_ok', { stepId: step.id, touchedFiles: lastTouched, diffs: lastDiffs });
        break;
      }

      // Verify step when verify command is configured (defer missing future-step test filters)
      const stepVerify = await resolveVerifyCommandForStep({
        repoDir,
        parsedVerify,
        effectiveVerifyStr,
        remainingSteps: plan.steps.slice(stepIdx + 1),
      });
      if (stepVerify.deferred) {
        emit('verify_deferred', {
          stepId: step.id,
          originalCommand: effectiveVerifyStr,
          effectiveCommand: stepVerify.displayCommand || '(skipped until test file is created)',
        });
      }
      if (stepVerify.parsedVerify) {
        emit('verify_start', { stepId: step.id, attempt, command: stepVerify.displayCommand });
        let verifyRes;
        try {
          const verifyCwd = await resolveVerifyCwd(repoDir, stepVerify.parsedVerify);
          verifyRes = await mcpClient.callToolJson(
            'ollama_run_and_triage',
            {
              cwd: verifyCwd,
              command: stepVerify.parsedVerify.command,
              args: stepVerify.parsedVerify.args,
              think: false,
              num_ctx: numCtx,
            },
            360000
          );
        } catch (err) {
          await rollbackStep({
            repoDir,
            touchedFiles: lastTouched,
            createdFiles: lastCreated,
            allowDirty,
          });
          if (isAborted()) return makeCancelledReport('Cancelled by user during verification.');
          lastError = err.message;
          feedback = `Verify runner error: ${err.message}`;
          emit('step_attempt_failed', { stepId: step.id, attempt, phase: 'verify_runner', error: err.message });
          continue;
        }

        if (verifyRes?.ok !== true) {
          await rollbackStep({
            repoDir,
            touchedFiles: lastTouched,
            createdFiles: lastCreated,
            allowDirty,
          });
          const triageText = JSON.stringify(verifyRes?.triage || verifyRes, null, 2);
          lastError = verifyRes?.triage?.primary_error || 'Verification command failed';
          feedback = `Verification failed (${stepVerify.displayCommand}):\n${triageText}`;
          emit('step_attempt_failed', {
            stepId: step.id,
            attempt,
            phase: 'verify',
            error: lastError,
          });
          continue;
        }
      }

      // Checkpoint commit on step success
      emit('commit_start', { stepId: step.id, touchedFiles: lastTouched });
      const cp = await checkpoint({
        repoDir,
        message: `local-coder: ${step.description}`,
        touchedFiles: lastTouched,
      });
      if (cp.committed) committedSteps += 1;
      stepSucceeded = true;
      emit('step_committed', {
        stepId: step.id,
        attempt,
        model,
        sha: cp.sha,
        touchedFiles: lastTouched,
      });
      break;
    }

    if (stepSucceeded) {
      stepResults.push({
        id: step.id,
        description: step.description,
        status: dryRun ? 'dry_run_ok' : 'committed',
        attempts: attemptsUsed,
        model: lastModelUsed,
        touchedFiles: lastTouched,
        diffs: lastDiffs,
      });
    } else {
      if (!dryRun) {
        await rollbackStep({
          repoDir,
          touchedFiles: lastTouched,
          createdFiles: lastCreated,
          allowDirty,
        });
      }
      stepResults.push({
        id: step.id,
        description: step.description,
        status: 'rolled_back',
        attempts: attemptsUsed,
        model: lastModelUsed,
        touchedFiles: lastTouched,
        error: lastError || 'Exhausted retry budget',
      });
      if (!blockedReason) {
        blockedReason = `Step ${step.id} failed after ${attemptsUsed} attempts: ${lastError || 'unknown error'}`;
      }
      emit('step_rolled_back', { stepId: step.id, error: lastError });
      break;
    }
  }

  // Stage 6: Final Review (14B)
  if (!dryRun && !skipFinalReview && committedSteps > 0) {
    emit('review_start', { model: verifyModel });
    try {
      review = await mcpClient.callToolJson(
        'ollama_review_changes',
        {
          repo_path: repoDir,
          base_ref: branchInfo?.baseSha || undefined,
          deep: true,
          think: false,
          num_ctx: numCtx,
        },
        360000
      );
      emit('review_done', { risk: review?.llm_review?.risk_level || 'unknown' });
    } catch (err) {
      if (isAborted()) return makeCancelledReport();
      review = { error: err.message };
      emit('review_warning', { error: err.message });
    }
  }

  if (!dryRun && !skipFinalReview && branchInfo?.baseSha) {
    diffStat = await getDiffStat(repoDir, branchInfo.baseSha);
  }

  let statusLabel = 'failed';
  if (dryRun) {
    statusLabel = stepResults.every((s) => s.status === 'dry_run_ok') && stepResults.length === plan.steps.length
      ? 'dry_run'
      : 'failed';
  } else if (stepResults.length === plan.steps.length && stepResults.every((s) => s.status === 'committed')) {
    statusLabel = 'completed';
  } else if (committedSteps > 0) {
    statusLabel = 'partial';
  }

  return {
    status: statusLabel,
    mode: 'run',
    repoDir,
    task,
    branch: branchInfo,
    plan,
    steps: stepResults,
    review,
    diffStat,
    blockedReason,
    webResearch,
    models: { code: codeModel, verify: verifyModel },
    durationMs: Date.now() - startedAt,
  };
}
