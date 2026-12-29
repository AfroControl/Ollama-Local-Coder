import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const SESSION_ID_RE = /^[A-Za-z0-9_-]{4,80}$/;

export function resolveDataDir(explicitDir = '') {
  const raw = explicitDir || process.env.OLLAMA_CODER_DATA_DIR || '';
  if (raw && String(raw).trim()) {
    return path.resolve(String(raw).trim());
  }
  return path.join(os.homedir(), '.local', 'share', 'ollama-local-coder', 'sessions');
}

export function assertValidSessionId(id) {
  const clean = String(id || '').trim();
  if (!SESSION_ID_RE.test(clean)) {
    throw new Error(`Invalid session id: "${id}"`);
  }
  return clean;
}

function generateId(prefix = 'ses') {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}_${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  const rand = crypto.randomBytes(2).toString('hex');
  return `${prefix}_${stamp}_${rand}`;
}

async function atomicWriteJson(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  await fs.rename(tmpPath, filePath);
}

function toSummary(session) {
  return {
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    pinned: Boolean(session.pinned),
    archived: Boolean(session.archived),
    repoDir: session.repoDir || '',
    baseBranch: session.baseBranch || '',
    activeBranch: session.activeBranch || '',
    planDir: session.planDir || '',
    mode: session.settings?.mode || 'run',
    activeJob: session.activeJob || null,
    lastStatus: session.lastStatus || 'idle',
    messageCount: Array.isArray(session.messages) ? session.messages.length : 0,
  };
}

function defaultSettings(overrides = {}) {
  return {
    mode: 'run',
    verifyCmd: '',
    web: false,
    webProvider: 'auto',
    dryRun: false,
    autoApprove: false,
    continueOnError: false,
    numCtx: 8192,
    maxSteps: 5,
    maxMinutes: 15,
    planMaxMinutes: 0,
    codeModel: '',
    verifyModel: '',
    ...overrides,
  };
}

/**
 * Shared atomic JSON session store used by both Antigravity MCP App and standalone local-coder ui.
 */
export class SessionStore {
  constructor(explicitDataDir = '') {
    this.dataDir = resolveDataDir(explicitDataDir);
    this.indexPath = path.join(this.dataDir, 'index.json');
    this.queues = new Map();
    this.indexQueue = Promise.resolve();
  }

  _sessionPath(id) {
    const clean = assertValidSessionId(id);
    return path.join(this.dataDir, `${clean}.json`);
  }

  _enqueue(key, fn) {
    const prev = this.queues.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    this.queues.set(key, next.catch(() => {}));
    return next;
  }

  _enqueueIndex(fn) {
    const next = this.indexQueue.then(fn, fn);
    this.indexQueue = next.catch(() => {});
    return next;
  }

  async _readIndexUnlocked() {
    try {
      const raw = await fs.readFile(this.indexPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.sessions)) {
        return parsed.sessions;
      }
    } catch {
      // Rebuild from disk below
    }
    return this._rebuildIndexUnlocked();
  }

  async _rebuildIndexUnlocked() {
    await fs.mkdir(this.dataDir, { recursive: true });
    const entries = await fs.readdir(this.dataDir, { withFileTypes: true });
    const summaries = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name === 'index.json') continue;
      const id = entry.name.slice(0, -5);
      if (!SESSION_ID_RE.test(id)) continue;
      try {
        const raw = await fs.readFile(path.join(this.dataDir, entry.name), 'utf8');
        const session = JSON.parse(raw);
        if (session?.id) summaries.push(toSummary(session));
      } catch {
        // Ignore corrupt files
      }
    }
    await atomicWriteJson(this.indexPath, { version: 1, sessions: summaries });
    return summaries;
  }

  async _upsertIndex(session) {
    const summary = toSummary(session);
    return this._enqueueIndex(async () => {
      const list = await this._readIndexUnlocked();
      const idx = list.findIndex((s) => s.id === summary.id);
      if (idx === -1) {
        list.push(summary);
      } else {
        list[idx] = summary;
      }
      await atomicWriteJson(this.indexPath, { version: 1, sessions: list });
    });
  }

  async _removeFromIndex(id) {
    return this._enqueueIndex(async () => {
      const list = await this._readIndexUnlocked();
      const filtered = list.filter((s) => s.id !== id);
      await atomicWriteJson(this.indexPath, { version: 1, sessions: filtered });
    });
  }

  async createSession({ title = 'New sheet', repoDir = '', planDir = '', settings = {} } = {}) {
    const id = generateId('ses');
    const now = new Date().toISOString();
    const session = {
      id,
      title: String(title || 'New sheet').trim().slice(0, 120) || 'New sheet',
      createdAt: now,
      updatedAt: now,
      pinned: false,
      archived: false,
      repoDir: repoDir ? path.resolve(repoDir) : '',
      baseBranch: '',
      activeBranch: '',
      planDir: planDir ? String(planDir).trim() : '',
      settings: defaultSettings(settings),
      activeJob: null,
      lastStatus: 'idle',
      messages: [],
    };
    await this._enqueue(id, async () => {
      await atomicWriteJson(this._sessionPath(id), session);
    });
    await this._upsertIndex(session);
    return session;
  }

  async getSession(id) {
    const filePath = this._sessionPath(id);
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      return JSON.parse(raw);
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      throw err;
    }
  }

  async listSessions({ query = '', archived = false, includeAll = false, repoDir = '' } = {}) {
    const list = await this._enqueueIndex(() => this._readIndexUnlocked());
    const q = String(query || '').trim().toLowerCase();
    const targetRepo = repoDir ? path.resolve(repoDir) : '';

    return list
      .filter((s) => {
        if (!includeAll && Boolean(s.archived) !== Boolean(archived)) return false;
        if (targetRepo && s.repoDir !== targetRepo) return false;
        if (q) {
          const hay = `${s.title} ${s.repoDir} ${s.activeBranch} ${s.planDir}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
        return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
      });
  }

  async updateSession(id, patch = {}) {
    const clean = assertValidSessionId(id);
    let updated = null;
    await this._enqueue(clean, async () => {
      const existing = await this.getSession(clean);
      if (!existing) throw new Error(`Session not found: ${clean}`);
      updated = {
        ...existing,
        ...(patch.title !== undefined ? { title: String(patch.title).trim().slice(0, 120) || existing.title } : {}),
        ...(patch.pinned !== undefined ? { pinned: Boolean(patch.pinned) } : {}),
        ...(patch.archived !== undefined ? { archived: Boolean(patch.archived) } : {}),
        ...(patch.repoDir !== undefined ? { repoDir: patch.repoDir ? path.resolve(patch.repoDir) : '' } : {}),
        ...(patch.baseBranch !== undefined ? { baseBranch: String(patch.baseBranch || '') } : {}),
        ...(patch.activeBranch !== undefined ? { activeBranch: String(patch.activeBranch || '') } : {}),
        ...(patch.planDir !== undefined ? { planDir: String(patch.planDir || '') } : {}),
        ...(patch.activeJob !== undefined ? { activeJob: patch.activeJob } : {}),
        ...(patch.lastStatus !== undefined ? { lastStatus: String(patch.lastStatus || 'idle') } : {}),
        ...(patch.settings && typeof patch.settings === 'object'
          ? { settings: { ...defaultSettings(existing.settings), ...patch.settings } }
          : {}),
        updatedAt: new Date().toISOString(),
      };
      await atomicWriteJson(this._sessionPath(clean), updated);
    });
    await this._upsertIndex(updated);
    return updated;
  }

  async appendMessage(id, msg) {
    const clean = assertValidSessionId(id);
    let savedMsg = null;
    let updated = null;
    await this._enqueue(clean, async () => {
      const existing = await this.getSession(clean);
      if (!existing) throw new Error(`Session not found: ${clean}`);
      savedMsg = {
        id: msg.id || generateId('msg'),
        role: msg.role || 'assistant',
        kind: msg.kind || 'note',
        ...(msg.text !== undefined ? { text: String(msg.text) } : {}),
        ...(msg.payload !== undefined ? { payload: msg.payload } : {}),
        ts: msg.ts || new Date().toISOString(),
      };
      const messages = Array.isArray(existing.messages) ? [...existing.messages, savedMsg] : [savedMsg];
      // Cap stored history safely to keep individual session JSON fast and compact
      const capped = messages.length > 400 ? messages.slice(-400) : messages;
      updated = {
        ...existing,
        messages: capped,
        updatedAt: new Date().toISOString(),
      };
      await atomicWriteJson(this._sessionPath(clean), updated);
    });
    await this._upsertIndex(updated);
    return savedMsg;
  }

  async updateMessage(id, msgId, patch = {}) {
    const clean = assertValidSessionId(id);
    let updatedMsg = null;
    let updated = null;
    await this._enqueue(clean, async () => {
      const existing = await this.getSession(clean);
      if (!existing) throw new Error(`Session not found: ${clean}`);
      const messages = (existing.messages || []).map((m) => {
        if (m.id !== msgId) return m;
        updatedMsg = {
          ...m,
          ...(patch.text !== undefined ? { text: String(patch.text) } : {}),
          ...(patch.payload !== undefined
            ? { payload: typeof m.payload === 'object' && m.payload && typeof patch.payload === 'object' ? { ...m.payload, ...patch.payload } : patch.payload }
            : {}),
        };
        return updatedMsg;
      });
      if (!updatedMsg) return;
      updated = {
        ...existing,
        messages,
        updatedAt: new Date().toISOString(),
      };
      await atomicWriteJson(this._sessionPath(clean), updated);
    });
    if (updated) await this._upsertIndex(updated);
    return updatedMsg;
  }

  async deleteSession(id) {
    const clean = assertValidSessionId(id);
    await this._enqueue(clean, async () => {
      await fs.rm(this._sessionPath(clean), { force: true });
    });
    await this._removeFromIndex(clean);
    return { deleted: true, id: clean };
  }
}
