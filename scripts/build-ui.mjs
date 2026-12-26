#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(SCRIPTS_DIR, '..');
const UI_DIR = path.join(PKG_ROOT, 'ui');
const DIST_DIR = path.join(PKG_ROOT, 'dist');
const OUT_HTML = path.join(DIST_DIR, 'app.html');

async function main() {
  const [template, css] = await Promise.all([
    fs.readFile(path.join(UI_DIR, 'index.html'), 'utf8'),
    fs.readFile(path.join(UI_DIR, 'src', 'styles.css'), 'utf8'),
  ]);

  const result = await esbuild.build({
    entryPoints: [path.join(UI_DIR, 'src', 'main.ts')],
    bundle: true,
    minify: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    logLevel: 'warning',
  });

  const js = result.outputFiles[0].text;
  const html = template
    .replace('/*__INLINE_CSS__*/', () => css)
    .replace('/*__INLINE_JS__*/', () => js.replace(/<\/script>/gi, '<\\/script>'));

  // Enforce Antigravity CSP safety: no external script/stylesheet tags
  if (/<script[^>]+src=/i.test(html) || /<link[^>]+href=["']https?:\/\//i.test(html)) {
    throw new Error('Build rejected: dist/app.html must not reference external scripts or stylesheets.');
  }

  const byteSize = Buffer.byteLength(html, 'utf8');
  if (byteSize > 1024 * 1024) {
    throw new Error(`Build rejected: dist/app.html exceeds 1 MiB (${byteSize} bytes).`);
  }

  await fs.mkdir(DIST_DIR, { recursive: true });
  await fs.writeFile(OUT_HTML, html, 'utf8');
  console.log(`Built dist/app.html (${(byteSize / 1024).toFixed(1)} KB)`);
}

main().catch((err) => {
  console.error(err?.message || String(err));
  process.exit(1);
});
