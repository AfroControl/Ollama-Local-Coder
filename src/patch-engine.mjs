import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Strictly confine relative paths inside repoDir and block traversal/symlink escapes.
 */
export async function assertSafeRepoPath(repoDir, relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw new Error('Invalid empty file path in patch operation.');
  }
  const normRel = relPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (path.isAbsolute(normRel) || normRel.includes('\0')) {
    throw new Error(`Unsafe absolute or invalid path: "${relPath}"`);
  }

  const rootReal = await fs.realpath(path.resolve(repoDir));
  const resolved = path.resolve(rootReal, normRel);
  if (resolved !== rootReal && !resolved.startsWith(rootReal + path.sep)) {
    throw new Error(`Access denied: path "${relPath}" escapes repository root.`);
  }

  // If the file (or its parent) already exists, verify symlinks don't escape rootReal
  try {
    const real = await fs.realpath(resolved);
    if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
      throw new Error(`Access denied: symlink "${relPath}" escapes repository root.`);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
    let probe = path.dirname(resolved);
    while (probe.startsWith(rootReal)) {
      try {
        const realParent = await fs.realpath(probe);
        if (realParent !== rootReal && !realParent.startsWith(rootReal + path.sep)) {
          throw new Error(`Access denied: parent symlink for "${relPath}" escapes repository root.`);
        }
        break;
      } catch (pErr) {
        if (pErr?.code !== 'ENOENT') throw pErr;
        const next = path.dirname(probe);
        if (next === probe) break;
        probe = next;
      }
    }
  }

  return { absPath: resolved, relPath: path.relative(rootReal, resolved).replace(/\\/g, '/') };
}

/**
 * Fallback parser for git-style SEARCH/REPLACE blocks.
 */
export function parseSearchReplaceBlocks(text) {
  if (typeof text !== 'string') return [];
  const blocks = [];
  const regex = /<<<<<<< SEARCH\r?\n([\s\S]*?)\r?\n=======\r?\n([\s\S]*?)\r?\n>>>>>>> REPLACE/g;
  let match;
  while ((match = regex.exec(text)) !== null) {
    blocks.push({ search: match[1], replace: match[2] });
  }
  return blocks;
}

export function buildCompactDiff(relPath, beforeText, afterText, maxLines = 40) {
  const beforeLines = beforeText === null ? [] : beforeText.split(/\r?\n/);
  const afterLines = afterText.split(/\r?\n/);

  let prefix = 0;
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const removed = beforeLines.slice(prefix, beforeLines.length - suffix);
  const added = afterLines.slice(prefix, afterLines.length - suffix);

  const previewLines = [
    `--- ${relPath}`,
    `+++ ${relPath}`,
    `@@ line ${prefix + 1} @@`,
    ...removed.map((l) => `- ${l}`),
    ...added.map((l) => `+ ${l}`),
  ];

  const clipped =
    previewLines.length > maxLines
      ? [...previewLines.slice(0, maxLines), `... (${previewLines.length - maxLines} more lines)`]
      : previewLines;

  return {
    path: relPath,
    linesAdded: added.length,
    linesRemoved: removed.length,
    preview: clipped.join('\n'),
  };
}

function findUniqueOccurrence(haystack, needle) {
  const first = haystack.indexOf(needle);
  if (first === -1) return { count: 0, index: -1 };
  const second = haystack.indexOf(needle, first + Math.max(1, needle.length));
  if (second !== -1) return { count: 2, index: first };
  return { count: 1, index: first };
}

/**
 * Atomically validate and apply edit/create operations.
 * All operations are validated in memory before touching disk.
 */
export async function applyPatchBatch({ repoDir, operations, dryRun = false }) {
  if (!Array.isArray(operations) || operations.length === 0) {
    return {
      ok: false,
      code: 'EMPTY_OPERATIONS',
      error: 'Patch batch must contain at least one operation.',
    };
  }

  const stagedContents = new Map();
  const originalContents = new Map();
  const createdSet = new Set();
  const touchedSet = new Set();
  const orderedPaths = [];

  try {
    for (const op of operations) {
      if (!op || typeof op !== 'object') {
        return { ok: false, code: 'INVALID_OPERATION', error: 'Invalid patch operation entry.' };
      }
      const { absPath, relPath } = await assertSafeRepoPath(repoDir, op.path);
      const opType = op.type === 'create' ? 'create' : 'edit';

      if (opType === 'create') {
        if (typeof op.content !== 'string') {
          return {
            ok: false,
            code: 'INVALID_CONTENT',
            failedPath: relPath,
            error: `Create operation for "${relPath}" is missing string "content".`,
          };
        }
        let exists = false;
        try {
          await fs.access(absPath);
          exists = true;
        } catch {
          exists = false;
        }
        if (exists && op.overwrite !== true && !stagedContents.has(absPath)) {
          return {
            ok: false,
            code: 'FILE_EXISTS',
            failedPath: relPath,
            error: `File "${relPath}" already exists (use type: "edit" instead of "create").`,
          };
        }
        if (!originalContents.has(absPath)) {
          originalContents.set(absPath, exists ? await fs.readFile(absPath, 'utf8') : null);
          orderedPaths.push({ absPath, relPath });
        }
        stagedContents.set(absPath, op.content);
        if (!exists) createdSet.add(relPath);
        touchedSet.add(relPath);
        continue;
      }

      // type === 'edit'
      if (typeof op.search !== 'string' || op.search.length === 0) {
        return {
          ok: false,
          code: 'EMPTY_SEARCH',
          failedPath: relPath,
          error: `Edit operation for "${relPath}" requires a non-empty "search" block.`,
        };
      }
      if (typeof op.replace !== 'string') {
        return {
          ok: false,
          code: 'INVALID_REPLACE',
          failedPath: relPath,
          error: `Edit operation for "${relPath}" requires a string "replace" block.`,
        };
      }

      if (!stagedContents.has(absPath)) {
        let current;
        try {
          current = await fs.readFile(absPath, 'utf8');
        } catch (err) {
          if (err?.code === 'ENOENT') {
            return {
              ok: false,
              code: 'FILE_NOT_FOUND',
              failedPath: relPath,
              error: `Cannot edit missing file "${relPath}".`,
            };
          }
          throw err;
        }
        originalContents.set(absPath, current);
        stagedContents.set(absPath, current);
        orderedPaths.push({ absPath, relPath });
      }

      const currentText = stagedContents.get(absPath);
      let match = findUniqueOccurrence(currentText, op.search);
      let effectiveHaystack = currentText;
      let effectiveSearch = op.search;
      let effectiveReplace = op.replace;

      if (match.count === 0) {
        // Retry with LF normalization when CRLF differences prevent an exact match
        const normHaystack = currentText.replace(/\r\n/g, '\n');
        const normSearch = op.search.replace(/\r\n/g, '\n');
        const normMatch = findUniqueOccurrence(normHaystack, normSearch);
        if (normMatch.count > 0) {
          match = normMatch;
          effectiveHaystack = normHaystack;
          effectiveSearch = normSearch;
          effectiveReplace = op.replace.replace(/\r\n/g, '\n');
        }
      }

      if (match.count === 0) {
        return {
          ok: false,
          code: 'SEARCH_NOT_FOUND',
          failedPath: relPath,
          error: `SEARCH block not found in "${relPath}". Ensure exact lines and indentation match the current file.`,
        };
      }
      if (match.count > 1) {
        return {
          ok: false,
          code: 'SEARCH_AMBIGUOUS',
          failedPath: relPath,
          error: `SEARCH block matched multiple locations in "${relPath}". Include more surrounding lines so the match is unique.`,
        };
      }

      const nextText =
        effectiveHaystack.slice(0, match.index) +
        effectiveReplace +
        effectiveHaystack.slice(match.index + effectiveSearch.length);
      stagedContents.set(absPath, nextText);
      touchedSet.add(relPath);
    }
  } catch (err) {
    return {
      ok: false,
      code: 'PATH_ERROR',
      error: err?.message || String(err),
    };
  }

  const diffs = orderedPaths.map(({ absPath, relPath }) =>
    buildCompactDiff(relPath, originalContents.get(absPath), stagedContents.get(absPath))
  );

  if (!dryRun) {
    for (const { absPath } of orderedPaths) {
      await fs.mkdir(path.dirname(absPath), { recursive: true });
      await fs.writeFile(absPath, stagedContents.get(absPath), 'utf8');
    }
  }

  return {
    ok: true,
    dryRun: Boolean(dryRun),
    applied: !dryRun,
    touchedFiles: Array.from(touchedSet),
    createdFiles: Array.from(createdSet),
    diffs,
  };
}
