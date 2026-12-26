import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  checkpoint,
  inspectRepo,
  prepareWorkBranch,
  rollbackStep,
} from '../src/git-guard.mjs';
import { OllamaMcpClient } from '../src/mcp-client.mjs';
import { runOrchestratedTask } from '../src/orchestrator.mjs';
import { applyPatchBatch, parseSearchReplaceBlocks } from '../src/patch-engine.mjs';
import {
  extractPathHints,
  parseRepoMapPaths,
  resolveCandidatePath,
} from '../src/path-resolver.mjs';
import { inferTestOutputPath } from '../src/workflows.mjs';

const execFileAsync = promisify(execFile);

async function initTempGitRepo(baseDir, name, files) {
  const repoDir = path.join(baseDir, name);
  await fs.mkdir(repoDir, { recursive: true });
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'Test Runner'], { cwd: repoDir });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repoDir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
  await execFileAsync('git', ['add', '.'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });
  return repoDir;
}

test('ollama-local-coder suite', { timeout: 360000 }, async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ollama-coder-test-'));
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  await t.test('1. path-resolver resolves exact, case-insensitive, basename, and fuzzy paths', () => {
    const mapText = [
      'src/core/HttpClient.mjs (120L): class HttpClient',
      'src/utils/dateFormat.mjs (40L): export function formatDate',
      'src/features/auth/TokenStore.mjs (80L): export class TokenStore',
      'tests/http.test.mjs (35L):',
    ].join('\n');

    const known = parseRepoMapPaths(mapText);
    assert.equal(known.length, 4);

    assert.equal(resolveCandidatePath('src/core/HttpClient.mjs', known).resolved, 'src/core/HttpClient.mjs');
    assert.equal(resolveCandidatePath('src/core/httpclient.mjs', known).resolved, 'src/core/HttpClient.mjs');
    assert.equal(resolveCandidatePath('TokenStore.mjs', known).resolved, 'src/features/auth/TokenStore.mjs');
    assert.equal(resolveCandidatePath('src/core/HttpClent.mjs', known).resolved, 'src/core/HttpClient.mjs');

    const missing = resolveCandidatePath('src/nope/CompletelyMissing.kt', known);
    assert.equal(missing.resolved, null);
    assert.ok(missing.candidates.length > 0);

    const hints = extractPathHints('Update `src/core/HttpClient.mjs` and check tests/http.test.mjs.');
    assert.ok(hints.includes('src/core/HttpClient.mjs'));
    assert.ok(hints.includes('tests/http.test.mjs'));

    assert.equal(inferTestOutputPath('src/core/HttpClient.mjs'), 'tests/HttpClient.test.mjs');
    assert.equal(inferTestOutputPath('app/src/main/java/Foo.kt'), 'app/src/test/java/FooTest.kt');
    assert.equal(inferTestOutputPath('pkg/parser.py'), 'tests/test_parser.py');
  });

  await t.test('2. patch-engine applies unique edits, supports dry-run, rejects ambiguity, blocks traversal', async () => {
    const repoDir = path.join(tmpDir, 'patch-repo');
    await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(repoDir, 'src/sample.mjs'),
      'export function greet() {\n  return "hi";\n}\nexport function dup() { return 1; }\nexport function dup2() { return 1; }\n',
      'utf8'
    );

    // Dry-run does not touch disk
    const dryRes = await applyPatchBatch({
      repoDir,
      dryRun: true,
      operations: [{ type: 'edit', path: 'src/sample.mjs', search: 'return "hi";', replace: 'return "hello";' }],
    });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.match(await fs.readFile(path.join(repoDir, 'src/sample.mjs'), 'utf8'), /return "hi";/);

    // Ambiguous search rejected
    const ambRes = await applyPatchBatch({
      repoDir,
      operations: [{ type: 'edit', path: 'src/sample.mjs', search: 'return 1;', replace: 'return 2;' }],
    });
    assert.equal(ambRes.ok, false);
    assert.equal(ambRes.code, 'SEARCH_AMBIGUOUS');

    // Missing search rejected atomically (create op does NOT run)
    const missRes = await applyPatchBatch({
      repoDir,
      operations: [
        { type: 'create', path: 'src/new.mjs', content: 'export const x = 1;\n' },
        { type: 'edit', path: 'src/sample.mjs', search: 'DOES_NOT_EXIST', replace: 'nope' },
      ],
    });
    assert.equal(missRes.ok, false);
    assert.equal(missRes.code, 'SEARCH_NOT_FOUND');
    await assert.rejects(() => fs.access(path.join(repoDir, 'src/new.mjs')));

    // Traversal blocked
    const travRes = await applyPatchBatch({
      repoDir,
      operations: [{ type: 'create', path: '../escape.txt', content: 'bad' }],
    });
    assert.equal(travRes.ok, false);
    assert.equal(travRes.code, 'PATH_ERROR');

    // Valid edit + create succeeds
    const okRes = await applyPatchBatch({
      repoDir,
      operations: [
        { type: 'edit', path: 'src/sample.mjs', search: 'return "hi";', replace: 'return "hello";' },
        { type: 'create', path: 'src/new.mjs', content: 'export const x = 1;\n' },
      ],
    });
    assert.equal(okRes.ok, true);
    assert.match(await fs.readFile(path.join(repoDir, 'src/sample.mjs'), 'utf8'), /return "hello";/);
    assert.equal(await fs.readFile(path.join(repoDir, 'src/new.mjs'), 'utf8'), 'export const x = 1;\n');

    const blocks = parseSearchReplaceBlocks('<<<<<<< SEARCH\na\n=======\nb\n>>>>>>> REPLACE');
    assert.deepEqual(blocks, [{ search: 'a', replace: 'b' }]);
  });

  await t.test('3. git-guard blocks dirty tree, branches cleanly off main, checkpoints, and rolls back', async () => {
    const repoDir = await initTempGitRepo(tmpDir, 'git-repo', {
      'src/app.mjs': 'export const value = 1;\n',
    });

    // Dirty tree rejected without --allow-dirty
    await fs.writeFile(path.join(repoDir, 'src/app.mjs'), 'export const value = 999;\n', 'utf8');
    await assert.rejects(
      () => prepareWorkBranch({ repoDir, slug: 'test-dirty', allowDirty: false }),
      /uncommitted changes/i
    );

    // Restore and branch cleanly
    await rollbackStep({ repoDir, touchedFiles: ['src/app.mjs'] });
    const branchInfo = await prepareWorkBranch({ repoDir, slug: 'feature-x' });
    assert.equal(branchInfo.created, true);
    assert.match(branchInfo.branch, /^local-coder\/feature-x-/);
    assert.equal(branchInfo.baseBranch, 'main');

    // Checkpoint commits onto new branch
    await fs.writeFile(path.join(repoDir, 'src/app.mjs'), 'export const value = 2;\n', 'utf8');
    const cp = await checkpoint({ repoDir, message: 'update value', touchedFiles: ['src/app.mjs'] });
    assert.equal(cp.committed, true);

    // Rollback restores last committed state and removes created file
    await fs.writeFile(path.join(repoDir, 'src/app.mjs'), 'export const value = 3;\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'src/temp.mjs'), 'export const temp = true;\n', 'utf8');
    await rollbackStep({ repoDir, touchedFiles: ['src/app.mjs', 'src/temp.mjs'], createdFiles: ['src/temp.mjs'] });
    assert.equal(await fs.readFile(path.join(repoDir, 'src/app.mjs'), 'utf8'), 'export const value = 2;\n');
    await assert.rejects(() => fs.access(path.join(repoDir, 'src/temp.mjs')));

    // main remains untouched at value = 1
    await execFileAsync('git', ['checkout', 'main'], { cwd: repoDir });
    assert.equal(await fs.readFile(path.join(repoDir, 'src/app.mjs'), 'utf8'), 'export const value = 1;\n');
    const state = await inspectRepo(repoDir);
    assert.equal(state.isProtectedBranch, true);
    await assert.rejects(
      () => checkpoint({ repoDir, message: 'should block on main' }),
      /protected branch/i
    );
  });

  await t.test('4a. orchestrator escalates from 7B to 14B after 2 failed verifies and succeeds', async () => {
    const repoDir = await initTempGitRepo(tmpDir, 'orch-esc', {
      'src/calc.mjs': 'export function add(a, b) {\n  return a - b;\n}\n',
    });

    const patchModels = [];
    let verifyCalls = 0;
    const mockMcp = {
      async callToolJson(tool, args) {
        if (tool === 'ollama_status') {
          return { roleModels: { code: 'qwen2.5-coder:7b', verify: 'qwen2.5-coder:14b' } };
        }
        if (tool === 'ollama_repo_map') {
          return { map: 'src/calc.mjs (3L): export function add' };
        }
        if (tool === 'ollama_extract') {
          return { found: true, answer: 'add returns a - b', excerpts: [] };
        }
        if (tool === 'ollama_generate') {
          if (args.format?.properties?.steps) {
            return {
              parsed: {
                summary: 'Fix add bug',
                verify_command: 'node --test',
                steps: [{ id: 1, description: 'Fix add', files: ['src/calc.mjs'], action: 'edit' }],
              },
            };
          }
          patchModels.push(args.model);
          return {
            parsed: {
              operations: [
                {
                  type: 'edit',
                  path: 'src/calc.mjs',
                  search: 'return a - b;',
                  replace: patchModels.length < 3 ? 'return a * b;' : 'return a + b;',
                },
              ],
              notes: 'attempt',
            },
          };
        }
        if (tool === 'ollama_run_and_triage') {
          verifyCalls += 1;
          return verifyCalls < 3
            ? { ok: false, triage: { primary_error: 'expected 5' } }
            : { ok: true };
        }
        if (tool === 'ollama_review_changes') {
          return { model: 'qwen2.5-coder:14b', llm_review: { risk_level: 'low', summary: 'Clean fix.' } };
        }
        throw new Error(`Unexpected mock tool: ${tool}`);
      },
    };

    const report = await runOrchestratedTask({
      mcpClient: mockMcp,
      repoDir,
      task: 'Fix add in src/calc.mjs',
      explicitFiles: ['src/calc.mjs'],
      verifyCmd: 'node --test',
      yes: true,
    });

    assert.equal(report.status, 'completed');
    assert.deepEqual(patchModels, ['qwen2.5-coder:7b', 'qwen2.5-coder:7b', 'qwen2.5-coder:14b']);
    assert.equal(report.steps[0].status, 'committed');
    assert.equal(report.steps[0].attempts, 3);
    assert.equal(report.review.llm_review.risk_level, 'low');
    assert.match(await fs.readFile(path.join(repoDir, 'src/calc.mjs'), 'utf8'), /return a \+ b;/);
  });

  await t.test('4b. orchestrator rolls back cleanly when 7B x2 and 14B x1 all fail', async () => {
    const repoDir = await initTempGitRepo(tmpDir, 'orch-rollback', {
      'src/calc.mjs': 'export function add(a, b) {\n  return a - b;\n}\n',
    });

    const mockMcp = {
      async callToolJson(tool, args) {
        if (tool === 'ollama_status') {
          return { roleModels: { code: 'qwen2.5-coder:7b', verify: 'qwen2.5-coder:14b' } };
        }
        if (tool === 'ollama_repo_map') {
          return { map: 'src/calc.mjs (3L): export function add' };
        }
        if (tool === 'ollama_extract') {
          return { found: true, answer: 'add returns a - b', excerpts: [] };
        }
        if (tool === 'ollama_generate') {
          if (args.format?.properties?.steps) {
            return {
              parsed: {
                summary: 'Fix add bug',
                verify_command: 'node --test',
                steps: [{ id: 1, description: 'Fix add', files: ['src/calc.mjs'], action: 'edit' }],
              },
            };
          }
          return {
            parsed: {
              operations: [{ type: 'edit', path: 'src/calc.mjs', search: 'return a - b;', replace: 'return 0;' }],
              notes: 'bad fix',
            },
          };
        }
        if (tool === 'ollama_run_and_triage') {
          return { ok: false, triage: { primary_error: 'still broken' } };
        }
        throw new Error(`Unexpected mock tool: ${tool}`);
      },
    };

    const report = await runOrchestratedTask({
      mcpClient: mockMcp,
      repoDir,
      task: 'Fix add in src/calc.mjs',
      explicitFiles: ['src/calc.mjs'],
      verifyCmd: 'node --test',
      yes: true,
    });

    assert.equal(report.status, 'failed');
    assert.equal(report.steps[0].status, 'rolled_back');
    assert.equal(report.steps[0].attempts, 3);
    assert.equal(
      await fs.readFile(path.join(repoDir, 'src/calc.mjs'), 'utf8'),
      'export function add(a, b) {\n  return a - b;\n}\n'
    );
  });

  await t.test('5. E2E live run over ollama-local-mcp fixes src/math.mjs and passes review', async () => {
    const repoDir = await initTempGitRepo(tmpDir, 'e2e-repo', {
      'src/math.mjs': 'export function add(a, b) {\n  return a - b;\n}\n',
      'tests/math.test.mjs':
        'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { add } from "../src/math.mjs";\ntest("add", () => {\n  assert.equal(add(2, 3), 5);\n});\n',
    });

    const client = new OllamaMcpClient({
      allowedRoots: [repoDir],
      env: {
        OLLAMA_LOG_ENABLED: 'false',
        OLLAMA_STATS_FILE: path.join(tmpDir, 'e2e-stats.json'),
        OLLAMA_LOG_FILE: path.join(tmpDir, 'e2e-activity.jsonl'),
        OLLAMA_INDEX_DIR: path.join(tmpDir, 'e2e-indexes'),
        OLLAMA_PIXEL_AGENTS: 'false',
      },
    });

    try {
      await client.initialize();
      const report = await runOrchestratedTask({
        mcpClient: client,
        repoDir,
        task: 'Fix the add function in src/math.mjs so it returns a + b instead of a - b.',
        explicitFiles: ['src/math.mjs'],
        verifyCmd: 'node --test tests/math.test.mjs',
        yes: true,
        numCtx: 4096,
        maxSteps: 2,
        maxMinutes: 8,
      });

      assert.equal(report.status, 'completed', `Expected completed, got ${report.status}: ${report.blockedReason}`);
      assert.match(report.branch.branch, /^local-coder\//);
      assert.match(await fs.readFile(path.join(repoDir, 'src/math.mjs'), 'utf8'), /return a \+ b;/);
      assert.ok(report.review && !report.review.error, 'Expected final 14B review without errors');
      assert.equal(report.review.model, 'qwen2.5-coder:14b');

      // Ensure main branch is completely untouched
      const mainContent = (await execFileAsync('git', ['show', 'main:src/math.mjs'], { cwd: repoDir })).stdout;
      assert.match(mainContent, /return a - b;/);
    } finally {
      await client.close();
    }
  });
});
