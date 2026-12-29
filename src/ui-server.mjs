import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAppHandlers } from '../server/app-handlers.mjs';
import { JobManager } from './job-manager.mjs';
import { OllamaMcpClient } from './mcp-client.mjs';
import { SessionStore } from './session-store.mjs';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(SRC_DIR, '..');
const DEFAULT_HTML_PATH = path.join(PKG_ROOT, 'dist', 'app.html');

function isAllowedHost(hostHeader) {
  if (!hostHeader) return true;
  const host = String(hostHeader).split(':')[0].toLowerCase();
  return host === '127.0.0.1' || host === 'localhost';
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        reject(new Error('Request body too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body.'));
      }
    });
    req.on('error', reject);
  });
}

function safeTokenEquals(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string') return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Start a loopback-only HTTP + SSE server serving the exact same dist/app.html
 * and shared SessionStore used by the Antigravity MCP App (ideal for Android Studio).
 */
export async function startUiServer({
  port = 4317,
  defaultRepoDir = process.cwd(),
  dataDir = '',
  mcpServerPath = undefined,
  htmlPath = DEFAULT_HTML_PATH,
  sessionStore: customStore = null,
  mcpClientFactory: customFactory = null,
} = {}) {
  const csrfToken = crypto.randomBytes(32).toString('hex');
  const sseClients = new Set();

  const sessionStore = customStore || new SessionStore(dataDir);
  const mcpClientFactory =
    customFactory ||
    (async ({ allowedRoots = [], onProgress = null, abortSignal = null } = {}) => {
      const client = new OllamaMcpClient({
        serverPath: mcpServerPath,
        allowedRoots,
        onProgress,
        abortSignal,
      });
      await client.initialize();
      return client;
    });

  const jobManager = new JobManager({
    sessionStore,
    mcpClientFactory,
    onEvent: (payload) => {
      const data = `event: job\ndata: ${JSON.stringify(payload)}\n\n`;
      for (const res of sseClients) {
        try {
          res.write(data);
        } catch {
          sseClients.delete(res);
        }
      }
    },
  });

  const handlers = createAppHandlers({
    sessionStore,
    jobManager,
    mcpClientFactory,
    defaultRepoDir,
  });

  const heartbeat = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(': ping\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 15000);
  heartbeat.unref?.();

  const server = http.createServer(async (req, res) => {
    try {
      if (!isAllowedHost(req.headers.host)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden host header.' }));
        return;
      }

      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');

      if (req.method === 'GET' && (reqUrl.pathname === '/' || reqUrl.pathname === '/index.html')) {
        const rawHtml = await fs.readFile(htmlPath, 'utf8');
        const injected = rawHtml.replace(
          '</head>',
          `<meta name="lc-csrf" content="${csrfToken}">\n<script>window.__LOCAL_CODER_STANDALONE__=true;</script>\n</head>`
        );
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(injected);
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.write('event: connected\ndata: {"ok":true}\n\n');
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/tool') {
        const headerToken = String(req.headers['x-csrf-token'] || '');
        if (!safeTokenEquals(csrfToken, headerToken)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Invalid or missing CSRF token.' }));
          return;
        }
        const body = await readJsonBody(req);
        const toolName = String(body?.name || '').trim();
        const toolArgs = body?.arguments && typeof body.arguments === 'object' ? body.arguments : {};
        if (!Object.prototype.hasOwnProperty.call(handlers, toolName)) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `Unknown tool: ${toolName}` }));
          return;
        }
        const result = await handlers[toolName](toolArgs);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Not found' }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const url = `http://127.0.0.1:${actualPort}`;

  const close = async () => {
    clearInterval(heartbeat);
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // Ignore
      }
    }
    sseClients.clear();
    await new Promise((resolve) => server.close(() => resolve()));
  };

  return { server, url, port: actualPort, csrfToken, sessionStore, jobManager, close };
}
