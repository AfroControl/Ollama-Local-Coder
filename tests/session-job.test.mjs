import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { JobManager } from '../src/job-manager.mjs';
import { classifyModelTag, recommendModelsFromInstalled } from '../src/model-catalog.mjs';
import { applyProgressEvent, createInitialProgress } from '../src/progress-tracker.mjs';
import { SessionStore } from '../src/session-store.mjs';
import { runPlanDirectoryWorkflow } from '../src/workflows.mjs';

const execFileAsync = promisify(execFile);

async function initTempGitRepo(baseDir, name, files) {
  const repoDir = path.join(baseDir, name);
  await fs.mkdir(repoDir, { recursive: true });
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repoDir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
  await execFileAsync('git', ['add', '.'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });
  return repoDir;
}

async function waitForStatus(jobManager, jobId, targetStatuses, timeoutMs = 5000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const polled = jobManager.pollJob(jobId, 0);
    if (targetStatuses.includes(polled.status)) return polled;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for job ${jobId} to reach ${targetStatuses.join('|')}`);
}

test('SessionStore CRUD, search, pin/archive, and id validation', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-session-'));
  try {
    const store = new SessionStore(tmpDir);
    const s1 = await store.createSession({ title: 'Auth refactor', repoDir: '/tmp/repo-a' });
    const s2 = await store.createSession({ title: 'Fix timeout bug', repoDir: '/tmp/repo-b' });

    await store.appendMessage(s1.id, { role: 'user', kind: 'prompt', text: 'Update token' });
    await store.updateSession(s2.id, { pinned: true });

    const list = await store.listSessions();
    assert.equal(list.length, 2);
    assert.equal(list[0].id, s2.id, 'Pinned session should sort first');

    const filtered = await store.listSessions({ query: 'token' });
    assert.equal(filtered.length, 0);
    const byTitle = await store.listSessions({ query: 'auth' });
    assert.equal(byTitle.length, 1);
    assert.equal(byTitle[0].id, s1.id);

    await store.updateSession(s1.id, { archived: true });
    assert.equal((await store.listSessions({ archived: false })).length, 1);
    assert.equal((await store.listSessions({ archived: true })).length, 1);

    await assert.rejects(() => store.getSession('../evil'), /Invalid session id/i);

    await store.deleteSession(s1.id);
    assert.equal(await store.getSession(s1.id), null);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('JobManager runs asynchronously, pauses for approval, approves, and cancels cleanly', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-job-'));
  try {
    const store = new SessionStore(path.join(tmpDir, 'sessions'));
    const repoDir = await initTempGitRepo(tmpDir, 'job-repo', {
      'src/val.mjs': 'export const n = 1;\n',
    });

    const mockMcpFactory = async () => ({
      async callToolJson(tool, args) {
        if (tool === 'ollama_status') return { roleModels: { code: 'qwen2.5-coder:7b', verify: 'qwen2.5-coder:14b' } };
        if (tool === 'ollama_repo_map') return { map: 'src/val.mjs (1L): export const n' };
        if (tool === 'ollama_extract') return { found: true, answer: 'n=1', excerpts: [] };
        if (tool === 'ollama_generate') {
          if (args.format?.properties?.steps) {
            return {
              parsed: {
                summary: 'Change n to 2',
                verify_command: '',
                steps: [{ id: 1, description: 'Update n', files: ['src/val.mjs'], action: 'edit' }],
              },
            };
          }
          return {
            parsed: {
              operations: [{ type: 'edit', path: 'src/val.mjs', search: 'export const n = 1;', replace: 'export const n = 2;' }],
              notes: 'ok',
            },
          };
        }
        if (tool === 'ollama_review_changes') {
          return { model: 'qwen2.5-coder:14b', llm_review: { risk_level: 'low', summary: 'Clean.' } };
        }
        throw new Error(`Unexpected tool: ${tool}`);
      },
      async close() {},
    });

    const manager = new JobManager({ sessionStore: store, mcpClientFactory: mockMcpFactory });

    // 1. Approve flow
    const s1 = await store.createSession({ title: 'Approve flow', repoDir });
    const started = Date.now();
    const job1 = await manager.startJob({
      sessionId: s1.id,
      mode: 'run',
      params: { task: 'Set n to 2', repoDir, explicitFiles: ['src/val.mjs'] },
    });
    assert.ok(Date.now() - started < 500, 'startJob should return immediately');

    const awaiting = await waitForStatus(manager, job1.jobId, ['awaiting_approval']);
    assert.ok(awaiting.pendingPlan);
    manager.approvePlan(job1.jobId, true);

    const done = await waitForStatus(manager, job1.jobId, ['completed']);
    assert.equal(done.status, 'completed');
    assert.equal(await fs.readFile(path.join(repoDir, 'src/val.mjs'), 'utf8'), 'export const n = 2;\n');

    const reloaded = await store.getSession(s1.id);
    assert.equal(reloaded.activeJob, null);
    assert.equal(reloaded.lastStatus, 'completed');
    const reportMsg = reloaded.messages.find((m) => m.kind === 'report');
    assert.ok(reportMsg);
    assert.ok(reportMsg.payload.progress, 'report should persist completed progress summary');
    assert.ok(reportMsg.payload.progress.finishedAt);
    assert.equal(reportMsg.payload.progress.steps[0].status, 'committed');
    assert.equal(reportMsg.payload.progress.review.status, 'done');
    assert.equal(done.progress.prep.discover, 'done');
    assert.equal(done.progress.prep.plan, 'done');
    assert.ok(done.progress.activity.length >= 4);

    // 2. Cancel while awaiting approval
    const repoDir2 = await initTempGitRepo(tmpDir, 'job-repo-cancel', {
      'src/val.mjs': 'export const n = 1;\n',
    });
    const s2 = await store.createSession({ title: 'Cancel flow', repoDir: repoDir2 });
    const job2 = await manager.startJob({
      sessionId: s2.id,
      mode: 'run',
      params: { task: 'Set n to 2', repoDir: repoDir2, explicitFiles: ['src/val.mjs'] },
    });
    await waitForStatus(manager, job2.jobId, ['awaiting_approval']);
    manager.cancelJob(job2.jobId);
    const cancelled = await waitForStatus(manager, job2.jobId, ['cancelled']);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(await fs.readFile(path.join(repoDir2, 'src/val.mjs'), 'utf8'), 'export const n = 1;\n');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('model-catalog classifies diverse user models and suggests optimal roles', () => {
  assert.equal(classifyModelTag('deepseek-coder:6.7b').role, 'code');
  assert.equal(classifyModelTag('codestral:22b').role, 'architect');
  assert.equal(classifyModelTag('nomic-embed-text:latest').role, 'embed');
  assert.equal(classifyModelTag('llama3.2-vision:11b').role, 'vision');
  assert.equal(classifyModelTag('llama3.2:3b').role, 'general');

  const rec = recommendModelsFromInstalled([
    'deepseek-coder:6.7b',
    'codestral:22b',
    'nomic-embed-text:latest',
    'llama3.2:3b',
  ]);
  assert.equal(rec.suggested.codeModel, 'deepseek-coder:6.7b');
  assert.equal(rec.suggested.verifyModel, 'codestral:22b');
  assert.equal(rec.suggested.embedModel, 'nomic-embed-text:latest');
  assert.equal(rec.missingTips.length, 0);
  assert.equal(rec.hardwareTiers.length, 4);

  const minimal = recommendModelsFromInstalled(['llama3.2:3b']);
  assert.equal(minimal.suggested.codeModel, 'llama3.2:3b');
  assert.equal(minimal.suggested.verifyModel, 'llama3.2:3b');
  assert.ok(minimal.missingTips.length >= 1);
});

test('progress-tracker tracks plan-dir phases, steps, retries, review, and ignores heartbeat overwrites', () => {
  const prog = createInitialProgress({ mode: 'plan-dir', startedAt: '2026-12-28T10:00:00.000Z', summary: 'Run plan' });

  applyProgressEvent(prog, {
    stage: 'plan_dir_loaded',
    planName: 'Cronista Plan',
    phases: [
      { id: '01-setup', index: 1, fileName: '01-setup.md', task: 'Setup module' },
      { id: '02-parser', index: 2, fileName: '02-parser.md', task: 'Add parser' },
    ],
    ts: '2026-12-28T10:00:01.000Z',
  });
  assert.equal(prog.phases.length, 2);
  applyProgressEvent(prog, { stage: 'branch_ready', branch: 'local-coder/cronista', ts: '2026-12-28T10:00:02.000Z' });
  applyProgressEvent(prog, { stage: 'phase_start', phaseId: '01-setup', phaseIndex: 1, totalPhases: 2, ts: '2026-12-28T10:00:03.000Z' });
  applyProgressEvent(prog, {
    stage: 'plan_done',
    phaseId: '01-setup',
    plan: { steps: [{ id: 1, description: 'Write helper', files: ['src/h.mjs'] }] },
    ts: '2026-12-28T10:00:05.000Z',
  });
  applyProgressEvent(prog, {
    stage: 'step_attempt_start',
    phaseId: '01-setup',
    stepId: 1,
    attempt: 1,
    model: 'qwen2.5-coder:7b',
    role: 'code',
    ts: '2026-12-28T10:00:06.000Z',
  });

  const beforeTotal = prog.totalEvents;
  applyProgressEvent(prog, { stage: 'progress', message: 'generating token 42', ts: '2026-12-28T10:00:07.000Z' });
  assert.equal(prog.currentStage, 'step_attempt_start', 'Heartbeat must not overwrite currentStage');
  assert.equal(prog.lastHeartbeatAt, '2026-12-28T10:00:07.000Z');
  assert.equal(prog.totalEvents, beforeTotal, 'Heartbeat must not flood activity log');

  applyProgressEvent(prog, { stage: 'patch_apply_start', phaseId: '01-setup', stepId: 1, ts: '2026-12-28T10:00:08.000Z' });
  assert.equal(prog.phases[0].steps[0].substage, 'patch');
  applyProgressEvent(prog, { stage: 'verify_start', phaseId: '01-setup', stepId: 1, command: 'node --test', ts: '2026-12-28T10:00:09.000Z' });
  assert.equal(prog.phases[0].steps[0].substage, 'verify');
  applyProgressEvent(prog, { stage: 'step_attempt_failed', phaseId: '01-setup', stepId: 1, error: 'AssertionError', ts: '2026-12-28T10:00:10.000Z' });
  assert.equal(prog.phases[0].steps[0].substage, 'retry');
  applyProgressEvent(prog, { stage: 'commit_start', phaseId: '01-setup', stepId: 1, ts: '2026-12-28T10:00:11.000Z' });
  applyProgressEvent(prog, { stage: 'step_committed', phaseId: '01-setup', stepId: 1, sha: 'abcdef123', touchedFiles: ['src/h.mjs'], ts: '2026-12-28T10:00:12.000Z' });
  applyProgressEvent(prog, { stage: 'phase_done', phaseId: '01-setup', status: 'completed', durationMs: 9000, ts: '2026-12-28T10:00:12.000Z' });
  applyProgressEvent(prog, { stage: 'phase_start', phaseId: '02-parser', phaseIndex: 2, totalPhases: 2, ts: '2026-12-28T10:00:13.000Z' });
  applyProgressEvent(prog, { stage: 'phase_done', phaseId: '02-parser', status: 'failed', error: 'Boom', ts: '2026-12-28T10:00:14.000Z' });
  applyProgressEvent(prog, { stage: 'review_start', model: 'qwen2.5-coder:14b', ts: '2026-12-28T10:00:15.000Z' });
  applyProgressEvent(prog, { stage: 'review_done', risk: 'low', ts: '2026-12-28T10:00:16.000Z' });
  applyProgressEvent(prog, { stage: 'job_finished', status: 'partial', ts: '2026-12-28T10:00:17.000Z' });

  assert.equal(prog.phases[0].status, 'completed');
  assert.equal(prog.phases[0].durationMs, 9000);
  assert.equal(prog.phases[0].steps[0].sha, 'abcdef123');
  assert.equal(prog.phases[1].status, 'failed');
  assert.equal(prog.phases[1].error, 'Boom');
  assert.equal(prog.review.risk, 'low');
  assert.equal(prog.finishedAt, '2026-12-28T10:00:17.000Z');
});

test('session defaultSettings includes planMaxMinutes: 0 and runPlanDirectoryWorkflow forwards models and auto-scales budget', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-plan-budget-'));
  try {
    const store = new SessionStore(path.join(tmpDir, 'sessions'));
    const session = await store.createSession({ title: 'Budget Check' });
    assert.equal(session.settings.planMaxMinutes, 0);

    const repoDir = await initTempGitRepo(tmpDir, 'plan-repo', {
      'src/item.mjs': 'export const item = 1;\n',
    });
    const planDir = path.join(tmpDir, 'local-plans', 'Sample Plan');
    await fs.mkdir(planDir, { recursive: true });
    await fs.writeFile(
      path.join(planDir, '01-update-item.md'),
      [
        '# Phase 1: Update item',
        'task: Change item to 2 in src/item.mjs',
        'files:',
        '  - src/item.mjs',
        '',
        'Set `item` to `2`.',
        '',
      ].join('\n'),
      'utf8'
    );

    const seenModels = [];
    const seenEvents = [];
    const mockMcp = {
      async callToolJson(tool, args) {
        if (tool === 'ollama_status') {
          return {
            defaultModel: 'gemma4:e4b',
            installedModels: ['gemma4:e4b', 'qwen2.5-coder:7b', 'qwen2.5-coder:14b'],
            roleModels: { code: 'gemma4:e4b', verify: 'gemma4:e4b' },
          };
        }
        if (tool === 'ollama_repo_map') return { map: 'src/item.mjs (1L): export const item' };
        if (tool === 'ollama_extract') return { found: true, answer: 'item = 1', excerpts: [] };
        if (tool === 'ollama_generate') {
          seenModels.push({ model: args.model, isPlan: Boolean(args.format?.properties?.steps), maxTokens: args.max_tokens });
          if (args.format?.properties?.steps) {
            return {
              parsed: {
                summary: 'Update item',
                verify_command: '',
                steps: [{ id: 1, description: 'Change item to 2', files: ['src/item.mjs'], action: 'edit' }],
              },
            };
          }
          return {
            parsed: {
              operations: [{ type: 'edit', path: 'src/item.mjs', search: 'export const item = 1;', replace: 'export const item = 2;' }],
              notes: 'ok',
            },
          };
        }
        throw new Error(`Unexpected mock tool: ${tool}`);
      },
    };

    const result = await runPlanDirectoryWorkflow({
      mcpClient: mockMcp,
      repoDir,
      planDir,
      dryRun: true,
      yes: true,
      onEvent: (ev) => seenEvents.push(ev),
    });

    const loadedEv = seenEvents.find((e) => e.stage === 'plan_dir_loaded');
    assert.ok(loadedEv, 'Expected plan_dir_loaded event');
    assert.ok(loadedEv.maxMinutes >= 45, `Expected auto-scaled maxMinutes >= 45, got ${loadedEv.maxMinutes}`);
    assert.equal(result.results[0].models.code, 'qwen2.5-coder:7b');
    assert.equal(result.results[0].models.verify, 'qwen2.5-coder:14b');
    const planCall = seenModels.find((m) => m.isPlan);
    const patchCall = seenModels.find((m) => !m.isPlan);
    assert.equal(planCall.model, 'qwen2.5-coder:14b');
    assert.equal(planCall.maxTokens, 2048);
    assert.equal(patchCall.model, 'qwen2.5-coder:7b');
    assert.ok(patchCall.maxTokens >= 3072);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('JobManager cancels in-flight MCP call immediately (< 1s)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-instant-cancel-'));
  try {
    const store = new SessionStore(path.join(tmpDir, 'sessions'));
    const repoDir = await initTempGitRepo(tmpDir, 'cancel-inflight-repo', {
      'src/a.mjs': 'export const a = 1;\n',
    });

    let closeCalled = false;
    let rejectInFlight = null;
    let inFlightStarted = false;

    const mockFactory = async () => ({
      async callToolJson(tool) {
        if (tool === 'ollama_status') {
          return { roleModels: { code: 'qwen2.5-coder:7b', verify: 'qwen2.5-coder:14b' } };
        }
        if (tool === 'ollama_repo_map') return { map: 'src/a.mjs (1L)' };
        if (tool === 'ollama_extract') {
          inFlightStarted = true;
          return new Promise((_, reject) => {
            rejectInFlight = reject;
            const t = setTimeout(() => reject(new Error('Should have been aborted immediately')), 30000);
            t.unref?.();
          });
        }
        throw new Error(`Unexpected tool: ${tool}`);
      },
      async close() {
        closeCalled = true;
        if (rejectInFlight) {
          const err = new Error('Cancelled by user.');
          err.name = 'AbortError';
          const fn = rejectInFlight;
          rejectInFlight = null;
          fn(err);
        }
      },
    });

    const manager = new JobManager({ sessionStore: store, mcpClientFactory: mockFactory });
    const session = await store.createSession({ title: 'Instant cancel', repoDir });
    const job = await manager.startJob({
      sessionId: session.id,
      mode: 'run',
      params: { task: 'Edit a', repoDir, explicitFiles: ['src/a.mjs'], autoApprove: true },
    });

    const deadline = Date.now() + 2000;
    while (!inFlightStarted && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(inFlightStarted, 'Expected ollama_extract to be in-flight');

    const cancelStart = Date.now();
    manager.cancelJob(job.jobId);
    const done = await waitForStatus(manager, job.jobId, ['cancelled'], 2000);
    const elapsed = Date.now() - cancelStart;

    assert.equal(done.status, 'cancelled');
    assert.equal(closeCalled, true);
    assert.ok(elapsed < 1000, `Expected immediate cancellation (<1000ms), got ${elapsed}ms`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
