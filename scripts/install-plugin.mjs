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
  const mcpConfig = {
    mcpServers: {
      coder: {
        command: process.execPath,
        args: ['${PLUGIN_ROOT}/server/mcp-app.mjs'],
        env: {
          OLLAMA_HOST: process.env.OLLAMA_HOST || 'http://localhost:11434',
        },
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
