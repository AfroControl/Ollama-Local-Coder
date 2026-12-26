import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startUiServer } from '../src/ui-server.mjs';

test('ui-server serves standalone HTML, enforces CSRF on /api/tool, and streams SSE /api/events', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-ui-srv-'));
  const ui = await startUiServer({
    port: 0,
    defaultRepoDir: tmpDir,
    dataDir: path.join(tmpDir, 'sessions'),
    mcpClientFactory: async () => ({
      async callToolJson() { return { status: 'running', roleModels: { code: 'qwen2.5-coder:7b', verify: 'qwen2.5-coder:14b' } }; },
      async close() {},
    }),
  });

  try {
    const htmlRes = await fetch(`${ui.url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('window.__LOCAL_CODER_STANDALONE__=true'));
    assert.ok(html.includes(`<meta name="lc-csrf" content="${ui.csrfToken}">`));

    // Missing CSRF must be rejected
    const badRes = await fetch(`${ui.url}/api/tool`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'app_list_sessions', arguments: {} }),
    });
    assert.equal(badRes.status, 403);

    // Valid CSRF succeeds
    const createRes = await fetch(`${ui.url}/api/tool`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': ui.csrfToken },
      body: JSON.stringify({ name: 'app_create_session', arguments: { title: 'Android Studio Sheet', repo_dir: tmpDir } }),
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    assert.equal(created.ok, true);
    assert.equal(created.session.title, 'Android Studio Sheet');

    const listRes = await fetch(`${ui.url}/api/tool`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': ui.csrfToken },
      body: JSON.stringify({ name: 'app_list_sessions', arguments: {} }),
    });
    const listed = await listRes.json();
    assert.equal(listed.sessions.length, 1);

    // SSE endpoint returns text/event-stream and initial connected event
    const ac = new AbortController();
    const sseRes = await fetch(`${ui.url}/api/events`, { signal: ac.signal });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);
    const reader = sseRes.body.getReader();
    const firstChunk = await reader.read();
    const text = new TextDecoder().decode(firstChunk.value);
    assert.match(text, /event: connected/);
    ac.abort();
  } finally {
    await ui.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
