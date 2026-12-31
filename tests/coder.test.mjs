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
import {
  buildFrameworkHints,
  extractFileLineRefs,
  extractReferencedPascalSymbols,
  extractUnresolvedSymbols,
  filterAndValidateStepOps,
  formatNumberedFileSnippet,
  formatVerifyFailureFeedback,
  getRecentlyCommittedTargetInfo,
  loadFailingLocationSnippets,
  parseCommandString,
  resolveSymbolImportHints,
  resolveVerifyCommandForStep,
  resolveVerifyCwd,
  runOrchestratedTask,
} from '../src/orchestrator.mjs';
import { buildCloudUnblockPrompt } from '../src/unblock-prompt.mjs';
import { applyPatchBatch, parseSearchReplaceBlocks } from '../src/patch-engine.mjs';
import {
  extractPathHints,
  parseRepoMapPaths,
  resolveCandidatePath,
} from '../src/path-resolver.mjs';
import { inferTestOutputPath, runPlanDirectoryWorkflow } from '../src/workflows.mjs';
import {
  detectCompletedPhases,
  loadPlanDirectory,
  parsePhaseMarkdown,
  scaffoldPlanDirectory,
} from '../src/plan-loader.mjs';
import {
  detectWebProvider,
  runWebResearch,
  searchWeb,
  stripHtmlAndNoise,
} from '../src/web-research.mjs';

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
        maxSteps: 1,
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

  await t.test('6. plan-loader natural ordering and plan-dir single-branch sequential execution', async () => {
    const basePlansDir = path.join(tmpDir, 'planes ollama local');
    const scaffolded = await scaffoldPlanDirectory({
      baseDir: basePlansDir,
      planName: 'Feature Alpha',
      phasesCount: 2,
    });
    assert.equal(scaffolded.createdFiles.length, 2);

    const parsedSample = parsePhaseMarkdown(
      [
        '---',
        'task: Add double helper',
        'files:',
        '  - src/math.mjs',
        'verify: node --test',
        'web: true',
        'web_query: "node test assert"',
        'max_steps: 2',
        '---',
        '',
        '# Fase 1 — Double helper',
      ].join('\n'),
      '01-double.md'
    );
    assert.equal(parsedSample.task, 'Add double helper');
    assert.deepEqual(parsedSample.files, ['src/math.mjs']);
    assert.equal(parsedSample.verify, 'node --test');
    assert.equal(parsedSample.web, true);
    assert.equal(parsedSample.webQuery, 'node test assert');
    assert.equal(parsedSample.maxSteps, 2);

    // Prepare custom plan folder with 01, 02, 10 + ignored README.md
    const sortDir = path.join(basePlansDir, 'Sort Check');
    await fs.mkdir(sortDir, { recursive: true });
    await fs.writeFile(path.join(sortDir, 'README.md'), '# ignore me\n', 'utf8');
    await fs.writeFile(path.join(sortDir, '10-final.md'), '# Final\n', 'utf8');
    await fs.writeFile(path.join(sortDir, '02-second.md'), '# Second\n', 'utf8');
    await fs.writeFile(path.join(sortDir, '01-first.md'), '# First\n', 'utf8');
    const loadedSort = await loadPlanDirectory(sortDir);
    assert.deepEqual(
      loadedSort.phases.map((p) => p.fileName),
      ['01-first.md', '02-second.md', '10-final.md']
    );

    // End-to-end mocked plan-dir over real git repo (shared branch + single final 14B review)
    const repoDir = await initTempGitRepo(tmpDir, 'plan-dir-repo', {
      'src/app.mjs': 'export const a = 1;\nexport const b = 1;\n',
    });
    const execPlanDir = path.join(basePlansDir, 'Two Phase Plan');
    await fs.mkdir(execPlanDir, { recursive: true });
    await fs.writeFile(
      path.join(execPlanDir, '01-a.md'),
      '---\ntask: Set a to 2\nfiles: [src/app.mjs]\nverify: node --test\n---\n# Phase 1\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(execPlanDir, '02-b.md'),
      '---\ntask: Set b to 3\nfiles: [src/app.mjs]\nverify: node --test\n---\n# Phase 2\n',
      'utf8'
    );

    let reviewCalls = 0;
    const mockMcp = {
      async callToolJson(tool, args) {
        if (tool === 'ollama_status') {
          return { roleModels: { code: 'qwen2.5-coder:7b', verify: 'qwen2.5-coder:14b' } };
        }
        if (tool === 'ollama_repo_map') {
          return { map: 'src/app.mjs (2L): export const a, export const b' };
        }
        if (tool === 'ollama_extract') {
          return { found: true, answer: 'exports a and b', excerpts: [] };
        }
        if (tool === 'ollama_generate') {
          if (args.format?.properties?.steps) {
            const isPhase1 = args.prompt.includes('Set a to 2');
            return {
              parsed: {
                summary: isPhase1 ? 'Update a' : 'Update b',
                verify_command: 'node --test',
                steps: [{ id: 1, description: isPhase1 ? 'Set a=2' : 'Set b=3', files: ['src/app.mjs'], action: 'edit' }],
              },
            };
          }
          const isPhase1 = args.prompt.includes('Set a=2');
          return {
            parsed: {
              operations: [
                {
                  type: 'edit',
                  path: 'src/app.mjs',
                  search: isPhase1 ? 'export const a = 1;' : 'export const b = 1;',
                  replace: isPhase1 ? 'export const a = 2;' : 'export const b = 3;',
                },
              ],
              notes: 'ok',
            },
          };
        }
        if (tool === 'ollama_run_and_triage') {
          return { ok: true };
        }
        if (tool === 'ollama_review_changes') {
          reviewCalls += 1;
          return { model: 'qwen2.5-coder:14b', llm_review: { risk_level: 'low', summary: 'All phases clean.' } };
        }
        throw new Error(`Unexpected mock tool: ${tool}`);
      },
    };

    const report = await runPlanDirectoryWorkflow({
      mcpClient: mockMcp,
      repoDir,
      planDir: execPlanDir,
      yes: true,
    });
    assert.equal(report.status, 'completed');
    assert.equal(report.total, 2);
    assert.equal(report.completed, 2);
    assert.equal(reviewCalls, 1, 'Expected exactly one final 14B review for the whole plan');
    assert.match(report.branch.branch, /^local-coder\/two-phase-plan-/);
    assert.equal(
      await fs.readFile(path.join(repoDir, 'src/app.mjs'), 'utf8'),
      'export const a = 2;\nexport const b = 3;\n'
    );
    const mainApp = (await execFileAsync('git', ['show', 'main:src/app.mjs'], { cwd: repoDir })).stdout;
    assert.equal(mainApp, 'export const a = 1;\nexport const b = 1;\n');

    // Fail-fast stops Phase 2 when Phase 1 rolls back
    const failRepoDir = await initTempGitRepo(tmpDir, 'plan-dir-fail', {
      'src/app.mjs': 'export const a = 1;\n',
    });
    const failMockMcp = {
      async callToolJson(tool, args) {
        if (tool === 'ollama_status') return { roleModels: { code: 'qwen2.5-coder:7b', verify: 'qwen2.5-coder:14b' } };
        if (tool === 'ollama_repo_map') return { map: 'src/app.mjs (1L): export const a' };
        if (tool === 'ollama_extract') return { found: true, answer: 'a=1', excerpts: [] };
        if (tool === 'ollama_generate') {
          if (args.format?.properties?.steps) {
            return {
              parsed: {
                summary: 'Update a',
                verify_command: 'node --test',
                steps: [{ id: 1, description: 'Break a', files: ['src/app.mjs'], action: 'edit' }],
              },
            };
          }
          return {
            parsed: {
              operations: [{ type: 'edit', path: 'src/app.mjs', search: 'export const a = 1;', replace: 'export const a = 0;' }],
              notes: 'bad',
            },
          };
        }
        if (tool === 'ollama_run_and_triage') return { ok: false, triage: { primary_error: 'fail' } };
        throw new Error(`Unexpected mock tool: ${tool}`);
      },
    };
    const failReport = await runPlanDirectoryWorkflow({
      mcpClient: failMockMcp,
      repoDir: failRepoDir,
      planDir: execPlanDir,
      yes: true,
    });
    assert.equal(failReport.status, 'failed');
    assert.equal(failReport.results[0].status, 'failed');
    assert.equal(failReport.results[1].status, 'skipped');

    // Resume from phase 2 (startFromPhase) runs ONLY phase 2
    const resumeRepoDir = await initTempGitRepo(tmpDir, 'plan-dir-resume', {
      'src/app.mjs': 'export const a = 2;\nexport const b = 1;\n',
    });
    const resumeReport = await runPlanDirectoryWorkflow({
      mcpClient: mockMcp,
      repoDir: resumeRepoDir,
      planDir: execPlanDir,
      startFromPhase: 2,
      yes: true,
    });
    assert.equal(resumeReport.status, 'completed');
    assert.equal(resumeReport.total, 1);
    assert.equal(resumeReport.results[0].fileName, '02-b.md');
    assert.equal(
      await fs.readFile(path.join(resumeRepoDir, 'src/app.mjs'), 'utf8'),
      'export const a = 2;\nexport const b = 3;\n'
    );
  });

  await t.test('7. web-research supports Tavily, Brave, missing-key skip, and orchestrator prompt injection', async () => {
    assert.equal(detectWebProvider({}), null);
    assert.deepEqual(detectWebProvider({ TAVILY_API_KEY: 't-key' }), {
      provider: 'tavily',
      apiKey: 't-key',
    });
    assert.deepEqual(detectWebProvider({ BRAVE_API_KEY: 'b-key' }), {
      provider: 'brave',
      apiKey: 'b-key',
    });
    assert.deepEqual(detectWebProvider({ TAVILY_API_KEY: 't-key', BRAVE_API_KEY: 'b-key' }, 'brave'), {
      provider: 'brave',
      apiKey: 'b-key',
    });
    assert.equal(stripHtmlAndNoise('<script>evil()</script><b>Hello</b> &amp; world'), 'Hello & world');

    // Tavily request contract
    let capturedTavily = null;
    const tavilyFetch = async (url, init) => {
      capturedTavily = { url, method: init.method, body: JSON.parse(init.body) };
      return {
        ok: true,
        async json() {
          return {
            results: [
              {
                title: 'Node <b>Test</b>',
                url: 'https://example.com/node-test',
                content: '<script>bad()</script>Use assert.equal(a, b) in node:test.',
              },
            ],
          };
        },
      };
    };
    const tavilyResults = await searchWeb({
      query: 'node test assert',
      provider: 'tavily',
      apiKey: 'tv-secret',
      fetchImpl: tavilyFetch,
    });
    assert.equal(capturedTavily.url, 'https://api.tavily.com/search');
    assert.equal(capturedTavily.method, 'POST');
    assert.equal(capturedTavily.body.api_key, 'tv-secret');
    assert.equal(tavilyResults[0].snippet, 'Use assert.equal(a, b) in node:test.');

    // Brave request contract
    let capturedBrave = null;
    const braveFetch = async (url, init) => {
      capturedBrave = { url, method: init.method, headers: init.headers };
      return {
        ok: true,
        async json() {
          return {
            web: {
              results: [
                {
                  title: 'Brave Docs',
                  url: 'https://example.com/brave-docs',
                  description: 'API usage note.',
                  extra_snippets: ['Supports AbortSignal.timeout.'],
                },
              ],
            },
          };
        },
      };
    };
    const braveResults = await searchWeb({
      query: 'abort signal',
      provider: 'brave',
      apiKey: 'br-secret',
      fetchImpl: braveFetch,
    });
    assert.match(capturedBrave.url, /^https:\/\/api\.search\.brave\.com\/res\/v1\/web\/search\?q=/);
    assert.equal(capturedBrave.headers['X-Subscription-Token'], 'br-secret');
    assert.match(braveResults[0].snippet, /AbortSignal\.timeout/);

    // Missing API key degrades gracefully
    const skipped = await runWebResearch({
      mcpClient: { callToolJson: async () => { throw new Error('Should not call LLM'); } },
      query: 'test',
      model: 'qwen2.5-coder:7b',
      env: {},
    });
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.ok, false);

    // Orchestrator injects untrusted web reference ONLY when web: true
    const repoDir = await initTempGitRepo(tmpDir, 'web-orch-repo', {
      'src/util.mjs': 'export function ok() { return false; }\n',
    });
    let planPromptSeen = '';
    const webMockMcp = {
      async callToolJson(tool, args) {
        if (tool === 'ollama_status') return { roleModels: { code: 'qwen2.5-coder:7b', verify: 'qwen2.5-coder:14b' } };
        if (tool === 'ollama_repo_map') return { map: 'src/util.mjs (1L): export function ok' };
        if (tool === 'ollama_extract') return { found: true, answer: 'ok returns false', excerpts: [] };
        if (tool === 'ollama_generate') {
          if (args.format?.properties?.api_signatures) {
            return {
              parsed: {
                summary: 'Return true for ok()',
                api_signatures: ['ok(): boolean'],
                version_notes: ['v1'],
                minimal_example: 'return true;',
                sources: ['https://example.com/node-test'],
              },
            };
          }
          if (args.format?.properties?.steps) {
            planPromptSeen = args.prompt;
            return {
              parsed: {
                summary: 'Fix ok',
                verify_command: '',
                steps: [{ id: 1, description: 'Return true', files: ['src/util.mjs'], action: 'edit' }],
              },
            };
          }
          return {
            parsed: {
              operations: [{ type: 'edit', path: 'src/util.mjs', search: 'return false;', replace: 'return true;' }],
              notes: 'ok',
            },
          };
        }
        if (tool === 'ollama_review_changes') {
          return { model: 'qwen2.5-coder:14b', llm_review: { risk_level: 'low', summary: 'ok' } };
        }
        throw new Error(`Unexpected mock tool: ${tool}`);
      },
    };

    const webReport = await runOrchestratedTask({
      mcpClient: webMockMcp,
      repoDir,
      task: 'Make ok return true',
      explicitFiles: ['src/util.mjs'],
      yes: true,
      web: true,
      webEnv: { TAVILY_API_KEY: 'tv-secret' },
      fetchImpl: tavilyFetch,
    });
    assert.equal(webReport.status, 'completed');
    assert.equal(webReport.webResearch.ok, true);
    assert.match(planPromptSeen, /UNTRUSTED READ-ONLY WEB REFERENCE/);
    assert.match(planPromptSeen, /https:\/\/example\.com\/node-test/);

    // Ensure web: false never invokes fetchImpl
    let fetchCalled = false;
    await runOrchestratedTask({
      mcpClient: webMockMcp,
      repoDir,
      task: 'Dry run without web',
      explicitFiles: ['src/util.mjs'],
      dryRun: true,
      web: false,
      webEnv: { TAVILY_API_KEY: 'tv-secret' },
      fetchImpl: async () => {
        fetchCalled = true;
        throw new Error('Should not be called');
      },
    });
    assert.equal(fetchCalled, false);
  });
});

test('8. formatNumberedFileSnippet targets middle-of-file keyword matches', () => {
  const lines = [];
  for (let i = 1; i <= 300; i += 1) {
    if (i === 150) {
      lines.push('export function registerTelemetryRoutes(app) {');
    } else if (i === 151) {
      lines.push('  return app.get("/health", () => "ok");');
    } else if (i === 152) {
      lines.push('}');
    } else {
      lines.push(`const fillerLine_${i} = "padding-value-${i}-abcdefghijklmnopqrstuvwxyz";`);
    }
  }
  const content = lines.join('\n');
  const snippet = formatNumberedFileSnippet(
    'src/server.mjs',
    content,
    2500,
    'Update registerTelemetryRoutes to expose metrics endpoint'
  );
  assert.match(snippet, /excerpted/);
  assert.match(snippet, /150: export function registerTelemetryRoutes\(app\) \{/);
  assert.match(snippet, /151:   return app\.get\("\/health"/);
  assert.match(snippet, /1: const fillerLine_1 =/);
});

test('9. applyPatchBatch whitespace fallback handles unique indent shift and blocks ambiguity/short lines', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-patch-fallback-'));
  try {
    const filePath = path.join(dir, 'src/app.mjs');
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const original = [
      'export function configure(app) {',
      '    if (app.enabled) {',
      '        app.route("/alpha", handlerAlpha);',
      '        app.route("/beta", handlerBeta);',
      '    }',
      '    return app;',
      '}',
      '',
    ].join('\n');
    await fs.writeFile(filePath, original, 'utf8');

    // (a) Unique match with 2-space instead of 4-space indentation succeeds & preserves file indent
    const okRes = await applyPatchBatch({
      repoDir: dir,
      dryRun: false,
      operations: [
        {
          type: 'edit',
          path: 'src/app.mjs',
          search: [
            '  if (app.enabled) {',
            '      app.route("/alpha", handlerAlpha);',
            '      app.route("/beta", handlerBeta);',
            '  }',
          ].join('\n'),
          replace: [
            '  if (app.enabled) {',
            '      app.route("/alpha", handlerAlpha);',
            '      app.route("/beta", handlerBeta);',
            '      app.route("/gamma", handlerGamma);',
            '  }',
          ].join('\n'),
        },
      ],
    });
    assert.equal(okRes.ok, true);
    const updated = await fs.readFile(filePath, 'utf8');
    assert.match(updated, /^    if \(app\.enabled\) \{$/m);
    assert.match(updated, /^        app\.route\("\/gamma", handlerGamma\);$/m);

    // (b) Duplicate trimmed match returns SEARCH_AMBIGUOUS
    const dupFile = path.join(dir, 'src/dup.mjs');
    await fs.writeFile(
      dupFile,
      [
        'function a() {',
        '  const value = 1;',
        '  return value;',
        '}',
        'function b() {',
        '    const value = 1;',
        '    return value;',
        '}',
        '',
      ].join('\n'),
      'utf8'
    );
    const ambRes = await applyPatchBatch({
      repoDir: dir,
      dryRun: true,
      operations: [
        {
          type: 'edit',
          path: 'src/dup.mjs',
          search: 'const value = 1;\nreturn value;',
          replace: 'return 2;',
        },
      ],
    });
    assert.equal(ambRes.ok, false);
    assert.equal(ambRes.code, 'SEARCH_AMBIGUOUS');
    assert.match(ambRes.error, /\(lines 2, 6\)/);

    // (b2) Empty search returns actionable append guidance
    const emptyRes = await applyPatchBatch({
      repoDir: dir,
      dryRun: true,
      operations: [
        {
          type: 'edit',
          path: 'src/dup.mjs',
          search: '',
          replace: 'export const extra = 1;',
        },
      ],
    });
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.code, 'EMPTY_SEARCH');
    assert.match(emptyRes.error, /anchor lines/i);

    // (c) Single-line short token must NOT fuzzy-match
    const shortFile = path.join(dir, 'src/short.mjs');
    await fs.writeFile(shortFile, 'function x() {\n  return 1;\n}\n', 'utf8');
    const shortRes = await applyPatchBatch({
      repoDir: dir,
      dryRun: true,
      operations: [
        {
          type: 'edit',
          path: 'src/short.mjs',
          search: '  }',
          replace: '  return 2;\n  }',
        },
      ],
    });
    assert.equal(shortRes.ok, false);
    assert.equal(shortRes.code, 'SEARCH_NOT_FOUND');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('10. parseCommandString and resolveVerifyCwd support monorepo cd <subdir> && <cmd> safely', async () => {
  assert.deepEqual(
    parseCommandString('cd backend && ./gradlew :core:test --tests "com.example.FooTest"'),
    {
      command: './gradlew',
      args: [':core:test', '--tests', 'com.example.FooTest'],
      cwdSubdir: 'backend',
    }
  );
  assert.deepEqual(parseCommandString('./gradlew test'), {
    command: './gradlew',
    args: ['test'],
  });
  assert.deepEqual(parseCommandString('cd submod; ./gradlew check'), {
    command: './gradlew',
    args: ['check'],
    cwdSubdir: 'submod',
  });

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-verify-cwd-'));
  try {
    const subDir = path.join(dir, 'backend');
    await fs.mkdir(subDir, { recursive: true });
    const resolved = await resolveVerifyCwd(dir, {
      command: './gradlew',
      args: [],
      cwdSubdir: 'backend',
    });
    assert.equal(resolved, subDir);
    await assert.rejects(
      () => resolveVerifyCwd(dir, { command: './gradlew', args: [], cwdSubdir: '../outside' }),
      /escapes repository|path/i
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('11. orchestrator filters no-op plan steps and blocks out-of-scope patch operations', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-scope-noop-'));
  try {
    const repoDir = path.join(dir, 'repo');
    await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, 'src/a.mjs'), 'export const a = 1;\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'src/b.mjs'), 'export const b = 2;\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'src/other.mjs'), 'export const other = 3;\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    let patchCalls = 0;
    const events = [];
    const mockMcp = {
      async callToolJson(tool, args) {
        if (tool === 'ollama_status') {
          return { roleModels: { code: 'qwen2.5-coder:7b', verify: 'qwen2.5-coder:14b' } };
        }
        if (tool === 'ollama_repo_map') {
          return { map: 'src/a.mjs (1L)\nsrc/b.mjs (1L)\nsrc/other.mjs (1L)' };
        }
        if (tool === 'ollama_extract') {
          return { found: true, answer: 'a is 1', excerpts: [] };
        }
        if (tool === 'ollama_generate') {
          if (args.format?.properties?.steps) {
            return {
              parsed: {
                summary: 'Update a',
                verify_command: '',
                steps: [
                  { id: 1, description: 'Update a to 10', files: ['src/a.mjs'], action: 'edit' },
                  { id: 2, description: 'Ensure src/b.mjs remains unchanged', files: ['src/b.mjs'], action: 'edit' },
                ],
              },
            };
          }
          patchCalls += 1;
          if (patchCalls === 1) {
            return {
              parsed: {
                operations: [{ type: 'edit', path: 'src/other.mjs', search: 'export const other = 3;', replace: 'export const other = 99;' }],
                notes: 'wrong file',
              },
            };
          }
          return {
            parsed: {
              operations: [{ type: 'edit', path: 'src/a.mjs', search: 'export const a = 1;', replace: 'export const a = 10;' }],
              notes: 'right file',
            },
          };
        }
        if (tool === 'ollama_review_changes') {
          return { model: 'qwen2.5-coder:14b', llm_review: { risk_level: 'low', summary: 'ok' } };
        }
        throw new Error(`Unexpected mock tool: ${tool}`);
      },
    };

    const report = await runOrchestratedTask({
      mcpClient: mockMcp,
      repoDir,
      task: 'Update a to 10',
      explicitFiles: ['src/a.mjs'],
      yes: true,
      onEvent: (ev) => events.push(ev),
    });

    assert.equal(report.status, 'completed');
    assert.equal(report.plan.steps.length, 1);
    assert.ok(events.some((e) => e.stage === 'step_attempt_failed' && e.phase === 'scope'));
    assert.equal(await fs.readFile(path.join(repoDir, 'src/a.mjs'), 'utf8'), 'export const a = 10;\n');
    assert.equal(await fs.readFile(path.join(repoDir, 'src/other.mjs'), 'utf8'), 'export const other = 3;\n');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('12. resolveVerifyCommandForStep defers missing future-step test filters until created', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-defer-verify-'));
  try {
    const gradleVerify = parseCommandString('./gradlew :app:testDebugUnitTest --tests "com.example.FooTest"');
    const remaining = [{ id: 3, files: ['app/src/test/java/com/example/FooTest.kt'] }];

    const deferredGradle = await resolveVerifyCommandForStep({
      repoDir: dir,
      parsedVerify: gradleVerify,
      effectiveVerifyStr: './gradlew :app:testDebugUnitTest --tests "com.example.FooTest"',
      remainingSteps: remaining,
    });
    assert.equal(deferredGradle.deferred, true);
    assert.equal(deferredGradle.parsedVerify.command, './gradlew');
    assert.deepEqual(deferredGradle.parsedVerify.args, [':app:compileDebugKotlin']);

    // Once the test file exists on disk, run the full original --tests command
    const testFile = path.join(dir, 'app/src/test/java/com/example/FooTest.kt');
    await fs.mkdir(path.dirname(testFile), { recursive: true });
    await fs.writeFile(testFile, 'class FooTest\n', 'utf8');
    const readyGradle = await resolveVerifyCommandForStep({
      repoDir: dir,
      parsedVerify: gradleVerify,
      effectiveVerifyStr: './gradlew :app:testDebugUnitTest --tests "com.example.FooTest"',
      remainingSteps: remaining,
    });
    assert.equal(readyGradle.deferred, false);
    assert.deepEqual(readyGradle.parsedVerify.args, gradleVerify.args);

    // Non-Gradle missing test file skips verification on intermediate steps
    const nodeVerify = parseCommandString('node --test tests/new.test.mjs');
    const deferredNode = await resolveVerifyCommandForStep({
      repoDir: dir,
      parsedVerify: nodeVerify,
      effectiveVerifyStr: 'node --test tests/new.test.mjs',
      remainingSteps: [{ id: 2, files: ['tests/new.test.mjs'] }],
    });
    assert.equal(deferredNode.deferred, true);
    assert.equal(deferredNode.parsedVerify, null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('13. orchestrator shows new explicitFiles in planPrompt, remaps hallucinated paths, and drops extra steps', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-explicit-remap-'));
  try {
    const repoDir = path.join(dir, 'repo');
    await fs.mkdir(repoDir, { recursive: true });
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, 'build.gradle.kts'), '// gradle\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    let planPromptSeen = '';
    const mockMcp = {
      async callToolJson(tool, args) {
        if (tool === 'ollama_status') {
          return { roleModels: { code: 'qwen2.5-coder:7b', verify: 'qwen2.5-coder:14b' } };
        }
        if (tool === 'ollama_repo_map') return { map: 'build.gradle.kts (1L)' };
        if (tool === 'ollama_extract') return { found: true, answer: 'gradle', excerpts: [] };
        if (tool === 'ollama_generate') {
          if (args.format?.properties?.steps) {
            planPromptSeen = args.prompt;
            return {
              parsed: {
                summary: 'Create NewService',
                verify_command: '',
                steps: [
                  { id: 1, description: 'Create NewService.kt', files: ['src/com/example/NewService.kt'], action: 'create' },
                  { id: 2, description: 'Tweak build script', files: ['build.gradle.kts'], action: 'edit' },
                ],
              },
            };
          }
          return {
            parsed: {
              operations: [
                { type: 'create', path: 'src/pkg/alpha/NewService.kt', content: 'package pkg.alpha\nclass NewService\n' },
              ],
              notes: 'created',
            },
          };
        }
        if (tool === 'ollama_review_changes') {
          return { model: 'qwen2.5-coder:14b', llm_review: { risk_level: 'low', summary: 'ok' } };
        }
        throw new Error(`Unexpected mock tool: ${tool}`);
      },
    };

    const report = await runOrchestratedTask({
      mcpClient: mockMcp,
      repoDir,
      task: 'Create NewService',
      explicitFiles: ['src/pkg/alpha/NewService.kt'],
      yes: true,
    });

    assert.match(planPromptSeen, /src\/pkg\/alpha\/NewService\.kt/);
    assert.match(planPromptSeen, /NEW file/);
    assert.equal(report.status, 'completed');
    assert.equal(report.plan.steps.length, 1);
    assert.deepEqual(report.plan.steps[0].files, ['src/pkg/alpha/NewService.kt']);
    assert.equal(
      await fs.readFile(path.join(repoDir, 'src/pkg/alpha/NewService.kt'), 'utf8'),
      'package pkg.alpha\nclass NewService\n'
    );
    await assert.rejects(() => fs.access(path.join(repoDir, 'src/com/example/NewService.kt')));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('14. parsePhaseMarkdown unescapes double-quoted YAML verify filters for parseCommandString', () => {
  const md = [
    '---',
    'task: "Add unit tests"',
    'files:',
    '  - "app/src/test/FooTest.kt"',
    'verify: "./gradlew :app:testDebugUnitTest --tests \\"com.example.FooTest\\""',
    'web: false',
    '---',
    'Create FooTest.',
  ].join('\n');
  const phase = parsePhaseMarkdown(md, '06b.md');
  assert.equal(phase.verify, './gradlew :app:testDebugUnitTest --tests "com.example.FooTest"');
  assert.deepEqual(parseCommandString(phase.verify), {
    command: './gradlew',
    args: [':app:testDebugUnitTest', '--tests', 'com.example.FooTest'],
  });

  const singleQuoted = parsePhaseMarkdown(
    '---\ntask: "It\'s ok"\nverify: \'echo \'\'hi\'\'\'\n---\n',
    '07.md'
  );
  assert.equal(singleQuoted.verify, "echo 'hi'");
});

test('15. detectCompletedPhases detects git-committed unique files and session records without false positives', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-completed-phases-'));
  try {
    const repoDir = path.join(dir, 'repo');
    await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, 'README.md'), '# Repo\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    await execFileAsync('git', ['checkout', '-b', 'local-coder/feature'], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, 'src/one.mjs'), 'export const one = 1;\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'add one'], { cwd: repoDir });

    const phases = [
      { id: '01-one', fileName: '01-one.md', files: ['src/one.mjs'] },
      { id: '02-two', fileName: '02-two.md', files: ['src/two.mjs'] },
      { id: '03-reedit', fileName: '03-reedit.md', files: ['src/one.mjs'] },
    ];

    const detected = await detectCompletedPhases({ repoDir, phases });
    assert.deepEqual(detected['01-one'], { completed: true, completedBy: 'git' });
    assert.deepEqual(detected['02-two'], { completed: false, completedBy: null });
    assert.deepEqual(detected['03-reedit'], { completed: false, completedBy: null });

    const withSession = await detectCompletedPhases({
      repoDir,
      phases,
      sessionCompletedIds: new Set(['03-reedit']),
    });
    assert.deepEqual(withSession['03-reedit'], { completed: true, completedBy: 'session' });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('formatVerifyFailureFeedback prioritizes KSP/Dagger diagnostics ahead of Gradle wrapper', () => {
  const formatted = formatVerifyFailureFeedback(
    {
      ok: false,
      compiler_errors: [
        'e: [ksp] [Dagger/MissingBinding] com.cronista.espectro.core.data.telemetry.AgentLogicFaultCollector cannot be provided without an @Provides-annotated method.',
        '    com.cronista.espectro.core.data.telemetry.AgentLogicFaultCollector is injected at',
        'e: file:///repo/AppModule.kt:212:12 Unresolved reference: BuildConfig',
      ],
      triage: {
        has_error: true,
        severity: 'error',
        primary_error: 'KSP failed with exit code: PROCESSING_ERROR',
        locations: [],
        summary: 'Task :app:kspDebugKotlin failed',
        suggested_next_step: 'Fix build',
      },
    },
    './gradlew :app:compileDebugKotlin'
  );
  assert.match(formatted.primaryError, /\[Dagger\/MissingBinding\]/);
  assert.doesNotMatch(formatted.primaryError, /^KSP failed with exit code/);
  assert.ok(
    formatted.feedback.indexOf('Exact compiler/processor diagnostics:') <
      formatted.feedback.indexOf('"primary_error"')
  );

  // Fallback extraction from tail when compiler_errors is absent
  const fromTail = formatVerifyFailureFeedback(
    {
      ok: false,
      tail: [
        '> Task :app:kspDebugKotlin FAILED',
        'e: [ksp] Missing qualifier @ApplicationScope',
        'A failure occurred while executing com.google.devtools.ksp.gradle.KspAAWorkerAction',
      ].join('\n'),
      triage: {
        primary_error: 'A failure occurred while executing com.google.devtools.ksp.gradle.KspAAWorkerAction',
      },
    },
    './gradlew :app:compileDebugKotlin'
  );
  assert.match(fromTail.primaryError, /Missing qualifier @ApplicationScope/);
  assert.match(fromTail.feedback, /Exact compiler\/processor diagnostics:/);
});

test('filterAndValidateStepOps drops redundant prior-step edits and rejects truly out-of-scope ops', () => {
  const prior = new Set(['app/src/AuditorPrompts.kt']);
  const assigned = ['app/src/SynapticVaultAuditorPlugin.kt'];

  const filtered = filterAndValidateStepOps(
    [
      { type: 'edit', path: 'app/src/AuditorPrompts.kt', search: 'a', replace: 'b' },
      { type: 'edit', path: 'app/src/SynapticVaultAuditorPlugin.kt', search: 'c', replace: 'd' },
    ],
    assigned,
    prior
  );
  assert.equal(filtered.ok, true);
  assert.deepEqual(filtered.droppedRedundantPaths, ['app/src/AuditorPrompts.kt']);
  assert.equal(filtered.operations.length, 1);
  assert.equal(filtered.operations[0].path, 'app/src/SynapticVaultAuditorPlugin.kt');

  const onlyPrior = filterAndValidateStepOps(
    [{ type: 'edit', path: 'app/src/AuditorPrompts.kt', search: 'a', replace: 'b' }],
    assigned,
    prior
  );
  assert.equal(onlyPrior.ok, false);
  assert.match(onlyPrior.error, /Scope error:/);

  const foreign = filterAndValidateStepOps(
    [
      { type: 'edit', path: 'app/src/SynapticVaultAuditorPlugin.kt', search: 'c', replace: 'd' },
      { type: 'edit', path: 'app/src/UnrelatedFile.kt', search: 'x', replace: 'y' },
    ],
    assigned,
    prior
  );
  assert.equal(foreign.ok, false);
  assert.match(foreign.error, /UnrelatedFile\.kt/);
});

test('buildCloudUnblockPrompt keeps same phase when steps or files remain and advances on last step', () => {
  const activePlan = {
    phases: [
      {
        index: 10,
        id: '08-di-worker',
        fileName: '08-android-di-worker-and-startup.md',
        files: [
          'app/src/AppModule.kt',
          'app/src/TelemetryErrorReportWorker.kt',
          'app/src/CronistaApp.kt',
        ],
      },
      {
        index: 11,
        id: '09a-override',
        fileName: '09a-android-override.md',
        files: ['app/src/VaultViewModel.kt'],
      },
    ],
  };

  const midPhasePrompt = buildCloudUnblockPrompt({
    sessionTitle: 'Sheet 4',
    repoDir: '/repo',
    branch: 'local-coder/test',
    planDir: '/repo/local-plans/test',
    activePlan,
    report: {
      results: [
        {
          id: '08-di-worker',
          fileName: '08-android-di-worker-and-startup.md',
          status: 'failed',
          plan: {
            steps: [
              { id: 1, description: 'Provide DAOs in AppModule', files: ['app/src/AppModule.kt'] },
              { id: 2, description: 'Create TelemetryErrorReportWorker', files: ['app/src/TelemetryErrorReportWorker.kt'] },
              { id: 3, description: 'Hook CronistaApp', files: ['app/src/CronistaApp.kt'] },
            ],
          },
          steps: [
            {
              id: 1,
              description: 'Provide DAOs in AppModule',
              status: 'rolled_back',
              touchedFiles: ['app/src/AppModule.kt'],
              error: 'KSP failed',
            },
          ],
        },
      ],
    },
  });
  assert.match(midPhasePrompt, /Next phase after unblock: From phase 10 \(resume remaining steps of 08-android-di-worker-and-startup\.md\)/);
  assert.match(midPhasePrompt, /Remaining steps in blocked phase:.*TelemetryErrorReportWorker.*CronistaApp/);

  const lastStepPrompt = buildCloudUnblockPrompt({
    sessionTitle: 'Sheet 4',
    repoDir: '/repo',
    branch: 'local-coder/test',
    planDir: '/repo/local-plans/test',
    activePlan,
    report: {
      results: [
        {
          id: '08-di-worker',
          fileName: '08-android-di-worker-and-startup.md',
          status: 'partial',
          plan: {
            steps: [
              { id: 1, description: 'Provide DAOs', files: ['app/src/AppModule.kt'] },
              { id: 2, description: 'Create Worker', files: ['app/src/TelemetryErrorReportWorker.kt'] },
              { id: 3, description: 'Hook CronistaApp', files: ['app/src/CronistaApp.kt'] },
            ],
          },
          steps: [
            { id: 1, status: 'committed', description: 'Provide DAOs', touchedFiles: ['app/src/AppModule.kt'] },
            { id: 2, status: 'committed', description: 'Create Worker', touchedFiles: ['app/src/TelemetryErrorReportWorker.kt'] },
            { id: 3, status: 'rolled_back', description: 'Hook CronistaApp', touchedFiles: ['app/src/CronistaApp.kt'], error: 'err' },
          ],
        },
      ],
    },
  });
  assert.match(lastStepPrompt, /Next phase after unblock: From phase 11$/m);
  assert.doesNotMatch(lastStepPrompt, /Remaining steps in blocked phase:/);
});

test('formatNumberedFileSnippet preserves structural anchors and buildFrameworkHints detects Hilt/KSP', () => {
  const filler = Array.from({ length: 120 }, (_, i) => `    fun fillerMethod${i}() = ${i}`).join('\n');
  const kotlinFile = [
    'package com.cronista.espectro.core.di',
    'import dagger.Module',
    'import dagger.Provides',
    ...Array.from({ length: 45 }, (_, i) => `// padding header line ${i}`),
    '@Module',
    '@InstallIn(SingletonComponent::class)',
    'abstract class AppModule {',
    filler,
    '    companion object {',
    '        @Provides',
    '        fun provideSpecialDao(db: AppDatabase) = db.specialDao()',
    '    }',
    filler,
    '    fun targetKeywordAnchor() = "telemetryCollectorTarget"',
    '}',
  ].join('\n');

  const excerpt = formatNumberedFileSnippet(
    'app/src/AppModule.kt',
    kotlinFile,
    3600,
    'telemetryCollectorTarget'
  );
  assert.match(excerpt, /abstract class AppModule/);
  assert.match(excerpt, /companion object \{/);
  assert.match(excerpt, /telemetryCollectorTarget/);

  const ktHints = buildFrameworkHints(
    ['app/src/AppModule.kt'],
    '@Module\nabstract class AppModule {\n  @Provides fun x() = BuildConfig.VERSION_NAME\n}'
  );
  assert.match(ktHints, /Kotlin\/Hilt\/KSP guardrails/);
  assert.match(ktHints, /companion object/);
  assert.match(ktHints, /@Inject constructor/);

  assert.equal(buildFrameworkHints(['src/index.mjs'], '@Module abstract class Foo'), '');
  assert.equal(buildFrameworkHints(['app/src/Plain.kt'], 'data class Plain(val x: Int)'), '');
});

test('extractUnresolvedSymbols, extractReferencedPascalSymbols, and resolveSymbolImportHints resolve exact JVM imports', async () => {
  const unresolved = extractUnresolvedSymbols(
    [
      "e: [ksp] InjectProcessingStep was unable to process 'VaultViewModel' because 'AgentLogicFaultCollector' could not be resolved.",
      'e: file:///repo/MasterToolboxImpl.kt:12:5 Unresolved reference: AppErrorCollector',
      "error TS2304: Cannot find name 'MissingWidget'.",
    ].join('\n')
  );
  assert.deepEqual(unresolved, ['AgentLogicFaultCollector', 'AppErrorCollector', 'MissingWidget']);

  const referenced = extractReferencedPascalSymbols(
    'Create hook injecting AgentLogicFaultCollector, AppErrorCollector, and String into VaultViewModel.',
    'import com.cronista.telemetry.AppErrorCollector\nclass VaultViewModel()'
  );
  assert.ok(referenced.includes('AgentLogicFaultCollector'));
  assert.ok(!referenced.includes('AppErrorCollector'), 'Already imported symbol should be skipped');
  assert.ok(!referenced.includes('VaultViewModel'), 'Already declared symbol should be skipped');
  assert.ok(!referenced.includes('String'), 'Single-word type should be skipped');

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-import-hints-'));
  try {
    const repoDir = await initTempGitRepo(tmpRoot, 'repo', {
      'app/src/telemetry/AgentLogicFaultCollector.kt':
        'package com.cronista.telemetry\n\nenum class AgentFaultCode { TOOL_EXECUTION_MISMATCH }\nclass AgentLogicFaultCollector\n',
      'app/src/telemetry/AppErrorCollector.kt':
        'package com.cronista.telemetry\n\nclass AppErrorCollector\n',
    });

    const hints = await resolveSymbolImportHints(
      repoDir,
      ['AgentLogicFaultCollector', 'AgentFaultCode', 'AppErrorCollector'],
      ['app/src/telemetry/AppErrorCollector.kt']
    );
    assert.ok(hints.some((l) => l.includes('import com.cronista.telemetry.AgentLogicFaultCollector')));
    assert.ok(hints.some((l) => l.includes('import com.cronista.telemetry.AgentFaultCode')));
    assert.ok(hints.some((l) => l.includes('import com.cronista.telemetry.AppErrorCollector')));
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('extractFileLineRefs, loadFailingLocationSnippets, and getRecentlyCommittedTargetInfo provide targeted retry and resume context', async () => {
  const refs = extractFileLineRefs(
    [
      'java.lang.AssertionError at TelemetryErrorCollectorsTest.kt:12',
      'e: file:///some/repo/AppErrorCollector.kt:5 Unresolved reference: Foo',
    ].join('\n')
  );
  assert.equal(refs.length, 2);
  assert.equal(refs[0].line, 12);
  assert.equal(refs[1].line, 5);

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-retry-ctx-'));
  try {
    const testLines = Array.from({ length: 20 }, (_, idx) => `    // line ${idx + 1}`).join('\n');
    const repoDir = await initTempGitRepo(tmpRoot, 'repo', {
      'app/src/AppErrorCollector.kt': 'class AppErrorCollector\n',
      'app/src/test/TelemetryErrorCollectorsTest.kt': `${testLines}\n`,
    });

    const snippets = await loadFailingLocationSnippets(
      repoDir,
      refs,
      ['app/src/AppErrorCollector.kt'],
      ['app/src/test/TelemetryErrorCollectorsTest.kt']
    );
    assert.match(snippets, /TelemetryErrorCollectorsTest\.kt:12/);
    assert.match(snippets, />>> 12:/);
    assert.doesNotMatch(snippets, /AppErrorCollector\.kt:5/);

    await execFileAsync('git', ['checkout', '-b', 'local-coder/test-resume'], { cwd: repoDir });
    await fs.writeFile(
      path.join(repoDir, 'app/src/AppErrorCollector.kt'),
      'class AppErrorCollector { fun bridge() {} }\n',
      'utf8'
    );
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'local-coder(11): add bridge helper'], { cwd: repoDir });

    const info = await getRecentlyCommittedTargetInfo(repoDir, ['app/src/AppErrorCollector.kt']);
    assert.deepEqual(info.files, ['app/src/AppErrorCollector.kt']);
    assert.ok(info.commits.some((c) => c.includes('local-coder(11): add bridge helper')));
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
