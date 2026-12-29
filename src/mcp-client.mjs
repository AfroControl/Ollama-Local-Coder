import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(SRC_DIR, '..');

/**
 * Resolve the ollama-local-mcp server entrypoint without hardcoding user paths.
 * Priority:
 *   1. explicitPath / process.env.OLLAMA_MCP_SERVER_PATH
 *   2. Global plugin install (~/.gemini/config/plugins/ollama-local/server/index.mjs)
 *   3. Sibling repository layouts
 */
export function resolveMcpServerPath(explicitPath) {
  const candidates = [];
  const envOverride = explicitPath || process.env.OLLAMA_MCP_SERVER_PATH;
  if (envOverride && String(envOverride).trim()) {
    candidates.push(path.resolve(String(envOverride).trim()));
  }
  candidates.push(
    path.join(os.homedir(), '.gemini', 'config', 'plugins', 'ollama-local', 'server', 'index.mjs'),
    path.resolve(PKG_ROOT, '..', 'ollama-local-mcp', 'server', 'index.mjs'),
    path.resolve(PKG_ROOT, '..', '..', 'Ollama Local MCP', 'ollama-local-mcp', 'server', 'index.mjs')
  );

  for (const candidate of candidates) {
    try {
      if (fsSync.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Try next candidate
    }
  }

  throw new Error(
    `Could not locate ollama-local-mcp server/index.mjs.\nChecked:\n${candidates.map((c) => `  - ${c}`).join('\n')}\nSet OLLAMA_MCP_SERVER_PATH=/path/to/ollama-local-mcp/server/index.mjs.`
  );
}

function mergeAllowedRoots(existing, extraRoots = []) {
  const parts = [];
  if (typeof existing === 'string' && existing.trim()) {
    const sep = existing.includes(path.delimiter) ? path.delimiter : ',';
    for (const item of existing.split(sep)) {
      const trimmed = item.trim();
      if (trimmed) parts.push(path.resolve(trimmed));
    }
  }
  for (const root of extraRoots) {
    if (typeof root === 'string' && root.trim()) {
      parts.push(path.resolve(root.trim()));
    }
  }
  return Array.from(new Set(parts)).join(path.delimiter);
}

const COMPANION_ENV_KEYS = [
  'OLLAMA_HOST',
  'OLLAMA_DEFAULT_MODEL',
  'OLLAMA_CODE_MODEL',
  'OLLAMA_VERIFY_MODEL',
  'OLLAMA_VISION_MODEL',
  'OLLAMA_EMBED_MODEL',
  'OLLAMA_NUM_CTX',
  'OLLAMA_AUTO_DEEP_MIN_LINES',
  'OLLAMA_AUTO_DEEP_MIN_FILES',
  'OLLAMA_ENFORCE_LLM_REVIEW',
  'OLLAMA_PIXEL_AGENTS',
];

function readCompanionPluginEnv() {
  try {
    const cfgPath = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'ollama-local', 'mcp_config.json');
    const raw = fsSync.readFileSync(cfgPath, 'utf8');
    const cfg = JSON.parse(raw);
    const servers = cfg?.mcpServers && typeof cfg.mcpServers === 'object' ? cfg.mcpServers : {};
    const serverEntry = servers['ollama-local'] || Object.values(servers)[0];
    const sourceEnv = serverEntry?.env && typeof serverEntry.env === 'object' ? serverEntry.env : {};
    const picked = {};
    for (const key of COMPANION_ENV_KEYS) {
      const val = sourceEnv[key];
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        picked[key] = String(val);
      }
    }
    return picked;
  } catch {
    return {};
  }
}

function makeAbortError(message = 'Cancelled by user.') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

export class OllamaMcpClient {
  constructor(options = {}) {
    this.serverPath = resolveMcpServerPath(options.serverPath);
    this.onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
    this.abortSignal = options.abortSignal || null;
    this._onAbort = null;
    this.nextId = 1;
    this.progressSeq = 1;
    this.pending = new Map();
    this.progressHandlers = new Map();
    this.stderr = '';
    this.closed = false;

    const baseEnv = { ...process.env };
    const companionEnv = options.inheritPluginEnv === false ? {} : readCompanionPluginEnv();
    const inheritedEnv = {};
    for (const [key, val] of Object.entries(companionEnv)) {
      if (typeof baseEnv[key] !== 'string' || baseEnv[key].trim() === '') {
        inheritedEnv[key] = val;
      }
    }
    const mergedRoots = mergeAllowedRoots(
      baseEnv.OLLAMA_ALLOWED_ROOTS,
      options.allowedRoots || []
    );

    this.env = {
      ...inheritedEnv,
      ...baseEnv,
      OLLAMA_TOOL_GROUPS: baseEnv.OLLAMA_TOOL_GROUPS || 'core,agent,qa,fs',
      OLLAMA_ALLOW_RUN: baseEnv.OLLAMA_ALLOW_RUN || 'true',
      OLLAMA_ALLOW_WRITE: baseEnv.OLLAMA_ALLOW_WRITE || 'true',
      OLLAMA_REQUEST_TIMEOUT_MS: baseEnv.OLLAMA_REQUEST_TIMEOUT_MS || '600000',
      ...(mergedRoots ? { OLLAMA_ALLOWED_ROOTS: mergedRoots } : {}),
      ...(options.env || {}),
    };

    this.proc = spawn(process.execPath, [this.serverPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: this.env,
    });

    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.rl.on('line', (line) => this._handleLine(line));
    this.proc.stderr.on('data', (chunk) => {
      this.stderr += String(chunk);
      if (this.stderr.length > 16000) {
        this.stderr = this.stderr.slice(-16000);
      }
    });
    this.proc.on('exit', (code, signal) => {
      if (this.pending.size > 0) {
        const err = this.closed
          ? makeAbortError('Cancelled by user.')
          : new Error(
              `MCP server exited unexpectedly (code=${code}, signal=${signal}). stderr=${this.stderr.trim()}`
            );
        this._rejectPending(err);
      }
    });

    if (this.abortSignal) {
      if (this.abortSignal.aborted) {
        void this.close('Cancelled by user.');
      } else {
        this._onAbort = () => {
          void this.close('Cancelled by user.');
        };
        this.abortSignal.addEventListener('abort', this._onAbort, { once: true });
      }
    }
  }

  _rejectPending(err) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    this.pending.clear();
    this.progressHandlers.clear();
  }

  _handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (msg.method === 'notifications/progress' && msg.params) {
      const token = msg.params.progressToken;
      const toolName = this.progressHandlers.get(token);
      if (this.onProgress) {
        this.onProgress({
          tool: toolName || 'unknown',
          progress: msg.params.progress,
          message: msg.params.message || '',
        });
      }
      return;
    }

    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const { resolve, reject, timer, progressToken } = this.pending.get(msg.id);
      clearTimeout(timer);
      this.pending.delete(msg.id);
      if (progressToken !== undefined) {
        this.progressHandlers.delete(progressToken);
      }
      if (msg.error) {
        reject(new Error(`JSON-RPC error ${msg.error.code}: ${msg.error.message}`));
      } else {
        resolve(msg.result);
      }
    }
  }

  request(method, params = {}, timeoutMs = 300000, progressToken = undefined) {
    if (this.closed || this.abortSignal?.aborted) {
      return Promise.reject(makeAbortError('Cancelled by user.'));
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (progressToken !== undefined) {
          this.progressHandlers.delete(progressToken);
        }
        reject(
          new Error(
            `MCP request "${method}" timed out after ${timeoutMs}ms. stderr=${this.stderr.trim()}`
          )
        );
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, progressToken });
      this.proc.stdin.write(`${payload}\n`);
    });
  }

  notify(method, params = {}) {
    if (this.closed) return;
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async initialize() {
    const res = await this.request(
      'initialize',
      {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'ollama-local-coder', version: '0.1.0' },
      },
      30000
    );
    this.notify('notifications/initialized');
    return res;
  }

  async callTool(name, args = {}, timeoutMs = 300000) {
    const progressToken = `coder-${this.progressSeq++}`;
    this.progressHandlers.set(progressToken, name);
    return this.request(
      'tools/call',
      {
        name,
        arguments: args,
        _meta: { progressToken },
      },
      timeoutMs,
      progressToken
    );
  }

  async callToolJson(name, args = {}, timeoutMs = 300000) {
    const res = await this.callTool(name, args, timeoutMs);
    const text = res?.content?.[0]?.text ?? '';
    if (res?.isError) {
      throw new Error(`MCP tool "${name}" failed: ${text || 'Unknown error'}`);
    }
    try {
      return JSON.parse(text);
    } catch {
      return { raw: text };
    }
  }

  async close(reason = 'OllamaMcpClient closed.') {
    if (this.closed) return;
    this.closed = true;
    if (this.abortSignal && this._onAbort) {
      try {
        this.abortSignal.removeEventListener('abort', this._onAbort);
      } catch {
        // Ignore
      }
      this._onAbort = null;
    }
    this._rejectPending(makeAbortError(reason));
    try {
      this.rl.close();
    } catch {
      // Ignore
    }
    if (this.proc.exitCode === null && !this.proc.killed) {
      try {
        this.proc.kill('SIGTERM');
      } catch {
        // Ignore
      }
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (this.proc.exitCode === null) {
            try {
              this.proc.kill('SIGKILL');
            } catch {
              // Ignore
            }
          }
          resolve();
        }, 1000);
        timer.unref?.();
        this.proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }
}
