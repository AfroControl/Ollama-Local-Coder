import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { JobManager } from '../src/job-manager.mjs';
import { classifyModelTag, recommendModelsFromInstalled } from '../src/model-catalog.mjs';
import { SessionStore } from '../src/session-store.mjs';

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
    assert.ok(reloaded.messages.some((m) => m.kind === 'report'));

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
