#!/usr/bin/env node
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(SCRIPTS_DIR, '..');
const TARGET_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'ollama-local-coder');

const COPY_ITEMS = [
  'plugin.json',
  'package.json',
  'assets',
  'skills',
  'server',
  'src',
  'bin',
  'dist',
  'docs',
];

async function copyRecursive(src, dest) {
  const st = await fs.stat(src);
  if (st.isDirectory()) {
    await fs.mkdir(dest, { recursive: true });
    const entries = await fs.readdir(src);
    for (const name of entries) {
      await copyRecursive(path.join(src, name), path.join(dest, name));
    }
  } else {
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(src, dest);
  }
}

const COMPANION_OLLAMA_ENV_KEYS = [
  'OLLAMA_HOST',
  'OLLAMA_DEFAULT_MODEL',
  'OLLAMA_CODE_MODEL',
  'OLLAMA_VERIFY_MODEL',
  'OLLAMA_VISION_MODEL',
  'OLLAMA_EMBED_MODEL',
  'OLLAMA_PIXEL_AGENTS',
];

async function readCompanionOllamaEnv() {
  try {
    const cfgPath = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'ollama-local', 'mcp_config.json');
    const raw = await fs.readFile(cfgPath, 'utf8');
    const cfg = JSON.parse(raw);
    const servers = cfg?.mcpServers && typeof cfg.mcpServers === 'object' ? cfg.mcpServers : {};
    const serverEntry = servers['ollama-local'] || Object.values(servers)[0];
    const sourceEnv = serverEntry?.env && typeof serverEntry.env === 'object' ? serverEntry.env : {};
    const picked = {};
    for (const key of COMPANION_OLLAMA_ENV_KEYS) {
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

const PRESERVED_USER_ENV_KEYS = [
  'TAVILY_API_KEY',
  'BRAVE_API_KEY',
  'OLLAMA_WEB_PROVIDER',
];

async function readExistingTargetEnv() {
  try {
    const cfgPath = path.join(TARGET_DIR, 'mcp_config.json');
    const raw = await fs.readFile(cfgPath, 'utf8');
    const cfg = JSON.parse(raw);
    const sourceEnv = cfg?.mcpServers?.coder?.env && typeof cfg.mcpServers.coder.env === 'object'
      ? cfg.mcpServers.coder.env
      : {};
    const picked = {};
    for (const key of PRESERVED_USER_ENV_KEYS) {
      const val = sourceEnv[key];
      if (typeof val === 'string' && val.trim() !== '') {
        picked[key] = val;
      }
    }
    return picked;
  } catch {
    return {};
  }
}

async function main() {
  // Ensure dist/app.html exists before installing
  await fs.access(path.join(PKG_ROOT, 'dist', 'app.html')).catch(() => {
    throw new Error('dist/app.html is missing. Run "npm run build:ui" first.');
  });

  await fs.mkdir(TARGET_DIR, { recursive: true });
  for (const item of COPY_ITEMS) {
    const src = path.join(PKG_ROOT, item);
    const dest = path.join(TARGET_DIR, item);
    await fs.rm(dest, { recursive: true, force: true });
    await copyRecursive(src, dest);
  }

  // Write installed mcp_config.json using the current absolute node binary
  // so GUI launches always find Node even when nvm/fnm is not on PATH.
  const companionEnv = await readCompanionOllamaEnv();
  const existingUserEnv = await readExistingTargetEnv();
  const mergedEnv = {};
  for (const key of COMPANION_OLLAMA_ENV_KEYS) {
    const procVal = process.env[key];
    if (typeof procVal === 'string' && procVal.trim() !== '') {
      mergedEnv[key] = procVal;
    } else if (companionEnv[key]) {
      mergedEnv[key] = companionEnv[key];
    }
  }
  for (const key of PRESERVED_USER_ENV_KEYS) {
    const procVal = process.env[key];
    if (typeof procVal === 'string' && procVal.trim() !== '') {
      mergedEnv[key] = procVal;
    } else if (existingUserEnv[key]) {
      mergedEnv[key] = existingUserEnv[key];
    }
  }
  if (!mergedEnv.OLLAMA_HOST) {
    mergedEnv.OLLAMA_HOST = 'http://localhost:11434';
  }

  const mcpConfig = {
    mcpServers: {
      coder: {
        command: process.execPath,
        args: ['${PLUGIN_ROOT}/server/mcp-app.mjs'],
        env: mergedEnv,
      },
    },
  };
  await fs.writeFile(
    path.join(TARGET_DIR, 'mcp_config.json'),
    `${JSON.stringify(mcpConfig, null, 2)}\n`,
    'utf8'
  );

  console.log(`Installed Antigravity plugin to: ${TARGET_DIR}`);
  console.log(`Using Node binary: ${process.execPath}`);
}

main().catch((err) => {
  console.error(err?.message || String(err));
  process.exit(1);
});
