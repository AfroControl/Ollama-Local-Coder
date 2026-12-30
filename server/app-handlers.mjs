import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { inspectRepo } from '../src/git-guard.mjs';
import { recommendModelsFromInstalled } from '../src/model-catalog.mjs';
import { assertSafeRepoPath } from '../src/patch-engine.mjs';
import {
  detectCompletedPhases,
  exportPlanFolder,
  loadPlanDirectory,
  scaffoldPlanDirectory,
} from '../src/plan-loader.mjs';

const execFileAsync = promisify(execFile);

export const APP_RESOURCE_URI = 'ui://ollama-local-coder/app.html';

const APP_ONLY_META = { ui: { visibility: ['app'] } };

export const APP_TOOL_DEFINITIONS = [
  {
    name: 'open_local_coder',
    title: 'Local Coder',
    description:
      'Open the Ollama Local Coder studio UI with persistent local dialogue sheets, N-phase plan execution (14B -> 7B), diff inspection, and Git rollback safety.',
    _meta: {
      ui: { resourceUri: APP_RESOURCE_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'global', title: 'Local Coder' },
          { type: 'aux_pane', title: 'Local Coder', hideFloatingComposer: true },
        ],
      },
    },
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Optional session id to focus.' },
        repo_dir: { type: 'string', description: 'Optional repository path to pre-select.' },
        plan_dir: { type: 'string', description: 'Optional plan folder path to pre-select.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'coder_status',
    title: 'Local Coder Status',
    description: 'Check local Ollama availability, installed models, session store path, and active background jobs.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'coder_export_plan_folder',
    title: 'Export Plan Folder',
    description:
      'Export an N-phase implementation plan into "local-plans/<Plan Name>/01-...md .. NN-...md" so Local Coder can run it locally phase by phase. Sizing for 7B/14B: 1-2 files per phase, never combine two >500-line files in one phase, separate new-file creation from large-file wiring, and keep web=false for internal-only phases.',
    inputSchema: {
      type: 'object',
      properties: {
        repo_dir: {
          type: 'string',
          description: 'Optional repo root directory. When set and base_dir is omitted, writes under <repo_dir>/local-plans.',
        },
        base_dir: {
          type: 'string',
          description: 'Optional base folder path (defaults to <repo_dir>/local-plans or "local-plans").',
        },
        plan_name: {
          type: 'string',
          description: 'Full human-readable name of the plan folder.',
        },
        overwrite: {
          type: 'boolean',
          description: 'Overwrite existing phase files (default: false).',
        },
        phases: {
          type: 'array',
          description: 'Ordered array of N phase definitions (as many as the plan needs).',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              slug: { type: 'string' },
              task: { type: 'string' },
              files: { type: 'array', items: { type: 'string' } },
              verify: { type: 'string' },
              web: { type: 'boolean' },
              web_query: { type: 'string' },
              max_steps: { type: 'integer' },
              body: { type: 'string' },
            },
            required: ['task'],
            additionalProperties: false,
          },
        },
      },
      required: ['plan_name', 'phases'],
      additionalProperties: false,
    },
  },
  {
    name: 'app_get_bootstrap',
    description: 'App-only initial bootstrap data.',
    _meta: APP_ONLY_META,
    inputSchema: {
      type: 'object',
      properties: {
        repo_dir: { type: 'string' },
        session_id: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'app_list_sessions',
    description: 'App-only list/filter saved dialogue sheets.',
    _meta: APP_ONLY_META,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        archived: { type: 'boolean' },
        include_all: { type: 'boolean' },
        repo_dir: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'app_get_session',
    description: 'App-only fetch full session document.',
    _meta: APP_ONLY_META,
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
      },
      required: ['session_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'app_create_session',
    description: 'App-only create a new dialogue sheet.',
    _meta: APP_ONLY_META,
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        repo_dir: { type: 'string' },
        plan_dir: { type: 'string' },
        settings: { type: 'object' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'app_update_session',
    description: 'App-only update session metadata or settings.',
    _meta: APP_ONLY_META,
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        title: { type: 'string' },
        pinned: { type: 'boolean' },
        archived: { type: 'boolean' },
        repo_dir: { type: 'string' },
        plan_dir: { type: 'string' },
        settings: { type: 'object' },
      },
      required: ['session_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'app_delete_session',
    description: 'App-only delete a dialogue sheet.',
    _meta: APP_ONLY_META,
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
      },
      required: ['session_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'app_scan_plans',
    description: 'App-only scan "local-plans/" (and legacy "planes ollama local/") folders and parse their N phases.',
    _meta: APP_ONLY_META,
    inputSchema: {
      type: 'object',
      properties: {
        repo_dir: { type: 'string' },
        base_dir: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'app_init_plan',
    description: 'App-only scaffold a new N-phase plan folder.',
    _meta: APP_ONLY_META,
    inputSchema: {
      type: 'object',
      properties: {
        repo_dir: { type: 'string' },
        base_dir: { type: 'string' },
        plan_name: { type: 'string' },
        phases_count: { type: 'integer' },
      },
      required: ['plan_name'],
      additionalProperties: false,
    },
  },
  {
    name: 'app_start_job',
    description: 'App-only start an asynchronous coding job.',
    _meta: APP_ONLY_META,
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        mode: { type: 'string', enum: ['run', 'plan-dir', 'test', 'fix', 'queue'] },
        params: { type: 'object' },
      },
      required: ['session_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'app_poll_job',
    description: 'App-only poll incremental job status and events.',
    _meta: APP_ONLY_META,
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string' },
        cursor: { type: 'integer' },
      },
      required: ['job_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'app_approve_plan',
    description: 'App-only approve or reject a paused plan.',
    _meta: APP_ONLY_META,
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string' },
        approved: { type: 'boolean' },
      },
      required: ['job_id', 'approved'],
      additionalProperties: false,
    },
  },
  {
    name: 'app_cancel_job',
    description: 'App-only cancel a running or waiting job.',
    _meta: APP_ONLY_META,
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string' },
      },
      required: ['job_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'app_get_diff',
    description: 'App-only load full git diff and diff stat for a session/repo.',
    _meta: APP_ONLY_META,
    inputSchema: {
      type: 'object',
      properties: {
        repo_dir: { type: 'string' },
        base_ref: { type: 'string' },
      },
      required: ['repo_dir'],
      additionalProperties: false,
    },
  },
  {
    name: 'app_read_file_snippet',
    description: 'App-only read a bounded line range of a file confined to repo_dir.',
    _meta: APP_ONLY_META,
    inputSchema: {
      type: 'object',
      properties: {
        repo_dir: { type: 'string' },
        file_path: { type: 'string' },
        start_line: { type: 'integer' },
        end_line: { type: 'integer' },
      },
      required: ['repo_dir', 'file_path'],
      additionalProperties: false,
    },
  },
  {
    name: 'app_browse_dir',
    description: 'App-only browse local directories to pick a Git repository or plan folder.',
    _meta: APP_ONLY_META,
    inputSchema: {
      type: 'object',
      properties: {
        dir: { type: 'string' },
        purpose: { type: 'string', enum: ['repo', 'plan'] },
      },
      additionalProperties: false,
    },
  },
];

async function probeOllamaStatus(mcpClientFactory, defaultRepoDir) {
  let client = null;
  try {
    client = await mcpClientFactory({
      allowedRoots: defaultRepoDir ? [defaultRepoDir] : [],
    });
    const status = await client.callToolJson('ollama_status', {}, 15000);
    return { ok: true, ...status };
  } catch (err) {
    return { ok: false, status: 'unavailable', error: err?.message || String(err) };
  } finally {
    if (client && typeof client.close === 'function') {
      try {
        await client.close();
      } catch {
        // Ignore
      }
    }
  }
}

const DEFAULT_PLANS_FOLDER = 'local-plans';
const LEGACY_PLANS_FOLDER = 'planes ollama local';

async function pathExists(targetPath) {
  try {
    await fs.stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(targetPath) {
  try {
    const st = await fs.stat(targetPath);
    return st.isDirectory();
  } catch {
    return false;
  }
}

async function findNearestGitRoot(startDir) {
  let cur = path.resolve(startDir);
  for (let i = 0; i < 15; i += 1) {
    if (await pathExists(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return '';
}

async function findPlansSubdir(dirPath) {
  for (const name of [DEFAULT_PLANS_FOLDER, LEGACY_PLANS_FOLDER]) {
    const candidate = path.join(dirPath, name);
    if (await isDirectory(candidate)) return candidate;
  }
  return '';
}

async function hasNumberedPhaseFiles(dirPath) {
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }
  const parentName = path.basename(path.dirname(path.resolve(dirPath))).toLowerCase();
  const insidePlansDir = parentName === DEFAULT_PLANS_FOLDER || parentName === LEGACY_PLANS_FOLDER;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    if (!/\.md$/i.test(name)) continue;
    if (/^\d+[-_\s].+\.md$/i.test(name)) return true;
    if (insidePlansDir && !/^(readme|report)\.md$/i.test(name) && !name.startsWith('.') && !name.startsWith('_')) {
      return true;
    }
  }
  return false;
}

async function tryLoadSinglePlan(dirPath) {
  try {
    const loaded = await loadPlanDirectory(dirPath);
    if (!loaded.phases || loaded.phases.length === 0) return null;
    return {
      planName: loaded.planName,
      planDir: loaded.planDir,
      phaseCount: loaded.phases.length,
      phases: loaded.phases.map((p, idx) => ({
        index: idx + 1,
        id: p.id,
        fileName: p.fileName,
        title: p.title,
        task: p.task,
        files: p.files,
        verify: p.verify,
        web: p.web,
        maxSteps: p.maxSteps,
      })),
    };
  } catch {
    return null;
  }
}

async function scanPlansUnder(baseDir) {
  const resolvedBase = path.resolve(baseDir);
  let entries;
  try {
    entries = await fs.readdir(resolvedBase, { withFileTypes: true });
  } catch {
    return {
      baseDir: resolvedBase,
      exists: false,
      plans: [],
      detectedRepoRoot: await findNearestGitRoot(resolvedBase),
    };
  }

  const plans = [];
  const seen = new Set();
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const planDir = path.join(resolvedBase, entry.name);
    const loaded = await tryLoadSinglePlan(planDir);
    if (loaded && !seen.has(loaded.planDir)) {
      seen.add(loaded.planDir);
      plans.push(loaded);
    }
  }

  if (plans.length === 0 || (await hasNumberedPhaseFiles(resolvedBase))) {
    const selfPlan = await tryLoadSinglePlan(resolvedBase);
    if (selfPlan && !seen.has(selfPlan.planDir)) {
      seen.add(selfPlan.planDir);
      plans.push(selfPlan);
    }
  }

  plans.sort((a, b) => a.planName.localeCompare(b.planName, undefined, { numeric: true, sensitivity: 'base' }));
  return {
    baseDir: resolvedBase,
    exists: true,
    plans,
    detectedRepoRoot: await findNearestGitRoot(resolvedBase),
  };
}

function resolvePlansBaseDir({ repo_dir, base_dir }, defaultRepoDir) {
  if (base_dir && String(base_dir).trim()) return path.resolve(String(base_dir).trim());
  const root = repo_dir || defaultRepoDir || process.cwd();
  return path.join(path.resolve(root), DEFAULT_PLANS_FOLDER);
}

async function scanPlansWithLegacy({ repo_dir, base_dir }, defaultRepoDir) {
  if (base_dir && String(base_dir).trim()) {
    return scanPlansUnder(path.resolve(String(base_dir).trim()));
  }
  const rootPath = path.resolve(repo_dir || defaultRepoDir || process.cwd());
  const baseName = path.basename(rootPath).toLowerCase();
  if (baseName === DEFAULT_PLANS_FOLDER || baseName === LEGACY_PLANS_FOLDER) {
    return scanPlansUnder(rootPath);
  }
  const primary = path.join(rootPath, DEFAULT_PLANS_FOLDER);
  const legacy = path.join(rootPath, LEGACY_PLANS_FOLDER);
  const [primaryInfo, legacyInfo, detectedRepoRoot] = await Promise.all([
    scanPlansUnder(primary),
    scanPlansUnder(legacy),
    findNearestGitRoot(rootPath),
  ]);
  const seen = new Set();
  const plans = [];
  for (const p of [...primaryInfo.plans, ...legacyInfo.plans]) {
    if (!seen.has(p.planDir)) {
      seen.add(p.planDir);
      plans.push(p);
    }
  }
  if (plans.length === 0 && (await hasNumberedPhaseFiles(rootPath))) {
    const selfPlan = await tryLoadSinglePlan(rootPath);
    if (selfPlan) plans.push(selfPlan);
  }
  plans.sort((a, b) => a.planName.localeCompare(b.planName, undefined, { numeric: true, sensitivity: 'base' }));
  return {
    baseDir: primaryInfo.baseDir,
    exists: primaryInfo.exists || legacyInfo.exists,
    plans,
    detectedRepoRoot,
  };
}

async function collectSessionCompletedPhaseIds(sessionStore, repoDir, planDir) {
  const completed = new Set();
  if (!sessionStore || typeof sessionStore.listSessions !== 'function') return completed;
  try {
    const summaries = await sessionStore.listSessions({
      includeAll: true,
      repoDir: repoDir || '',
    });
    const normPlan = planDir ? path.resolve(planDir) : '';
    for (const sum of summaries) {
      if (normPlan && sum.planDir && path.resolve(sum.planDir) !== normPlan) {
        continue;
      }
      const doc = await sessionStore.getSession(sum.id);
      if (!doc || !Array.isArray(doc.messages)) continue;
      for (const msg of doc.messages) {
        const p = msg?.payload;
        if (!p || typeof p !== 'object') continue;
        if (msg.kind === 'report' && p.branch?.dryRun !== true && Array.isArray(p.results)) {
          for (const r of p.results) {
            if (r?.status === 'completed') {
              if (r.id) completed.add(String(r.id));
              if (r.fileName) completed.add(String(r.fileName));
            }
          }
        } else if (
          msg.kind === 'step_event' &&
          p.stage === 'phase_done' &&
          p.status === 'completed'
        ) {
          if (p.phaseId) completed.add(String(p.phaseId));
          if (p.fileName) completed.add(String(p.fileName));
        }
      }
    }
  } catch {
    // Non-fatal: fall back to git detection only
  }
  return completed;
}

async function annotatePlansWithCompletion(plansInfo, { sessionStore, repoDir }) {
  if (!plansInfo || !Array.isArray(plansInfo.plans) || plansInfo.plans.length === 0) {
    return plansInfo;
  }
  const effectiveRepo = plansInfo.detectedRepoRoot || repoDir || '';
  const annotated = [];
  for (const plan of plansInfo.plans) {
    const sessionCompletedIds = await collectSessionCompletedPhaseIds(
      sessionStore,
      effectiveRepo,
      plan.planDir
    );
    const completionMap = await detectCompletedPhases({
      repoDir: effectiveRepo,
      phases: plan.phases || [],
      sessionCompletedIds,
    });
    const phases = (plan.phases || []).map((ph) => {
      const info = completionMap[ph.id] || { completed: false, completedBy: null };
      return {
        ...ph,
        completed: Boolean(info.completed),
        completedBy: info.completedBy || null,
      };
    });
    annotated.push({
      ...plan,
      phases,
      completedCount: phases.filter((ph) => ph.completed).length,
    });
  }
  return { ...plansInfo, plans: annotated };
}

export function createAppHandlers({
  sessionStore,
  jobManager,
  mcpClientFactory,
  defaultRepoDir = '',
}) {
  return {
    async open_local_coder(args = {}) {
      const sessions = await sessionStore.listSessions({ archived: false });
      const activeJobs = jobManager.listActiveJobs();
      const repoDir = args.repo_dir ? path.resolve(args.repo_dir) : defaultRepoDir || '';
      const structured = {
        ok: true,
        focusSessionId: args.session_id || null,
        repoDir,
        planDir: args.plan_dir || '',
        dataDir: sessionStore.dataDir,
        sessionCount: sessions.length,
        activeJobsCount: activeJobs.length,
        recentSessions: sessions.slice(0, 12),
      };
      return {
        text: `Local Coder ready (${sessions.length} active sheet(s), ${activeJobs.length} running job(s)).`,
        structuredContent: structured,
      };
    },

    async coder_status() {
      const ollama = await probeOllamaStatus(mcpClientFactory, defaultRepoDir);
      const activeJobs = jobManager.listActiveJobs();
      const sessions = await sessionStore.listSessions({ includeAll: true });
      return {
        ok: true,
        dataDir: sessionStore.dataDir,
        totalSessions: sessions.length,
        activeJobs,
        ollama,
      };
    },

    async coder_export_plan_folder(args = {}) {
      const baseDir = resolvePlansBaseDir(args, defaultRepoDir);
      const result = await exportPlanFolder({
        baseDir,
        planName: args.plan_name,
        phases: args.phases,
        overwrite: Boolean(args.overwrite),
      });
      return {
        ok: true,
        ...result,
        phaseCount: result.createdFiles.length + result.skippedFiles.length,
      };
    },

    async app_get_bootstrap(args = {}) {
      const repoDir = args.repo_dir ? path.resolve(args.repo_dir) : defaultRepoDir || '';
      const [sessions, archivedSessions, ollama, repoState] = await Promise.all([
        sessionStore.listSessions({ archived: false }),
        sessionStore.listSessions({ archived: true }),
        probeOllamaStatus(mcpClientFactory, repoDir),
        repoDir ? inspectRepo(repoDir).catch(() => null) : Promise.resolve(null),
      ]);
      const rawPlansInfo = await scanPlansWithLegacy({ repo_dir: repoDir }, defaultRepoDir);
      const plansInfo = await annotatePlansWithCompletion(rawPlansInfo, {
        sessionStore,
        repoDir,
      });
      const recentRepos = Array.from(
        new Set([repoDir, ...sessions.map((s) => s.repoDir)].filter(Boolean))
      ).slice(0, 12);
      const activeSessionId = args.session_id || sessions[0]?.id || null;
      const activeSession = activeSessionId ? await sessionStore.getSession(activeSessionId) : null;
      const modelCatalog = recommendModelsFromInstalled(
        ollama?.installedModels || [],
        ollama?.roleModels || {}
      );
      return {
        ok: true,
        dataDir: sessionStore.dataDir,
        defaultRepoDir: repoDir,
        repoState,
        recentRepos,
        sessions,
        archivedCount: archivedSessions.length,
        activeSession,
        activeJobs: jobManager.listActiveJobs(),
        ollama,
        modelCatalog,
        plansInfo,
      };
    },

    async app_list_sessions(args = {}) {
      const sessions = await sessionStore.listSessions({
        query: args.query || '',
        archived: Boolean(args.archived),
        includeAll: Boolean(args.include_all),
        repoDir: args.repo_dir || '',
      });
      return { ok: true, sessions };
    },

    async app_get_session(args = {}) {
      const session = await sessionStore.getSession(args.session_id);
      if (!session) throw new Error(`Session not found: ${args.session_id}`);
      const repoState = session.repoDir ? await inspectRepo(session.repoDir).catch(() => null) : null;
      return { ok: true, session, repoState };
    },

    async app_create_session(args = {}) {
      const session = await sessionStore.createSession({
        title: args.title || 'New sheet',
        repoDir: args.repo_dir || defaultRepoDir || '',
        planDir: args.plan_dir || '',
        settings: args.settings || {},
      });
      return { ok: true, session };
    },

    async app_update_session(args = {}) {
      const session = await sessionStore.updateSession(args.session_id, {
        ...(args.title !== undefined ? { title: args.title } : {}),
        ...(args.pinned !== undefined ? { pinned: args.pinned } : {}),
        ...(args.archived !== undefined ? { archived: args.archived } : {}),
        ...(args.repo_dir !== undefined ? { repoDir: args.repo_dir } : {}),
        ...(args.plan_dir !== undefined ? { planDir: args.plan_dir } : {}),
        ...(args.settings !== undefined ? { settings: args.settings } : {}),
      });
      return { ok: true, session };
    },

    async app_delete_session(args = {}) {
      const active = jobManager.getActiveJobForSession(args.session_id);
      if (active) {
        jobManager.cancelJob(active.jobId);
      }
      return sessionStore.deleteSession(args.session_id);
    },

    async app_scan_plans(args = {}) {
      const rawInfo = await scanPlansWithLegacy(args, defaultRepoDir);
      const info = await annotatePlansWithCompletion(rawInfo, {
        sessionStore,
        repoDir: args.repo_dir || defaultRepoDir || '',
      });
      return { ok: true, ...info };
    },

    async app_init_plan(args = {}) {
      const baseDir = resolvePlansBaseDir(args, defaultRepoDir);
      const created = await scaffoldPlanDirectory({
        baseDir,
        planName: args.plan_name,
        phasesCount: Number.isInteger(args.phases_count) ? args.phases_count : 3,
      });
      return { ok: true, ...created };
    },

    async app_start_job(args = {}) {
      const started = await jobManager.startJob({
        sessionId: args.session_id,
        mode: args.mode,
        params: args.params || {},
      });
      return { ok: true, ...started };
    },

    async app_poll_job(args = {}) {
      const polled = jobManager.pollJob(args.job_id, args.cursor || 0);
      return { ok: true, ...polled };
    },

    async app_approve_plan(args = {}) {
      const res = jobManager.approvePlan(args.job_id, args.approved);
      return { ok: true, ...res };
    },

    async app_cancel_job(args = {}) {
      const res = jobManager.cancelJob(args.job_id);
      return { ok: true, ...res };
    },

    async app_get_diff(args = {}) {
      const repoDir = path.resolve(args.repo_dir);
      const state = await inspectRepo(repoDir);
      if (!state.isGitRepo) {
        return { ok: false, error: 'Directory is not a git repository.' };
      }
      const baseRef = typeof args.base_ref === 'string' && args.base_ref.trim() ? args.base_ref.trim() : '';
      const statArgs = baseRef ? ['diff', '--stat', baseRef] : ['diff', '--stat'];
      const diffArgs = baseRef ? ['diff', baseRef] : ['diff'];
      const [{ stdout: stat }, { stdout: diff }] = await Promise.all([
        execFileAsync('git', statArgs, { cwd: repoDir, maxBuffer: 4 * 1024 * 1024 }),
        execFileAsync('git', diffArgs, { cwd: repoDir, maxBuffer: 8 * 1024 * 1024 }),
      ]);
      const maxLen = 120000;
      return {
        ok: true,
        repoDir,
        branch: state.branch,
        isDirty: state.isDirty,
        baseRef: baseRef || null,
        diffStat: stat.trim(),
        diff: diff.length > maxLen ? `${diff.slice(0, maxLen)}\n... (truncated)` : diff,
        truncated: diff.length > maxLen,
      };
    },

    async app_read_file_snippet(args = {}) {
      const { absPath, relPath } = await assertSafeRepoPath(args.repo_dir, args.file_path);
      const raw = await fs.readFile(absPath, 'utf8');
      const lines = raw.split('\n');
      const start = Math.max(1, Number.isInteger(args.start_line) ? args.start_line : 1);
      const end = Math.min(lines.length, Number.isInteger(args.end_line) ? args.end_line : Math.min(lines.length, start + 199));
      const slice = lines.slice(start - 1, end).map((l, i) => `${start + i}: ${l}`).join('\n');
      return {
        ok: true,
        absPath,
        relPath,
        startLine: start,
        endLine: end,
        totalLines: lines.length,
        content: slice,
      };
    },

    async app_browse_dir(args = {}) {
      const homeDir = os.homedir();
      const requested = typeof args.dir === 'string' && args.dir.trim()
        ? path.resolve(args.dir.trim())
        : (defaultRepoDir && (await isDirectory(defaultRepoDir)) ? path.resolve(defaultRepoDir) : homeDir);

      let currentDir = requested;
      for (let i = 0; i < 15; i += 1) {
        if (await isDirectory(currentDir)) break;
        const parent = path.dirname(currentDir);
        if (parent === currentDir) {
          currentDir = homeDir;
          break;
        }
        currentDir = parent;
      }

      const parentCandidate = path.dirname(currentDir);
      const parentDir = parentCandidate === currentDir ? '' : parentCandidate;

      // Build quick-access root chips
      const quickRoots = [];
      const seenRoots = new Set();
      const pushRoot = (label, dirPath, kind) => {
        const resolved = path.resolve(dirPath);
        if (seenRoots.has(resolved)) return;
        seenRoots.add(resolved);
        quickRoots.push({ label, path: resolved, kind });
      };

      try {
        const allSessions = await sessionStore.listSessions({ includeAll: true });
        let recentCount = 0;
        for (const s of allSessions) {
          if (!s.repoDir || recentCount >= 6) continue;
          if (await isDirectory(s.repoDir)) {
            const before = seenRoots.size;
            pushRoot(path.basename(s.repoDir) || s.repoDir, s.repoDir, 'recent');
            if (seenRoots.size > before) recentCount += 1;
          }
        }
      } catch {
        // Ignore session listing failures
      }

      pushRoot('Home', homeDir, 'home');
      for (const name of ['Documentos', 'Documents', 'Projects', 'projects', 'workspace', 'Desktop']) {
        const candidate = path.join(homeDir, name);
        if (await isDirectory(candidate)) {
          pushRoot(name, candidate, 'folder');
        }
      }

      let rawEntries = [];
      let readError = '';
      try {
        rawEntries = await fs.readdir(currentDir, { withFileTypes: true });
      } catch (err) {
        readError = err?.message || 'Unable to read directory';
      }

      const dirNames = rawEntries
        .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
        .slice(0, 150);

      const entries = await Promise.all(
        dirNames.map(async (name) => {
          const fullPath = path.join(currentDir, name);
          const [isGitRepo, plansDirPath, isPlanFolder] = await Promise.all([
            pathExists(path.join(fullPath, '.git')),
            findPlansSubdir(fullPath),
            hasNumberedPhaseFiles(fullPath),
          ]);
          return {
            name,
            path: fullPath,
            isGitRepo,
            hasPlansDir: Boolean(plansDirPath),
            plansDirPath,
            isPlanFolder,
          };
        })
      );

      const [isGitRepo, detectedRepoRoot, plansDirPath, selfHasPhases] = await Promise.all([
        pathExists(path.join(currentDir, '.git')),
        findNearestGitRoot(currentDir),
        findPlansSubdir(currentDir),
        hasNumberedPhaseFiles(currentDir),
      ]);
      const hasPlansDir = Boolean(plansDirPath);
      const currentName = path.basename(currentDir).toLowerCase();
      const isNamedPlansDir = currentName === DEFAULT_PLANS_FOLDER || currentName === LEGACY_PLANS_FOLDER;

      let planCount = 0;
      let planNames = [];
      if (hasPlansDir) {
        const preview = await scanPlansUnder(plansDirPath);
        planCount = preview.plans.length;
        planNames = preview.plans.slice(0, 5).map((p) => p.planName);
      } else if (isNamedPlansDir || selfHasPhases) {
        const preview = await scanPlansUnder(currentDir);
        planCount = preview.plans.length;
        planNames = preview.plans.slice(0, 5).map((p) => p.planName);
      }

      return {
        ok: true,
        currentDir,
        parentDir,
        homeDir,
        isGitRepo,
        detectedRepoRoot,
        hasPlansDir,
        plansDirPath,
        planCount,
        planNames,
        quickRoots,
        entries,
        ...(readError ? { error: readError } : {}),
      };
    },
  };
}
