import fs from 'node:fs/promises';
import path from 'node:path';
import { checkpoint, getDiffStat, prepareWorkBranch, rollbackStep } from './git-guard.mjs';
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
  return { command: tokens[0], args: tokens.slice(1) };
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

function formatNumberedFileSnippet(relPath, content, maxChars = 12000) {
  const lines = content.split('\n');
  const numbered = lines.map((l, idx) => `${idx + 1}: ${l}`).join('\n');
  if (numbered.length <= maxChars) {
    return `FILE: ${relPath}\n\`\`\`\n${numbered}\n\`\`\``;
  }
  const head = numbered.slice(0, Math.floor(maxChars * 0.6));
  const tail = numbered.slice(-Math.floor(maxChars * 0.35));
  return `FILE: ${relPath} (truncated)\n\`\`\`\n${head}\n...\n${tail}\n\`\`\``;
}

async function loadStepFiles(repoDir, files, maxCharsPerFile) {
  const blocks = [];
  for (const rel of files) {
    try {
      const { absPath, relPath } = await assertSafeRepoPath(repoDir, rel);
      const text = await fs.readFile(absPath, 'utf8');
      blocks.push(formatNumberedFileSnippet(relPath, text, maxCharsPerFile));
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
  const codeModel = codeModelOverride || status?.roleModels?.code || status?.defaultModel;
  const verifyModel = verifyModelOverride || status?.roleModels?.verify || codeModel;

  if (isAborted()) return makeCancelledReport();

  // Stage 1: Discover (0 LLM tokens + optional nomic-embed-text)
  emit('discover_start', { repoDir });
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
        ...(fetchImpl ? { fetchImpl } : {}),
      });
      emit('web_research_done', {
        ok: Boolean(webResearch.ok),
        provider: webResearch.provider || null,
        skipped: Boolean(webResearch.skipped),
        sources: webResearch.sources || [],
        reason: webResearch.reason || null,
      });
    } catch (err) {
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
      emit('extract_warning', { error: err.message });
    }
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
    `Resolved candidate files:\n${discovery.files.map((f) => `- ${f}`).join('\n') || '(none)'}`,
    discovery.knownPaths.length > 0
      ? `Known repository paths (sample):\n${discovery.knownPaths.slice(0, 80).join('\n')}`
      : '',
    extractedSummary ? `Extracted context:\n${extractedSummary.slice(0, 4000)}` : '',
    webResearch?.ok && webResearch.summaryText ? webResearch.summaryText : '',
    'Rules: Use ONLY exact relative paths from the repository for existing files. Prefer minimal edits (1-3 files). Do not invent nonexistent paths unless action is "create".',
  ]
    .filter(Boolean)
    .join('\n\n');

  const planRes = await mcpClient.callToolJson(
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
      max_tokens: 1536,
    },
    360000
  );

  const rawPlan = parseGeneratedJson(planRes, 'Plan generator');
  const normalizedSteps = (Array.isArray(rawPlan.steps) ? rawPlan.steps : [])
    .slice(0, Math.max(1, maxSteps))
    .map((s, idx) => ({
      id: idx + 1,
      description: String(s.description || `Step ${idx + 1}`).trim(),
      action: s.action === 'create' || s.action === 'mixed' ? s.action : 'edit',
      files: resolveStepFiles(s, discovery.knownPaths, repoDir),
    }))
    .filter((s) => s.files.length > 0);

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
  const maxCharsPerFile = Math.max(4000, Math.floor((numCtx * 1.4) / Math.max(1, 2)));
  let committedSteps = 0;

  for (const step of plan.steps) {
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

      const fileContext = await loadStepFiles(repoDir, step.files, maxCharsPerFile);
      const patchPrompt = [
        `Implement step ${step.id} of the plan using exact surgical SEARCH/REPLACE edits.`,
        `Overall task:\n${task}`,
        `Step goal:\n${step.description}`,
        specText ? `Spec excerpt:\n${specText.slice(0, 3000)}` : '',
        webResearch?.ok && webResearch.summaryText ? webResearch.summaryText : '',
        feedback ? `Previous attempt failed — fix this exact error:\n${feedback.slice(0, 3000)}` : '',
        `Current file contents (line numbers are for reference only — do NOT include line numbers in search/replace/content):\n\n${fileContext}`,
        [
          'Strict output rules:',
          '- For existing files, use type: "edit" with exact verbatim "search" and "replace" strings (must match exactly ONE location).',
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
            max_tokens: 2048,
          },
          role === 'verify' ? 360000 : 240000
        );
        patchPayload = parseGeneratedJson(genRes, `Patch generator (${model})`);
      } catch (err) {
        lastError = err.message;
        feedback = `Patch generation error: ${err.message}`;
        emit('step_attempt_failed', { stepId: step.id, attempt, phase: 'generate', error: err.message });
        continue;
      }

      emit('patch_apply_start', {
        stepId: step.id,
        attempt,
        operations: (patchPayload?.operations || []).length,
      });
      const patchResult = await applyPatchBatch({
        repoDir,
        operations: patchPayload?.operations || [],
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

      // Verify step when verify command is configured
      if (parsedVerify) {
        emit('verify_start', { stepId: step.id, attempt, command: effectiveVerifyStr });
        let verifyRes;
        try {
          verifyRes = await mcpClient.callToolJson(
            'ollama_run_and_triage',
            {
              cwd: repoDir,
              command: parsedVerify.command,
              args: parsedVerify.args,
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
          feedback = `Verification failed (${effectiveVerifyStr}):\n${triageText}`;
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
