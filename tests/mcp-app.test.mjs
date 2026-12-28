import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, '..', 'server', 'mcp-app.mjs');

class StdioClient {
  constructor(env) {
    this.nextId = 1;
    this.pending = new Map();
    this.proc = spawn(process.execPath, [SERVER_PATH], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });
    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.rl.on('line', (line) => {
      const t = line.trim();
      if (!t) return;
      let msg;
      try {
        msg = JSON.parse(t);
      } catch {
        return;
      }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        clearTimeout(timer);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    });
  }

  request(method, params = {}, timeoutMs = 15000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout: ${method}`)), timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async close() {
    this.rl.close();
    this.proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('MCP App server implements SEP-1865 resources, entrypoints, app-only visibility, and session lifecycle', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-mcp-app-'));
  const repoDir = path.join(tmpDir, 'repo');
  await fs.mkdir(repoDir, { recursive: true });

  const client = new StdioClient({
    OLLAMA_CODER_DATA_DIR: path.join(tmpDir, 'sessions'),
    OLLAMA_CODER_DEFAULT_REPO: repoDir,
    OLLAMA_LOG_ENABLED: 'false',
    OLLAMA_PIXEL_AGENTS: 'false',
  });

  try {
    const init = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    });
    assert.ok(init.capabilities.tools);
    assert.ok(init.capabilities.resources);

    const resources = await client.request('resources/list');
    assert.equal(resources.resources[0].uri, 'ui://ollama-local-coder/app.html');
    assert.equal(resources.resources[0].mimeType, 'text/html;profile=mcp-app');

    const readRes = await client.request('resources/read', { uri: 'ui://ollama-local-coder/app.html' });
    const html = readRes.contents[0].text;
    assert.equal(readRes.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(html.includes('<div id="app"></div>'));
    assert.ok(Buffer.byteLength(html, 'utf8') < 1024 * 1024);

    const toolsRes = await client.request('tools/list');
    const openTool = toolsRes.tools.find((t) => t.name === 'open_local_coder');
    assert.ok(openTool);
    assert.equal(openTool._meta.ui.resourceUri, 'ui://ollama-local-coder/app.html');
    const eps = openTool._meta['com.google.antigravity/ui'].entrypoints;
    assert.ok(eps.some((e) => e.type === 'global' && e.title === 'Local Coder'));
    assert.ok(eps.some((e) => e.type === 'aux_pane' && e.hideFloatingComposer === true));

    const appOnlyTools = toolsRes.tools.filter((t) => t.name.startsWith('app_'));
    assert.equal(appOnlyTools.length, 15);
    for (const tool of appOnlyTools) {
      assert.deepEqual(tool._meta.ui.visibility, ['app']);
    }

    // Handoff tool exports N phases cleanly
    const exp = await client.request('tools/call', {
      name: 'coder_export_plan_folder',
      arguments: {
        repo_dir: repoDir,
        plan_name: 'Cloud Handoff Plan',
        phases: [
          { title: 'Phase One', task: 'Add helper', files: ['src/h.mjs'], verify: 'node --test' },
          { title: 'Phase Two', task: 'Add tests', files: ['tests/h.test.mjs'], verify: 'node --test' },
        ],
      },
    });
    assert.equal(exp.isError ?? false, false);
    assert.equal(exp.structuredContent.phaseCount, 2);
    assert.ok(exp.structuredContent.planDir.includes(`${path.sep}local-plans${path.sep}`), 'Expected default export under local-plans/');

    // Also verify backwards-compatible scanning of legacy "planes ollama local/" folders
    const legacyPlanDir = path.join(repoDir, 'planes ollama local', 'Legacy Plan');
    await fs.mkdir(legacyPlanDir, { recursive: true });
    await fs.writeFile(
      path.join(legacyPlanDir, '01-legacy.md'),
      '---\ntask: Legacy phase\nfiles: [src/a.mjs]\nverify: node --test\n---\n# Legacy\n',
      'utf8'
    );

    const scan = await client.request('tools/call', {
      name: 'app_scan_plans',
      arguments: { repo_dir: repoDir },
    });
    assert.equal(scan.structuredContent.plans.length, 2);
    assert.ok(scan.structuredContent.plans.some((p) => p.planName === 'Cloud Handoff Plan'));
    assert.ok(scan.structuredContent.plans.some((p) => p.planName === 'Legacy Plan'));

    // Smart plan resolution: passing <repo>/local-plans, a single plan folder, or repo_dir=<repo>/local-plans
    await fs.mkdir(path.join(repoDir, '.git'), { recursive: true });
    const localPlansDir = path.join(repoDir, 'local-plans');
    const singlePlanDir = exp.structuredContent.planDir;

    const scanBase = await client.request('tools/call', {
      name: 'app_scan_plans',
      arguments: { base_dir: localPlansDir },
    });
    assert.equal(scanBase.structuredContent.plans.length, 1);
    assert.equal(scanBase.structuredContent.plans[0].planName, 'Cloud Handoff Plan');
    assert.equal(scanBase.structuredContent.detectedRepoRoot, repoDir);

    const scanSingle = await client.request('tools/call', {
      name: 'app_scan_plans',
      arguments: { base_dir: singlePlanDir },
    });
    assert.equal(scanSingle.structuredContent.plans.length, 1);
    assert.equal(scanSingle.structuredContent.plans[0].planName, 'Cloud Handoff Plan');
    assert.equal(scanSingle.structuredContent.detectedRepoRoot, repoDir);

    const scanRepoAsPlans = await client.request('tools/call', {
      name: 'app_scan_plans',
      arguments: { repo_dir: localPlansDir },
    });
    assert.equal(scanRepoAsPlans.structuredContent.plans.length, 1);
    assert.equal(scanRepoAsPlans.structuredContent.plans[0].planName, 'Cloud Handoff Plan');
    assert.equal(scanRepoAsPlans.structuredContent.detectedRepoRoot, repoDir);

    // Visual folder browser: parent dir shows repo with git + plans badges; local-plans shows plan folder
    const browseParent = await client.request('tools/call', {
      name: 'app_browse_dir',
      arguments: { dir: tmpDir, purpose: 'plan' },
    });
    assert.equal(browseParent.structuredContent.ok, true);
    assert.ok(Array.isArray(browseParent.structuredContent.quickRoots));
    const repoEntry = browseParent.structuredContent.entries.find((e) => e.name === 'repo');
    assert.ok(repoEntry);
    assert.equal(repoEntry.isGitRepo, true);
    assert.equal(repoEntry.hasPlansDir, true);
    assert.equal(repoEntry.plansDirPath, localPlansDir);

    const browseRepo = await client.request('tools/call', {
      name: 'app_browse_dir',
      arguments: { dir: repoDir, purpose: 'plan' },
    });
    assert.equal(browseRepo.structuredContent.isGitRepo, true);
    assert.equal(browseRepo.structuredContent.hasPlansDir, true);
    assert.equal(browseRepo.structuredContent.detectedRepoRoot, repoDir);
    assert.equal(browseRepo.structuredContent.planCount, 1);

    const browsePlans = await client.request('tools/call', {
      name: 'app_browse_dir',
      arguments: { dir: localPlansDir, purpose: 'plan' },
    });
    assert.equal(browsePlans.structuredContent.detectedRepoRoot, repoDir);
    const planEntry = browsePlans.structuredContent.entries.find((e) => e.name === 'Cloud Handoff Plan');
    assert.ok(planEntry);
    assert.equal(planEntry.isPlanFolder, true);

    // Session lifecycle
    const created = await client.request('tools/call', {
      name: 'app_create_session',
      arguments: { title: 'MCP Test Sheet', repo_dir: repoDir },
    });
    const sid = created.structuredContent.session.id;

    await client.request('tools/call', {
      name: 'app_update_session',
      arguments: { session_id: sid, title: 'Renamed Sheet', pinned: true },
    });
    const fetched = await client.request('tools/call', {
      name: 'app_get_session',
      arguments: { session_id: sid },
    });
    assert.equal(fetched.structuredContent.session.title, 'Renamed Sheet');
    assert.equal(fetched.structuredContent.session.pinned, true);

    await client.request('tools/call', {
      name: 'app_delete_session',
      arguments: { session_id: sid },
    });
    const listed = await client.request('tools/call', { name: 'app_list_sessions', arguments: {} });
    assert.equal(listed.structuredContent.sessions.length, 0);

    const boot = await client.request('tools/call', { name: 'app_get_bootstrap', arguments: { repo_dir: repoDir } });
    assert.ok(boot.structuredContent.modelCatalog);
    assert.equal(boot.structuredContent.modelCatalog.hardwareTiers.length, 4);
  } finally {
    await client.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
