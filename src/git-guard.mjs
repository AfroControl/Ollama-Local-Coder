import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const PROTECTED_BRANCHES = new Set(['main', 'master']);

async function runGit(repoDir, args) {
  const { stdout, stderr } = await execFileAsync('git', args, {
    cwd: repoDir,
    maxBuffer: 4 * 1024 * 1024,
  });
  return { stdout: stdout ?? '', stderr: stderr ?? '' };
}

export function sanitizeSlug(text, maxLen = 32) {
  const normalized = String(text || 'task')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const trimmed = normalized.slice(0, maxLen).replace(/-+$/g, '');
  return trimmed || 'task';
}

function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export async function inspectRepo(repoDir) {
  try {
    await runGit(repoDir, ['rev-parse', '--is-inside-work-tree']);
  } catch {
    return {
      isGitRepo: false,
      branch: null,
      headSha: null,
      isDirty: false,
      isProtectedBranch: false,
      statusLines: [],
    };
  }

  let branch = null;
  try {
    const res = await runGit(repoDir, ['symbolic-ref', '--short', 'HEAD']);
    branch = res.stdout.trim() || null;
  } catch {
    branch = 'DETACHED';
  }

  let headSha = null;
  try {
    const res = await runGit(repoDir, ['rev-parse', 'HEAD']);
    headSha = res.stdout.trim() || null;
  } catch {
    headSha = null;
  }

  const statusRes = await runGit(repoDir, ['status', '--porcelain']);
  const statusLines = statusRes.stdout
    .split('\n')
    .map((l) => l.trimEnd())
    .filter(Boolean);

  return {
    isGitRepo: true,
    branch,
    headSha,
    isDirty: statusLines.length > 0,
    isProtectedBranch: branch ? PROTECTED_BRANCHES.has(branch) : false,
    statusLines,
  };
}

export async function prepareWorkBranch({
  repoDir,
  slug,
  allowDirty = false,
  dryRun = false,
}) {
  const state = await inspectRepo(repoDir);
  if (!state.isGitRepo) {
    throw new Error(`Target directory is not a git repository: ${repoDir}`);
  }
  if (!allowDirty && state.isDirty) {
    throw new Error(
      `Git working tree has uncommitted changes (${state.statusLines.length} entries). Commit/stash them first or pass --allow-dirty.`
    );
  }
  if (dryRun) {
    return {
      branch: state.branch,
      baseBranch: state.branch,
      baseSha: state.headSha,
      created: false,
      dryRun: true,
      allowDirty,
    };
  }

  const newBranch = `local-coder/${sanitizeSlug(slug)}-${formatTimestamp()}`;
  await runGit(repoDir, ['checkout', '-b', newBranch]);
  return {
    branch: newBranch,
    baseBranch: state.branch,
    baseSha: state.headSha,
    created: true,
    dryRun: false,
    allowDirty,
  };
}

export async function checkpoint({ repoDir, message, touchedFiles = [] }) {
  const state = await inspectRepo(repoDir);
  if (!state.isGitRepo) {
    throw new Error(`Not a git repository: ${repoDir}`);
  }
  if (state.isProtectedBranch) {
    throw new Error(
      `Safety stop: refusing to create a checkpoint commit on protected branch "${state.branch}".`
    );
  }

  if (Array.isArray(touchedFiles) && touchedFiles.length > 0) {
    await runGit(repoDir, ['add', '--', ...touchedFiles]);
  } else {
    await runGit(repoDir, ['add', '-A']);
  }

  let hasStagedChanges = false;
  try {
    await runGit(repoDir, ['diff', '--cached', '--quiet']);
  } catch {
    hasStagedChanges = true;
  }

  if (!hasStagedChanges) {
    return { committed: false, sha: state.headSha };
  }

  const commitMsg = String(message || 'local-coder: checkpoint').slice(0, 120);
  await runGit(repoDir, ['commit', '-m', commitMsg]);
  const shaRes = await runGit(repoDir, ['rev-parse', 'HEAD']);
  return { committed: true, sha: shaRes.stdout.trim() };
}

export async function rollbackStep({
  repoDir,
  touchedFiles = [],
  createdFiles = [],
  allowDirty = false,
}) {
  const createdSet = new Set(createdFiles.map((f) => f.replace(/\\/g, '/')));
  const trackedToRestore = touchedFiles
    .map((f) => f.replace(/\\/g, '/'))
    .filter((f) => !createdSet.has(f));

  if (trackedToRestore.length > 0) {
    for (const rel of trackedToRestore) {
      try {
        await runGit(repoDir, ['checkout', '--', rel]);
      } catch {
        // Ignore if file was not tracked before this step
      }
    }
  }

  for (const rel of createdSet) {
    const abs = path.resolve(repoDir, rel);
    if (abs.startsWith(path.resolve(repoDir) + path.sep)) {
      await fs.rm(abs, { force: true });
    }
  }

  if (!allowDirty && trackedToRestore.length === 0 && createdSet.size === 0) {
    await runGit(repoDir, ['checkout', '--', '.']);
    await runGit(repoDir, ['clean', '-fd']);
  }
}

export async function getDiffStat(repoDir, baseSha = null) {
  try {
    const args = baseSha ? ['diff', '--stat', baseSha] : ['diff', '--stat'];
    const { stdout } = await runGit(repoDir, args);
    return stdout.trim();
  } catch {
    return '';
  }
}
