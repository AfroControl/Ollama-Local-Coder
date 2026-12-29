#!/usr/bin/env node
/**
 * Stdio MCP App server (SEP-1865) for Ollama Local Coder.
 * Exposes persistent dialogue sheets, async 14B -> 7B job control, and a single-file UI resource.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { JobManager } from '../src/job-manager.mjs';
import { OllamaMcpClient } from '../src/mcp-client.mjs';
import { SessionStore } from '../src/session-store.mjs';
import {
  APP_RESOURCE_URI,
  APP_TOOL_DEFINITIONS,
  createAppHandlers,
} from './app-handlers.mjs';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(SERVER_DIR, '..');
const DEFAULT_HTML_PATH = path.join(PKG_ROOT, 'dist', 'app.html');

function readServerVersion() {
  return '0.2.0';
}

async function readAppHtml() {
  const target = process.env.OLLAMA_CODER_APP_HTML
    ? path.resolve(process.env.OLLAMA_CODER_APP_HTML)
    : DEFAULT_HTML_PATH;
  const html = await fs.readFile(target, 'utf8');
  if (!html.trim()) {
    throw new Error(`UI bundle is empty: ${target}`);
  }
  return html;
}

const sessionStore = new SessionStore(process.env.OLLAMA_CODER_DATA_DIR || '');
const mcpClientFactory = async ({ allowedRoots = [], onProgress = null, abortSignal = null } = {}) => {
  const client = new OllamaMcpClient({
    serverPath: process.env.OLLAMA_MCP_SERVER_PATH || undefined,
    allowedRoots,
    onProgress,
    abortSignal,
  });
  await client.initialize();
  return client;
};
const jobManager = new JobManager({ sessionStore, mcpClientFactory });
const handlers = createAppHandlers({
  sessionStore,
  jobManager,
  mcpClientFactory,
  defaultRepoDir: process.env.OLLAMA_CODER_DEFAULT_REPO || '',
});

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    sendError(null, -32700, 'Parse error');
    return;
  }

  const { id, method, params } = req;
  const isNotification = id === undefined || id === null;

  try {
    if (method === 'initialize') {
      sendResult(id, {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: {
          name: 'ollama-local-coder',
          version: readServerVersion(),
        },
      });
    } else if (method === 'notifications/initialized') {
      // No response required
    } else if (method === 'ping') {
      if (!isNotification) sendResult(id, {});
    } else if (method === 'resources/list') {
      sendResult(id, {
        resources: [
          {
            uri: APP_RESOURCE_URI,
            name: 'Local Coder UI',
            description: 'Interactive studio UI for persistent local coding sheets.',
            mimeType: 'text/html;profile=mcp-app',
            _meta: {
              ui: { prefersBorder: false },
            },
          },
        ],
      });
    } else if (method === 'resources/read') {
      const uri = params?.uri;
      if (uri !== APP_RESOURCE_URI) {
        sendError(id, -32002, `Resource not found: ${uri}`);
        return;
      }
      const html = await readAppHtml();
      sendResult(id, {
        contents: [
          {
            uri: APP_RESOURCE_URI,
            mimeType: 'text/html;profile=mcp-app',
            text: html,
            _meta: {
              ui: { prefersBorder: false },
            },
          },
        ],
      });
    } else if (method === 'tools/list') {
      sendResult(id, { tools: APP_TOOL_DEFINITIONS });
    } else if (method === 'tools/call') {
      const name = params?.name || '';
      const args = params?.arguments || {};
      if (!Object.prototype.hasOwnProperty.call(handlers, name)) {
        sendResult(id, {
          isError: true,
          content: [{ type: 'text', text: `Unknown tool: ${name}` }],
        });
        return;
      }

      try {
        const res = await handlers[name](args);
        if (res && typeof res === 'object' && 'structuredContent' in res && 'text' in res) {
          sendResult(id, {
            content: [{ type: 'text', text: res.text }],
            structuredContent: res.structuredContent,
          });
        } else {
          sendResult(id, {
            content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
            structuredContent: res,
          });
        }
      } catch (err) {
        sendResult(id, {
          isError: true,
          content: [{ type: 'text', text: err?.message || String(err) }],
        });
      }
    } else if (!isNotification) {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    if (!isNotification) {
      sendError(id, -32603, err?.message || String(err));
    }
  }
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const job of jobManager.listActiveJobs()) {
    try {
      jobManager.cancelJob(job.jobId);
    } catch {
      // Ignore
    }
  }
  process.exit(0);
}

rl.on('close', shutdown);
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
