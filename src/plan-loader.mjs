import fs from 'node:fs/promises';
import path from 'node:path';

const IGNORED_FILES = new Set(['readme.md', 'report.md']);

function stripQuotes(val) {
  const s = String(val ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function parseBool(val) {
  const s = stripQuotes(val).toLowerCase();
  return s === 'true' || s === 'yes' || s === '1';
}

function parseFrontmatter(rawText) {
  const match = rawText.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { meta: {}, body: rawText };
  }

  const lines = match[1].split(/\r?\n/);
  const meta = {};
  let currentListKey = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (trimmed.startsWith('- ') && currentListKey) {
      if (!Array.isArray(meta[currentListKey])) meta[currentListKey] = [];
      const item = stripQuotes(trimmed.slice(2));
      if (item) meta[currentListKey].push(item);
      continue;
    }

    const kv = trimmed.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) {
      currentListKey = null;
      continue;
    }

    const key = kv[1].toLowerCase().replace(/-/g, '_');
    const rawVal = kv[2].trim();

    if (!rawVal) {
      meta[key] = [];
      currentListKey = key;
      continue;
    }

    currentListKey = null;
    if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
      meta[key] = rawVal
        .slice(1, -1)
        .split(',')
        .map((s) => stripQuotes(s))
        .filter(Boolean);
    } else {
      meta[key] = stripQuotes(rawVal);
    }
  }

  return { meta, body: match[2] };
}

function parseInlineFiles(value) {
  if (Array.isArray(value)) return value.map((s) => String(s).trim()).filter(Boolean);
  if (typeof value !== 'string' || !value.trim()) return [];
  return value
    .split(',')
    .map((s) => stripQuotes(s))
    .filter(Boolean);
}

function extractTitle(body, fallback) {
  const heading = body.match(/^#\s+(.+)$/m);
  return heading ? heading[1].trim() : fallback;
}

/**
 * Parse a single phase Markdown file into structured metadata + body text.
 */
export function parsePhaseMarkdown(rawText, filePath = 'phase.md') {
  const fileName = path.basename(filePath);
  const id = fileName.replace(/\.md$/i, '');
  const { meta, body } = parseFrontmatter(String(rawText || ''));
  const title = extractTitle(body, id);

  const task = typeof meta.task === 'string' && meta.task.trim() ? meta.task.trim() : title;
  const verify = typeof meta.verify === 'string' ? meta.verify.trim() : '';
  const files = parseInlineFiles(meta.files);
  const web = meta.web !== undefined ? parseBool(meta.web) : false;
  const webQuery = typeof meta.web_query === 'string' ? meta.web_query.trim() : '';
  const rawMaxSteps = Number.parseInt(String(meta.max_steps ?? ''), 10);
  const maxSteps = Number.isInteger(rawMaxSteps) && rawMaxSteps >= 1 ? Math.min(10, rawMaxSteps) : null;

  return {
    id,
    filePath: path.resolve(filePath),
    fileName,
    title,
    task,
    verify,
    files,
    web,
    webQuery,
    maxSteps,
    specText: body.trim(),
  };
}

/**
 * Load all phase .md files in natural numeric order from a plan directory.
 * Ignores README.md, REPORT.md, and files starting with "_" or ".".
 */
export async function loadPlanDirectory(planDir) {
  const resolvedDir = path.resolve(planDir);
  let entries;
  try {
    const st = await fs.stat(resolvedDir);
    if (!st.isDirectory()) {
      throw new Error(`Plan path is not a directory: ${resolvedDir}`);
    }
    entries = await fs.readdir(resolvedDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Error(`Plan directory not found: ${resolvedDir}`);
    }
    throw err;
  }

  const mdFiles = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => {
      if (!/\.md$/i.test(name)) return false;
      if (name.startsWith('.') || name.startsWith('_')) return false;
      if (IGNORED_FILES.has(name.toLowerCase())) return false;
      return true;
    })
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

  if (mdFiles.length === 0) {
    throw new Error(
      `No phase .md files found in "${resolvedDir}". Add files like 01-fase-uno.md, 02-fase-dos.md.`
    );
  }

  const phases = [];
  for (const name of mdFiles) {
    const fullPath = path.join(resolvedDir, name);
    const content = await fs.readFile(fullPath, 'utf8');
    phases.push(parsePhaseMarkdown(content, fullPath));
  }

  return {
    planDir: resolvedDir,
    planName: path.basename(resolvedDir),
    phases,
  };
}

function buildStarterPhaseContent(phaseNumber, planName) {
  return [
    '---',
    `task: Describe the single goal for phase ${phaseNumber} of ${planName}`,
    'files:',
    '  # - src/example.mjs',
    'verify: ""',
    'web: false',
    'web_query: ""',
    'max_steps: 3',
    '---',
    '',
    `# Fase ${phaseNumber} — ${planName}`,
    '',
    '## 1. Objetivo único',
    'Describe en 1–2 frases qué debe cambiar en esta fase.',
    '',
    '## 2. Archivos exactos (1–3 archivos)',
    '- `ruta/relativa/archivo` *(editar o crear)*',
    '',
    '## 3. Contrato y reglas exactas',
    '- Firmas exactas, validaciones y casos borde.',
    '',
    '## 4. Qué NO tocar',
    '- No modificar archivos fuera de la lista anterior.',
    '',
    '## 5. Verificación',
    '- Comando: `node --test` (o `./gradlew test`)',
    '',
  ].join('\n');
}

/**
 * Scaffold `<baseDir>/<planName>/` with starter phase .md files without overwriting existing ones.
 */
export async function scaffoldPlanDirectory({
  baseDir = 'planes ollama local',
  planName,
  phasesCount = 3,
}) {
  const cleanName = String(planName || '').trim();
  if (!cleanName || cleanName.includes('/') || cleanName.includes('\\') || cleanName === '..') {
    throw new Error(`Invalid plan name: "${planName}"`);
  }

  const count = Math.max(1, Math.min(20, Number.isInteger(phasesCount) ? phasesCount : 3));
  const planDir = path.resolve(baseDir, cleanName);
  await fs.mkdir(planDir, { recursive: true });

  const createdFiles = [];
  const skippedFiles = [];

  for (let i = 1; i <= count; i += 1) {
    const padded = String(i).padStart(2, '0');
    const filePath = path.join(planDir, `${padded}-fase-${i}.md`);
    try {
      await fs.access(filePath);
      skippedFiles.push(filePath);
    } catch {
      await fs.writeFile(filePath, buildStarterPhaseContent(i, cleanName), 'utf8');
      createdFiles.push(filePath);
    }
  }

  return {
    baseDir: path.resolve(baseDir),
    planDir,
    planName: cleanName,
    createdFiles,
    skippedFiles,
  };
}

function slugifyPhase(text, fallback) {
  const s = String(text || fallback || 'fase')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return s || fallback;
}

/**
 * Export N structured phase .md files into `<baseDir>/<planName>/` cleanly.
 * Intended for Gemini/Claude handoff via coder_export_plan_folder.
 */
export async function exportPlanFolder({
  baseDir = 'planes ollama local',
  planName,
  phases,
  overwrite = false,
}) {
  const cleanName = String(planName || '').trim();
  if (!cleanName || cleanName.includes('/') || cleanName.includes('\\') || cleanName === '..' || cleanName === '.') {
    throw new Error(`Invalid plan name: "${planName}"`);
  }
  if (!Array.isArray(phases) || phases.length === 0) {
    throw new Error('Plan export requires a non-empty array of phases.');
  }

  const resolvedBase = path.resolve(baseDir);
  const planDir = path.resolve(resolvedBase, cleanName);
  if (!planDir.startsWith(resolvedBase + path.sep)) {
    throw new Error(`Unsafe plan directory path for "${planName}".`);
  }
  await fs.mkdir(planDir, { recursive: true });

  const createdFiles = [];
  const skippedFiles = [];
  const padWidth = Math.max(2, String(phases.length).length);

  for (let i = 0; i < phases.length; i += 1) {
    const phase = phases[i] || {};
    const num = String(i + 1).padStart(padWidth, '0');
    const slug = slugifyPhase(phase.slug || phase.title || phase.task, `fase-${i + 1}`);
    const fileName = `${num}-${slug}.md`;
    const filePath = path.join(planDir, fileName);

    let exists = false;
    try {
      await fs.access(filePath);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists && !overwrite) {
      skippedFiles.push(filePath);
      continue;
    }

    const files = Array.isArray(phase.files)
      ? phase.files.map((f) => String(f || '').trim()).filter(Boolean)
      : [];
    const frontmatterLines = [
      '---',
      `task: ${JSON.stringify(String(phase.task || phase.title || `Phase ${i + 1}`).trim())}`,
      files.length > 0 ? 'files:' : 'files: []',
      ...files.map((f) => `  - ${JSON.stringify(f)}`),
      `verify: ${JSON.stringify(String(phase.verify || '').trim())}`,
      `web: ${phase.web ? 'true' : 'false'}`,
      `web_query: ${JSON.stringify(String(phase.web_query || phase.webQuery || '').trim())}`,
      `max_steps: ${Number.isInteger(phase.max_steps) ? Math.max(1, Math.min(10, phase.max_steps)) : 4}`,
      '---',
      '',
    ];
    const body = String(phase.body || '').trim()
      ? String(phase.body).trim()
      : [
          `# ${phase.title || `Fase ${i + 1}`}`,
          '',
          '## 1. Objetivo único',
          String(phase.task || '').trim() || `Implementar fase ${i + 1}.`,
          '',
          '## 2. Archivos exactos',
          ...(files.length > 0 ? files.map((f) => `- \`${f}\``) : ['- *(por resolver)*']),
          '',
          '## 5. Verificación',
          `- Comando: \`${phase.verify || '(sin definir)'}\``,
        ].join('\n');

    await fs.writeFile(filePath, `${frontmatterLines.join('\n')}${body}\n`, 'utf8');
    createdFiles.push(filePath);
  }

  return {
    baseDir: resolvedBase,
    planDir,
    planName: cleanName,
    createdFiles,
    skippedFiles,
  };
}
