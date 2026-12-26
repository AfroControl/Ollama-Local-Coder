import fsSync from 'node:fs';
import path from 'node:path';

/**
 * Parse relative file paths from ollama_repo_map text output.
 * Format: "src/foo.mjs (42L): function bar, ..."
 */
export function parseRepoMapPaths(mapText) {
  if (typeof mapText !== 'string' || !mapText.trim()) return [];
  const paths = [];
  const seen = new Set();
  for (const line of mapText.split('\n')) {
    const match = line.match(/^(.+?)\s+\(\d+L\)(?::|$)/);
    if (!match) continue;
    const rel = match[1].trim().replace(/\\/g, '/');
    if (rel && !seen.has(rel)) {
      seen.add(rel);
      paths.push(rel);
    }
  }
  return paths;
}

function normalizeRel(raw, repoDir) {
  let value = String(raw || '').trim().replace(/\\/g, '/');
  if (!value) return '';
  if (repoDir) {
    const normRoot = path.resolve(repoDir).replace(/\\/g, '/').replace(/\/+$/, '');
    if (value.startsWith(`${normRoot}/`)) {
      value = value.slice(normRoot.length + 1);
    }
  }
  value = value.replace(/^\.\//, '').replace(/^\/+/, '');
  return value;
}

function bigrams(str) {
  const s = str.toLowerCase();
  if (s.length < 2) return [s];
  const out = [];
  for (let i = 0; i < s.length - 1; i += 1) {
    out.push(s.slice(i, i + 2));
  }
  return out;
}

function diceCoefficient(a, b) {
  if (!a || !b) return 0;
  if (a.toLowerCase() === b.toLowerCase()) return 1;
  const bgA = bigrams(a);
  const bgB = bigrams(b);
  const counts = new Map();
  for (const g of bgA) counts.set(g, (counts.get(g) || 0) + 1);
  let overlap = 0;
  for (const g of bgB) {
    const c = counts.get(g) || 0;
    if (c > 0) {
      overlap += 1;
      counts.set(g, c - 1);
    }
  }
  return (2 * overlap) / (bgA.length + bgB.length);
}

function pathSimilarity(queryRel, candidateRel) {
  const qLower = queryRel.toLowerCase();
  const cLower = candidateRel.toLowerCase();
  const qBase = path.posix.basename(qLower);
  const cBase = path.posix.basename(cLower);
  const baseScore = diceCoefficient(qBase, cBase);
  const fullScore = diceCoefficient(qLower, cLower);
  const qSegs = new Set(qLower.split('/').filter(Boolean));
  const cSegs = cLower.split('/').filter(Boolean);
  let segOverlap = 0;
  for (const s of cSegs) {
    if (qSegs.has(s)) segOverlap += 1;
  }
  const segBonus = cSegs.length > 0 ? segOverlap / Math.max(qSegs.size, cSegs.length) : 0;
  return 0.55 * baseScore + 0.35 * fullScore + 0.1 * segBonus;
}

/**
 * Resolve a requested path deterministically against known repo paths.
 */
export function resolveCandidatePath(requestedPath, knownPaths = [], repoDir = null) {
  const norm = normalizeRel(requestedPath, repoDir);
  if (!norm) return { resolved: null, method: 'empty', candidates: [] };

  // 1. Exact match in repo map
  if (knownPaths.includes(norm)) {
    return { resolved: norm, method: 'exact', candidates: [norm] };
  }

  // 1b. Direct disk check for files skipped by repo_map extensions
  if (repoDir) {
    const abs = path.resolve(repoDir, norm);
    const rootAbs = path.resolve(repoDir);
    if (abs.startsWith(rootAbs + path.sep)) {
      try {
        if (fsSync.statSync(abs).isFile()) {
          return { resolved: norm, method: 'disk_exact', candidates: [norm] };
        }
      } catch {
        // Continue to fuzzy resolution
      }
    }
  }

  // 2. Case-insensitive exact match
  const lower = norm.toLowerCase();
  const ciMatches = knownPaths.filter((p) => p.toLowerCase() === lower);
  if (ciMatches.length === 1) {
    return { resolved: ciMatches[0], method: 'case_insensitive', candidates: ciMatches };
  }

  // 3. Unique basename match
  const reqBase = path.posix.basename(lower);
  const baseMatches = knownPaths.filter((p) => path.posix.basename(p).toLowerCase() === reqBase);
  if (baseMatches.length === 1) {
    return { resolved: baseMatches[0], method: 'unique_basename', candidates: baseMatches };
  }

  // 4. Fuzzy similarity (Dice coefficient over basename + full path + segments)
  const scored = knownPaths
    .map((p) => ({ path: p, score: pathSimilarity(norm, p) }))
    .sort((a, b) => b.score - a.score);

  const top = scored[0];
  const second = scored[1];
  if (top && top.score >= 0.62 && (!second || top.score - second.score >= 0.12)) {
    return {
      resolved: top.path,
      method: 'fuzzy',
      candidates: scored.slice(0, 5).map((s) => s.path),
    };
  }

  return {
    resolved: null,
    method: 'unresolved',
    candidates: (baseMatches.length > 0 ? baseMatches : scored.slice(0, 5).map((s) => s.path)),
  };
}

/**
 * Extract likely file path tokens from a task prompt or Markdown spec.
 */
export function extractPathHints(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const regex =
    /(?:^|[\s`"'(\[])((?:\.{0,2}\/)?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.(?:mjs|cjs|js|ts|tsx|jsx|kt|kts|java|py|go|rs|xml|json|md|yaml|yml|sql|sh))(?:$|[\s`"'),:\];.!?])/g;
  const hints = [];
  const seen = new Set();
  let match;
  while ((match = regex.exec(text)) !== null) {
    const candidate = match[1].replace(/^\.\//, '');
    if (!seen.has(candidate)) {
      seen.add(candidate);
      hints.push(candidate);
    }
  }
  return hints;
}

/**
 * Deterministically discover relevant files using ollama_repo_map (0 LLM tokens),
 * path resolution, and optional ollama_semantic_search fallback.
 */
export async function discoverRelevantFiles({
  mcpClient,
  repoDir,
  task,
  specText = '',
  explicitFiles = [],
  topK = 6,
}) {
  const repoMapRes = await mcpClient.callToolJson(
    'ollama_repo_map',
    { root_dir: repoDir, summarize: false },
    60000
  );
  const repoMap = typeof repoMapRes?.map === 'string' ? repoMapRes.map : '';
  const knownPaths = parseRepoMapPaths(repoMap);

  const selected = [];
  const selectedSet = new Set();
  const unresolvedHints = [];

  const addResolved = (raw) => {
    const r = resolveCandidatePath(raw, knownPaths, repoDir);
    if (r.resolved && !selectedSet.has(r.resolved)) {
      selectedSet.add(r.resolved);
      selected.push(r.resolved);
    } else if (!r.resolved) {
      unresolvedHints.push({ requested: raw, candidates: r.candidates });
    }
  };

  for (const fp of explicitFiles) addResolved(fp);
  for (const hint of extractPathHints(`${task}\n${specText}`)) addResolved(hint);

  if (selected.length < 3 && knownPaths.length > 0) {
    try {
      const semRes = await mcpClient.callToolJson(
        'ollama_semantic_search',
        { root_dir: repoDir, query: task, top_k: topK },
        120000
      );
      if (Array.isArray(semRes?.results)) {
        for (const item of semRes.results) {
          const rel = normalizeRel(item?.file, repoDir);
          if (rel && !selectedSet.has(rel)) {
            selectedSet.add(rel);
            selected.push(rel);
          }
        }
      }
    } catch {
      // Semantic search is optional (e.g. if embed model is not installed)
    }
  }

  return {
    files: selected.slice(0, Math.max(topK, explicitFiles.length || 6)),
    knownPaths,
    repoMap,
    unresolvedHints,
  };
}
