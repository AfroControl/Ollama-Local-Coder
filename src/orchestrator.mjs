import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { checkpoint, getDiffStat, prepareWorkBranch, rollbackStep } from './git-guard.mjs';
import { recommendModelsFromInstalled } from './model-catalog.mjs';
import { applyPatchBatch, assertSafeRepoPath } from './patch-engine.mjs';
import { discoverRelevantFiles, resolveCandidatePath } from './path-resolver.mjs';
import { runWebResearch } from './web-research.mjs';

const execFileAsync = promisify(execFile);

const GENERIC_VERIFY_WRAPPER_RE =
  /KSP failed with exit code|KspAAWorkerAction|Execution failed for task|BUILD FAILED/i;
const COMPILER_LINE_RE =
  /^(?:e:\s|\s*error:\s)|\[Dagger\/[^\]]+\]|\b(Unresolved reference|Type mismatch|Cannot access|Overload resolution ambiguity|MissingBinding|DuplicateBindings|Compilation error|error TS\d+|error\[E\d+\]|AssertionError|AssertionFailedError)\b|expected:</i;
const MULTILINE_CONTINUATION_TRIGGER_RE =
  /\[Dagger\/[^\]]+\]|^e:\s.*:\s*$|\b(?:AssertionError|AssertionFailedError)\b|expected:</i;
const CONTINUATION_LINE_RE =
  /^\s+|^(?:expected:|actual:|but was:|public |private |protected |override |at )/i;
const STRUCTURAL_ANCHOR_RE =
  /^\s*(?:@(?:Module|InstallIn|HiltAndroidApp|HiltWorker|AndroidEntryPoint|Qualifier)\b|(?:abstract\s+|open\s+|sealed\s+|data\s+)?class\s+\w+|(?:companion\s+)?object\b|interface\s+\w+|export\s+(?:default\s+)?(?:class|function)\s+\w+)/;

/**
 * Format verification failure output prioritizing real compiler/KSP/Dagger diagnostics
 * ahead of generic Gradle wrapper text so retry prompts never lose root-cause lines.
 */
export function formatVerifyFailureFeedback(verifyRes, displayCommand = '') {
  let compilerErrors = Array.isArray(verifyRes?.compiler_errors)
    ? verifyRes.compiler_errors.filter((l) => typeof l === 'string' && l.trim())
    : [];

  if (compilerErrors.length === 0 && typeof verifyRes?.tail === 'string' && verifyRes.tail.trim()) {
    const tailLines = verifyRes.tail.split(/\r?\n/);
    for (let i = 0; i < tailLines.length; i += 1) {
      const line = tailLines[i];
      if (!line.trim() || GENERIC_VERIFY_WRAPPER_RE.test(line)) continue;
      if (!COMPILER_LINE_RE.test(line)) continue;
      compilerErrors.push(line.trimEnd());
      if (MULTILINE_CONTINUATION_TRIGGER_RE.test(line)) {
        let captured = 0;
        for (let j = i + 1; j < tailLines.length && captured < 4; j += 1) {
          const cont = tailLines[j];
          if (!cont.trim() || !CONTINUATION_LINE_RE.test(cont) || GENERIC_VERIFY_WRAPPER_RE.test(cont)) break;
          compilerErrors.push(cont.trimEnd());
          captured += 1;
        }
      }
      if (compilerErrors.length >= 18) break;
    }
  }

  const rawPrimary = typeof verifyRes?.triage?.primary_error === 'string'
    ? verifyRes.triage.primary_error.trim()
    : '';
  let primaryError;
  if (compilerErrors.length > 0 && (!rawPrimary || GENERIC_VERIFY_WRAPPER_RE.test(rawPrimary))) {
    primaryError = compilerErrors.slice(0, 3).join(' | ');
  } else if (compilerErrors.length > 0 && rawPrimary && !rawPrimary.includes(compilerErrors[0].trim())) {
    primaryError = `${rawPrimary} — ${compilerErrors[0].trim()}`;
  } else {
    primaryError = rawPrimary || 'Verification command failed';
  }

  const triageText = JSON.stringify(verifyRes?.triage || verifyRes, null, 2);
  const parts = [`Verification failed (${displayCommand}):`];
  if (compilerErrors.length > 0) {
    parts.push(`Exact compiler/processor diagnostics:\n${compilerErrors.join('\n')}`);
  }
  parts.push(triageText);
  return {
    primaryError,
    feedback: parts.join('\n'),
  };
}

/**
 * Validate patch operations against a step's assigned files.
 * If the model included valid edits for assigned files PLUS redundant edits touching
 * files already committed in earlier steps of the same phase, drop only the redundant
 * prior-step ops instead of discarding the entire attempt.
 */
export function filterAndValidateStepOps(plannedOps, assignedFiles = [], priorCommittedFiles = new Set()) {
  const ops = Array.isArray(plannedOps) ? plannedOps : [];
  const allowed = new Set(assignedFiles.map(normalizeRelScopePath).filter(Boolean));
  const prior = new Set([...priorCommittedFiles].map(normalizeRelScopePath).filter(Boolean));

  const inScope = [];
  const redundantPrior = [];
  const trulyOutOfScope = [];

  for (const op of ops) {
    const normPath = normalizeRelScopePath(op?.path);
    if (normPath && allowed.has(normPath)) {
      inScope.push(op);
    } else if (normPath && prior.has(normPath)) {
      redundantPrior.push(op);
    } else {
      trulyOutOfScope.push(op);
    }
  }

  if (trulyOutOfScope.length === 0 && inScope.length > 0 && redundantPrior.length > 0) {
    return {
      ok: true,
      operations: inScope,
      droppedRedundantPaths: [...new Set(redundantPrior.map((op) => normalizeRelScopePath(op.path)))],
    };
  }

  if (trulyOutOfScope.length > 0 || (inScope.length === 0 && redundantPrior.length > 0)) {
    const badOp = trulyOutOfScope[0] || redundantPrior[0];
    const badPath = normalizeRelScopePath(badOp?.path) || '(empty)';
    return {
      ok: false,
      error: `Scope error: operation targets "${badPath}" which is outside this step's assigned files (${assignedFiles.join(', ')}). Only emit operations for the assigned files.`,
    };
  }

  return { ok: true, operations: inScope, droppedRedundantPaths: [] };
}

/**
 * Return compact framework guardrails when editing Kotlin files that use Hilt/Dagger/BuildConfig.
 */
export function buildFrameworkHints(stepFiles = [], fileContext = '') {
  const hasKotlin = (stepFiles || []).some((fp) => String(fp || '').endsWith('.kt'));
  if (!hasKotlin) return '';
  if (!/@(?:Inject|Module|Provides|Binds|HiltWorker|AndroidEntryPoint)\b|\bBuildConfig\b/.test(fileContext || '')) {
    return '';
  }
  return [
    'Kotlin/Hilt/KSP guardrails (follow strictly to avoid KSP PROCESSING_ERROR):',
    '- In a `@Module abstract class`, place ALL `@Provides` methods inside `companion object { ... }` (never directly on the `abstract class`).',
    '- Never add a nullable parameter with a Kotlin default value (`foo: Foo? = null`) directly to a Hilt/Dagger `@Inject constructor(...)`; if the dependency is optional or not bound in DI yet, keep a primary constructor with `= null` and a secondary `@Inject constructor(...)` accepting only currently bound dependencies.',
    '- Use existing project `@Qualifier` annotations (e.g. `@ApplicationScope` for `CoroutineScope`) and check existing imports for `BuildConfig` instead of guessing its package.',
  ].join('\n');
}

/**
 * Extract unresolved symbol names from KSP, Kotlin, javac, or TypeScript diagnostics.
 */
export function extractUnresolvedSymbols(text = '') {
  if (typeof text !== 'string' || !text.trim()) return [];
  const patterns = [
    /because\s+'([A-Z][A-Za-z0-9_]*)'\s+could not be resolved/g,
    /Unresolved reference(?::|\s+)\s*([A-Za-z_][A-Za-z0-9_]*)/g,
    /cannot find symbol[\s\S]{0,120}?symbol:\s+(?:class|interface|enum)\s+([A-Z][A-Za-z0-9_]*)/gi,
    /Cannot find name\s+'([A-Z][A-Za-z0-9_]*)'/g,
  ];
  const out = [];
  const seen = new Set();
  for (const re of patterns) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const sym = String(m[1] || '').trim();
      if (sym.length < 3 || seen.has(sym)) continue;
      seen.add(sym);
      out.push(sym);
      if (out.length >= 8) return out;
    }
  }
  return out;
}

/**
 * Extract multi-hump PascalCase type names referenced in task/step text that are not
 * already imported or declared in the current file content.
 */
export function extractReferencedPascalSymbols(text = '', existingFileContent = '') {
  if (typeof text !== 'string' || !text.trim()) return [];
  const matches = text.match(/\b[A-Z][a-z]+[A-Z][A-Za-z0-9]*\b/g) || [];
  const out = [];
  const seen = new Set();
  for (const sym of matches) {
    if (sym.length < 6 || seen.has(sym)) continue;
    seen.add(sym);
    const importRe = new RegExp(`^\\s*import\\s+[^\\n]*\\.${sym}\\b`, 'm');
    const declRe = new RegExp(`\\b(?:class|interface|object|enum\\s+class|typealias)\\s+${sym}\\b`);
    if (existingFileContent && (importRe.test(existingFileContent) || declRe.test(existingFileContent))) {
      continue;
    }
    out.push(sym);
    if (out.length >= 8) break;
  }
  return out;
}

/**
 * Resolve exact `import <package>.<Symbol>` hints for Kotlin/Java symbols by checking
 * known paths and `git grep` declarations, then reading each candidate file's `package` line.
 */
export async function resolveSymbolImportHints(repoDir, symbols = [], knownPaths = []) {
  const uniqueSymbols = [...new Set((symbols || []).map((s) => String(s || '').trim()).filter((s) => s.length >= 3))].slice(0, 8);
  if (uniqueSymbols.length === 0) return [];

  const normalizedKnown = Array.isArray(knownPaths)
    ? knownPaths.map((p) => normalizeRelScopePath(p)).filter(Boolean)
    : [];
  const lines = [];
  const seenLines = new Set();

  for (const sym of uniqueSymbols) {
    if (lines.length >= 12) break;
    const candidateFiles = [];
    const seenCandidates = new Set();

    const addCandidate = (rel) => {
      const clean = normalizeRelScopePath(rel);
      if (!clean || seenCandidates.has(clean) || candidateFiles.length >= 2) return;
      seenCandidates.add(clean);
      candidateFiles.push(clean);
    };

    for (const kp of normalizedKnown) {
      const base = path.posix.basename(kp);
      if (base === `${sym}.kt` || base === `${sym}.java`) {
        addCandidate(kp);
      }
    }

    if (candidateFiles.length < 2) {
      try {
        const { stdout } = await execFileAsync(
          'git',
          [
            'grep',
            '-l',
            '-E',
            `\\b(class|interface|object|enum\\s+class|typealias)\\s+${sym}\\b`,
            '--',
            '*.kt',
            '*.java',
          ],
          { cwd: repoDir, timeout: 5000 }
        );
        for (const row of String(stdout || '').split(/\r?\n/)) {
          if (row.trim()) addCandidate(row.trim());
        }
      } catch {
        // Ignore non-git repos or no grep matches
      }
    }

    for (const relPath of candidateFiles) {
      if (lines.length >= 12) break;
      try {
        const absPath = path.resolve(repoDir, relPath);
        const content = await fs.readFile(absPath, 'utf8');
        const head = content.slice(0, 600);
        const pkgMatch = head.match(/^\s*package\s+([A-Za-z0-9_.]+)/m);
        const hintLine = pkgMatch
          ? `- import ${pkgMatch[1]}.${sym}   (${relPath})`
          : `- Symbol ${sym} is defined in ${relPath}`;
        if (!seenLines.has(hintLine)) {
          seenLines.add(hintLine);
          lines.push(hintLine);
        }
      } catch {
        // Ignore unreadable candidate files
      }
    }
  }

  return lines;
}

/**
 * Extract `file:line` references from verification errors/stack traces (e.g. failing tests).
 */
export function extractFileLineRefs(text = '') {
  if (typeof text !== 'string' || !text.trim()) return [];
  const re = /(?:file:\/\/)?([A-Za-z0-9_./\\-]+\.(?:kt|java|mjs|js|ts|tsx|py|go|rs)):(\d+)/g;
  const out = [];
  const seen = new Set();
  let m;
  while ((m = re.exec(text)) !== null) {
    const rawFile = m[1];
    const line = Number.parseInt(m[2], 10);
    if (!Number.isFinite(line) || line < 1) continue;
    const key = `${rawFile}:${line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ fileHint: rawFile, line });
    if (out.length >= 3) break;
  }
  return out;
}

/**
 * Load compact read-only snippets (±8 lines) around failing test/error locations outside `excludeFiles`.
 */
export async function loadFailingLocationSnippets(
  repoDir,
  refs = [],
  excludeFiles = [],
  knownPaths = []
) {
  if (!Array.isArray(refs) || refs.length === 0) return '';
  const excludeSet = new Set(excludeFiles.map(normalizeRelScopePath).filter(Boolean));
  const normalizedKnown = Array.isArray(knownPaths)
    ? knownPaths.map(normalizeRelScopePath).filter(Boolean)
    : [];
  const normRepoDir = path.resolve(repoDir).replace(/\\/g, '/').replace(/\/+$/, '');
  const sections = [];
  let totalChars = 0;

  for (const ref of refs.slice(0, 3)) {
    if (totalChars >= 1400) break;
    const rawHint = String(ref?.fileHint || '').trim();
    const lineNo = Number(ref?.line || 0);
    if (!rawHint || !Number.isFinite(lineNo) || lineNo < 1) continue;

    let decodedHint = rawHint;
    try {
      decodedHint = decodeURIComponent(rawHint);
    } catch {
      decodedHint = rawHint;
    }
    const cleanHint = decodedHint.replace(/\\/g, '/');

    let relPath = null;
    if (cleanHint.startsWith(`${normRepoDir}/`)) {
      relPath = normalizeRelScopePath(cleanHint.slice(normRepoDir.length + 1));
    } else if (!path.isAbsolute(cleanHint)) {
      const candidate = normalizeRelScopePath(cleanHint);
      try {
        await fs.access(path.resolve(repoDir, candidate));
        relPath = candidate;
      } catch {
        relPath = null;
      }
    }

    if (!relPath) {
      const base = path.posix.basename(cleanHint);
      const fromKnown = normalizedKnown.find((p) => path.posix.basename(p) === base);
      if (fromKnown) {
        relPath = fromKnown;
      } else {
        try {
          const { stdout } = await execFileAsync(
            'git',
            ['ls-files', '--', `*${base}`],
            { cwd: repoDir, timeout: 5000 }
          );
          const match = String(stdout || '')
            .split(/\r?\n/)
            .map((l) => normalizeRelScopePath(l))
            .find((p) => p && path.posix.basename(p) === base);
          if (match) relPath = match;
        } catch {
          relPath = null;
        }
      }
    }

    if (!relPath || excludeSet.has(relPath)) continue;

    try {
      const { absPath } = await assertSafeRepoPath(repoDir, relPath);
      const content = await fs.readFile(absPath, 'utf8');
      const allLines = content.split(/\r?\n/);
      const startIdx = Math.max(0, lineNo - 9);
      const endIdx = Math.min(allLines.length - 1, lineNo + 7);
      const bodyLines = [];
      for (let idx = startIdx; idx <= endIdx; idx += 1) {
        const marker = idx + 1 === lineNo ? '>>> ' : '    ';
        bodyLines.push(`${marker}${idx + 1}: ${allLines[idx]}`);
      }
      const section = `FILE: ${relPath}:${lineNo}\n${bodyLines.join('\n')}`;
      const remaining = 1400 - totalChars;
      const clipped = section.length > remaining ? `${section.slice(0, Math.max(0, remaining - 3))}...` : section;
      if (clipped.trim()) {
        sections.push(clipped);
        totalChars += clipped.length + 2;
      }
    } catch {
      // Ignore unreadable or out-of-repo files
    }
  }

  return sections.join('\n\n');
}

export async function getRecentlyCommittedTargetInfo(repoDir, targetPaths = []) {
  if (!targetPaths.length) return { files: [], commits: [] };
  const targetSet = new Set(targetPaths.map(normalizeRelScopePath).filter(Boolean));
  if (targetSet.size === 0) return { files: [], commits: [] };
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['log', '-n', '12', '--name-only', '--pretty=format:'],
      { cwd: repoDir, timeout: 8000 }
    );
    const seen = new Set();
    const matched = [];
    for (const line of String(stdout || '').split(/\r?\n/)) {
      const norm = normalizeRelScopePath(line);
      if (norm && targetSet.has(norm) && !seen.has(norm)) {
        seen.add(norm);
        matched.push(norm);
      }
    }
    if (matched.length === 0) return { files: [], commits: [] };

    let commits = [];
    try {
      const logRes = await execFileAsync(
        'git',
        ['log', '-n', '6', '--oneline', '--', ...matched],
        { cwd: repoDir, timeout: 8000 }
      );
      commits = String(logRes.stdout || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(0, 6);
    } catch {
      commits = [];
    }
    return { files: matched, commits };
  } catch {
    return { files: [], commits: [] };
  }
}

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

      // Reserve structural anchors (class/object/module/qualifier declarations) up to 55% of maxChars
      const anchorBudget = Math.floor(maxChars * 0.55);
      let anchorsAdded = 0;
      for (let idx = headerEnd + 1; idx < lines.length && anchorsAdded < 6; idx += 1) {
        if (!STRUCTURAL_ANCHOR_RE.test(lines[idx])) continue;
        const winStart = Math.max(0, idx - 1);
        const winEnd = Math.min(lines.length - 1, idx + 2);
        const candidate = [...chosen, [winStart, winEnd]];
        if (renderRanges(candidate).length <= anchorBudget) {
          chosen.length = 0;
          chosen.push(...mergeLineRanges(candidate));
          anchorsAdded += 1;
        }
      }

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

  const recentlyCommittedInfo = await getRecentlyCommittedTargetInfo(
    repoDir,
    explicitTargets.filter((t) => t.exists).map((t) => t.path)
  );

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
    recentlyCommittedInfo.files.length > 0
      ? [
          'Target files already modified in recent commits on the current branch (inspect their current contents and SKIP any requirement already implemented — plan steps ONLY for remaining unimplemented work):',
          ...recentlyCommittedInfo.files.map((p) => `- ${p}`),
          ...(recentlyCommittedInfo.commits.length > 0
            ? [
                'Recent commits touching these target files:',
                ...recentlyCommittedInfo.commits.map((c) => `- ${c}`),
              ]
            : []),
        ].join('\n')
      : '',
    `Resolved candidate files:\n${discovery.files.map((f) => `- ${f}`).join('\n') || '(none)'}`,
    discovery.knownPaths.length > 0
      ? `Known repository paths (sample):\n${discovery.knownPaths.slice(0, 80).join('\n')}`
      : '',
    extractedSummary ? `Extracted context:\n${extractedSummary.slice(0, 4000)}` : '',
    webResearch?.ok && webResearch.summaryText ? webResearch.summaryText : '',
    'Rules: Use ONLY exact relative paths from the repository for existing files. Prefer minimal edits (1-3 files). Do not invent nonexistent paths unless action is "create". NEVER create no-op steps whose goal is to leave a file unchanged, verify no changes, or "ensure X remains unchanged"; every step MUST actually create or edit at least one file. If a target file already implements part or all of a requirement in its current contents on disk, skip that requirement and plan steps ONLY for missing work. Keep changes within a single file cohesive (at most 1-2 steps per file, e.g., constructor/imports + implementation hooks); NEVER split tightly coupled edits in the same file into half-implemented intermediate steps that break compilation or existing tests.',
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
        repeat_penalty: 1.1,
        num_ctx: numCtx,
        max_tokens: 2048,
      },
      360000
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
  const committedStepHistory = [];
  const priorCommittedFiles = new Set();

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
      const frameworkHints = buildFrameworkHints(step.files || [], fileContext);
      const hasJvmStepFile = (step.files || []).some((fp) => /\.(kt|java)$/.test(String(fp || '')));
      const proactiveImports = hasJvmStepFile
        ? await resolveSymbolImportHints(
            repoDir,
            extractReferencedPascalSymbols(`${step.description}\n${task}`, fileContext),
            discovery.knownPaths
          )
        : [];
      const proactiveImportsBlock =
        proactiveImports.length > 0
          ? `Exact imports for symbols referenced by this step (add any you use to the file's import block):\n${proactiveImports.join('\n')}`
          : '';
      const patchMaxTokens =
        role === 'verify'
          ? step.action === 'edit'
            ? 2048
            : 4096
          : step.action === 'create' || step.action === 'mixed'
            ? numCtx <= 4096
              ? 3072
              : 6144
            : 3072;
      const patchTimeoutMs =
        role === 'verify'
          ? step.action === 'edit'
            ? 300000
            : 480000
          : 240000;
      const patchPrompt = [
        `Implement step ${step.id} of the plan using exact surgical SEARCH/REPLACE edits.`,
        `Overall task:\n${task}`,
        `Step goal:\n${step.description}`,
        `Assigned files for THIS step ONLY (do NOT emit operations for any other path): ${(step.files || []).join(', ')}`,
        committedStepHistory.length > 0
          ? `Already committed in earlier steps of this phase (DO NOT re-edit these files unless listed in Assigned files above):\n${committedStepHistory.map((s) => `- Step #${s.id}: ${s.description} (${s.files.join(', ')})`).join('\n')}`
          : '',
        specText ? `Spec excerpt:\n${specText.slice(0, 3000)}` : '',
        extractedSummary ? `Relevant codebase context (read-only reference):\n${extractedSummary.slice(0, 2500)}` : '',
        webResearch?.ok && webResearch.summaryText ? webResearch.summaryText : '',
        feedback ? `Previous attempt failed — fix this exact error:\n${feedback.slice(0, 3800)}` : '',
        `Current file contents (line numbers are for reference only — do NOT include line numbers in search/replace/content):\n\n${fileContext}`,
        proactiveImportsBlock,
        frameworkHints,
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
            repeat_penalty: 1.1,
            num_ctx: numCtx,
            max_tokens: patchMaxTokens,
          },
          patchTimeoutMs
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
      const scopeCheck = filterAndValidateStepOps(plannedOps, step.files || [], priorCommittedFiles);
      if (!scopeCheck.ok) {
        lastError = scopeCheck.error;
        feedback = lastError;
        emit('step_attempt_failed', { stepId: step.id, attempt, phase: 'scope', error: lastError });
        continue;
      }
      if (scopeCheck.droppedRedundantPaths.length > 0) {
        emit('step_scope_filtered', {
          stepId: step.id,
          attempt,
          droppedPaths: scopeCheck.droppedRedundantPaths,
        });
      }

      emit('patch_apply_start', {
        stepId: step.id,
        attempt,
        operations: scopeCheck.operations.length,
      });
      const patchResult = await applyPatchBatch({
        repoDir,
        operations: scopeCheck.operations,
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
          const formatted = formatVerifyFailureFeedback(verifyRes, stepVerify.displayCommand);
          const unresolved = extractUnresolvedSymbols(`${formatted.primaryError}\n${formatted.feedback}`);
          const importHints =
            unresolved.length > 0
              ? await resolveSymbolImportHints(repoDir, unresolved, discovery.knownPaths)
              : [];
          const importHintsBlock =
            importHints.length > 0
              ? `Resolved missing imports from repository (ADD these exact imports at the top of the edited file):\n${importHints.join('\n')}`
              : '';
          const failingSnippets = await loadFailingLocationSnippets(
            repoDir,
            extractFileLineRefs(`${formatted.primaryError}\n${formatted.feedback}`),
            step.files || [],
            discovery.knownPaths
          );
          const failingSnippetsBlock = failingSnippets
            ? `Read-only context around failing test/error locations (DO NOT edit these files unless assigned to this step):\n${failingSnippets}`
            : '';
          lastError = formatted.primaryError;
          const fbLines = formatted.feedback.split('\n');
          const prefixBlocks = [importHintsBlock, failingSnippetsBlock].filter(Boolean);
          feedback =
            prefixBlocks.length > 0
              ? `${fbLines[0]}\n${prefixBlocks.join('\n\n')}\n${fbLines.slice(1).join('\n')}`
              : formatted.feedback;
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
      committedStepHistory.push({
        id: step.id,
        description: step.description,
        files: [...lastTouched],
      });
      for (const fp of lastTouched) {
        const norm = normalizeRelScopePath(fp);
        if (norm) priorCommittedFiles.add(norm);
      }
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
        touchedFiles: lastTouched.length > 0 ? lastTouched : (step.files || []),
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
