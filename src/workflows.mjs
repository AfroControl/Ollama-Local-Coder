import fs from 'node:fs/promises';
import path from 'node:path';
import { checkpoint, getDiffStat, prepareWorkBranch } from './git-guard.mjs';
import { parseCommandString, resolveVerifyCwd, runOrchestratedTask } from './orchestrator.mjs';
import { parseRepoMapPaths, resolveCandidatePath } from './path-resolver.mjs';
import { loadPlanDirectory } from './plan-loader.mjs';

export function inferTestOutputPath(relTarget) {
  const norm = String(relTarget || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const ext = path.posix.extname(norm);
  const base = path.posix.basename(norm, ext);

  if (ext === '.kt') {
    if (norm.includes('/src/main/')) {
      return norm.replace('/src/main/', '/src/test/').replace(/\.kt$/, 'Test.kt');
    }
    return path.posix.join(path.posix.dirname(norm), `${base}Test.kt`);
  }
  if (ext === '.py') {
    return path.posix.join('tests', `test_${base}.py`);
  }
  if (ext === '.ts' || ext === '.tsx') {
    return path.posix.join('tests', `${base}.test.ts`);
  }
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    return path.posix.join('tests', `${base}.test.mjs`);
  }
  return path.posix.join('tests', `${base}.test${ext || '.txt'}`);
}

export async function runSpecWorkflow(options) {
  let specText = options.specText || '';
  if (options.specPath) {
    specText = await fs.readFile(path.resolve(options.specPath), 'utf8');
  }
  return runOrchestratedTask({ ...options, specText });
}

function filterPhasesForExecution(allPhases, startFromPhase, selectedPhases) {
  let phases = [...allPhases];
  if (Array.isArray(selectedPhases) && selectedPhases.length > 0) {
    const wanted = new Set(
      selectedPhases.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean)
    );
    phases = phases.filter(
      (p) =>
        wanted.has(p.id.toLowerCase()) ||
        wanted.has(p.fileName.toLowerCase()) ||
        wanted.has(String(allPhases.indexOf(p) + 1))
    );
  }
  if (startFromPhase !== null && startFromPhase !== undefined && String(startFromPhase).trim() !== '') {
    const raw = String(startFromPhase).trim();
    const num = Number.parseInt(raw, 10);
    if (Number.isInteger(num) && String(num) === raw && num >= 1) {
      phases = phases.filter((p) => allPhases.indexOf(p) + 1 >= num);
    } else {
      const target = raw.toLowerCase();
      const idx = allPhases.findIndex(
        (p) => p.id.toLowerCase() === target || p.fileName.toLowerCase() === target
      );
      if (idx === -1) {
        throw new Error(`Phase not found for --from-phase "${startFromPhase}".`);
      }
      const allowedSet = new Set(allPhases.slice(idx).map((p) => p.id));
      phases = phases.filter((p) => allowedSet.has(p.id));
    }
  }
  return phases;
}

export async function runTestWorkflow(options) {
  const {
    mcpClient,
    repoDir: rawRepoDir,
    targetFile,
    outputFile,
    verifyCmd = '',
    dryRun = false,
    allowDirty = false,
    overwrite = false,
    numCtx = 8192,
    onEvent = () => {},
  } = options;

  const startedAt = Date.now();
  const repoDir = path.resolve(rawRepoDir);
  const emit = (stage, detail = {}) => onEvent({ stage, elapsedMs: Date.now() - startedAt, ...detail });

  emit('discover_start', { repoDir, targetFile });
  const repoMapRes = await mcpClient.callToolJson(
    'ollama_repo_map',
    { root_dir: repoDir, summarize: false },
    60000
  );
  const knownPaths = parseRepoMapPaths(repoMapRes?.map || '');
  const resolved = resolveCandidatePath(targetFile, knownPaths, repoDir);
  if (!resolved.resolved) {
    return {
      status: 'failed',
      mode: 'test',
      repoDir,
      task: `Generate unit tests for ${targetFile}`,
      branch: null,
      plan: null,
      steps: [],
      review: null,
      diffStat: '',
      blockedReason: `Could not resolve "${targetFile}". Candidates: ${resolved.candidates.join(', ') || 'none'}`,
      durationMs: Date.now() - startedAt,
    };
  }

  const relSource = resolved.resolved;
  const relOutput = outputFile
    ? path.relative(repoDir, path.resolve(repoDir, outputFile)).replace(/\\/g, '/')
    : inferTestOutputPath(relSource);
  const absSource = path.resolve(repoDir, relSource);
  const absOutput = path.resolve(repoDir, relOutput);
  const parsedVerify = parseCommandString(verifyCmd);
  const verifyCwd = parsedVerify ? await resolveVerifyCwd(repoDir, parsedVerify) : repoDir;

  const branchInfo = await prepareWorkBranch({
    repoDir,
    slug: `tests-${path.posix.basename(relSource, path.posix.extname(relSource))}`,
    allowDirty,
    dryRun,
  });
  emit('branch_ready', branchInfo);

  emit('generate_tests_start', { source: relSource, output: relOutput, dryRun });
  const testRes = await mcpClient.callToolJson(
    'ollama_generate_tests',
    {
      source_file: absSource,
      output_file: absOutput,
      dry_run: dryRun,
      overwrite,
      run_after: Boolean(!dryRun && parsedVerify),
      cwd: verifyCwd,
      ...(parsedVerify ? { test_command: parsedVerify.command, test_args: parsedVerify.args } : {}),
      max_fix_attempts: 2,
      deep: true,
      think: false,
      num_ctx: numCtx,
    },
    420000
  );

  let review = null;
  let diffStat = '';
  let stepStatus = dryRun ? 'dry_run_ok' : 'committed';
  const passed = parsedVerify ? testRes?.test_run?.ok === true : true;

  if (!dryRun) {
    if (passed) {
      await checkpoint({
        repoDir,
        message: `local-coder: add tests for ${relSource}`,
        touchedFiles: [relOutput],
      });
    } else {
      stepStatus = 'partial';
    }
    try {
      review = await mcpClient.callToolJson(
        'ollama_review_changes',
        {
          repo_path: repoDir,
          base_ref: branchInfo.baseSha || undefined,
          deep: true,
          think: false,
          num_ctx: numCtx,
        },
        360000
      );
    } catch (err) {
      review = { error: err.message };
    }
    if (branchInfo.baseSha) {
      diffStat = await getDiffStat(repoDir, branchInfo.baseSha);
    }
  }

  return {
    status: dryRun ? 'dry_run' : passed ? 'completed' : 'partial',
    mode: 'test',
    repoDir,
    task: `Generate unit tests for ${relSource}`,
    branch: branchInfo,
    plan: {
      summary: `Generate tests for ${relSource} -> ${relOutput}`,
      verify_command: verifyCmd,
      steps: [{ id: 1, description: `Generate ${relOutput}`, files: [relOutput], action: 'create' }],
    },
    steps: [
      {
        id: 1,
        description: `Generate ${relOutput}`,
        status: stepStatus,
        attempts: testRes?.attempts ?? 1,
        model: testRes?.model || 'verify',
        touchedFiles: [relOutput],
        testRun: testRes?.test_run || null,
      },
    ],
    review,
    diffStat,
    blockedReason: !dryRun && !passed ? 'Generated tests did not pass after max fix attempts.' : null,
    durationMs: Date.now() - startedAt,
  };
}

export async function runFixWorkflow(options) {
  const {
    mcpClient,
    repoDir: rawRepoDir,
    logFile,
    verifyCmd = '',
    numCtx = 8192,
    onEvent = () => {},
  } = options;

  const repoDir = path.resolve(rawRepoDir);
  const absLog = path.resolve(logFile);
  onEvent({ stage: 'summarize_log_start', logFile: absLog });

  const logSummary = await mcpClient.callToolJson(
    'ollama_summarize_log',
    {
      input_file: absLog,
      think: false,
      num_ctx: numCtx,
    },
    180000
  );

  const locations = Array.isArray(logSummary?.locations) ? logSummary.locations : [];
  const extractedFiles = [];
  const seen = new Set();
  for (const loc of locations) {
    const raw = typeof loc === 'string' ? loc.split(':')[0] : String(loc?.file || '').trim();
    if (raw && !seen.has(raw)) {
      seen.add(raw);
      extractedFiles.push(raw);
    }
  }

  const task = [
    `Fix the error reported in ${path.basename(absLog)}.`,
    logSummary?.primary_error ? `Primary error: ${logSummary.primary_error}` : '',
    logSummary?.summary ? `Summary: ${logSummary.summary}` : '',
    logSummary?.suggested_next_step ? `Suggested hint: ${logSummary.suggested_next_step}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const mergedExplicit = Array.from(new Set([...(options.explicitFiles || []), ...extractedFiles]));
  const derivedWebQuery =
    options.webQuery ||
    (options.web ? String(logSummary?.primary_error || logSummary?.summary || '').trim() : '');

  const report = await runOrchestratedTask({
    ...options,
    repoDir,
    task,
    specText: JSON.stringify(logSummary, null, 2),
    explicitFiles: mergedExplicit,
    verifyCmd,
    webQuery: derivedWebQuery,
  });

  return { ...report, mode: 'fix' };
}

export async function runPlanDirectoryWorkflow(options) {
  const {
    mcpClient,
    repoDir: rawRepoDir,
    planDir,
    verifyCmd = '',
    dryRun = false,
    allowDirty = false,
    yes = false,
    continueOnError = false,
    maxSteps = 5,
    maxMinutes = null,
    numCtx = 8192,
    codeModel = undefined,
    verifyModel = undefined,
    web = false,
    webProvider = '',
    fetchImpl = undefined,
    webEnv = process.env,
    confirmPlan = null,
    onEvent = () => {},
    abortSignal = null,
    startFromPhase = null,
    selectedPhases = null,
  } = options;

  const startedAt = Date.now();
  const repoDir = path.resolve(rawRepoDir);
  const loaded = await loadPlanDirectory(planDir);
  const phasesToRun = filterPhasesForExecution(loaded.phases, startFromPhase, selectedPhases);
  if (phasesToRun.length === 0) {
    throw new Error('No phases matched the selected filter (startFromPhase / selectedPhases).');
  }
  const effectiveMaxMinutes =
    Number.isInteger(maxMinutes) && maxMinutes > 0
      ? maxMinutes
      : Math.min(240, Math.max(45, phasesToRun.length * 10));
  const deadlineMs = startedAt + Math.max(1, effectiveMaxMinutes) * 60_000;
  const emit = (stage, detail = {}) =>
    onEvent({ stage, planName: loaded.planName, elapsedMs: Date.now() - startedAt, ...detail });

  emit('plan_dir_loaded', {
    totalPhases: loaded.phases.length,
    selectedCount: phasesToRun.length,
    maxMinutes: effectiveMaxMinutes,
    planDir: loaded.planDir,
    phases: phasesToRun.map((p, idx) => ({
      id: p.id,
      index: idx + 1,
      fileName: p.fileName,
      task: p.task,
    })),
  });

  if (!yes && !dryRun && typeof confirmPlan === 'function') {
    const syntheticPlan = {
      summary: `${loaded.planName} (${phasesToRun.length}/${loaded.phases.length} phase(s))`,
      verify_command: verifyCmd,
      steps: phasesToRun.map((p, idx) => ({
        id: idx + 1,
        action: 'phase',
        description: `${p.fileName}: ${p.task}`,
        files: p.files.length > 0 ? p.files : ['(auto-discover)'],
      })),
    };
    const approved = await confirmPlan(syntheticPlan);
    if (!approved) {
      return {
        mode: 'plan-dir',
        status: 'cancelled',
        repoDir,
        planName: loaded.planName,
        planDir: loaded.planDir,
        branch: null,
        total: phasesToRun.length,
        completed: 0,
        failed: 0,
        skipped: phasesToRun.length,
        results: [],
        review: null,
        diffStat: '',
        blockedReason: 'Cancelled by user before execution.',
        durationMs: Date.now() - startedAt,
      };
    }
  }

  const branchInfo = await prepareWorkBranch({
    repoDir,
    slug: loaded.planName,
    allowDirty,
    dryRun,
  });
  emit('branch_ready', branchInfo);

  const results = [];
  let stopAfterFailure = false;
  let committedAny = false;

  for (let phaseIdx = 0; phaseIdx < phasesToRun.length; phaseIdx += 1) {
    const phase = phasesToRun[phaseIdx];
    if (abortSignal?.aborted) {
      results.push({
        id: phase.id,
        fileName: phase.fileName,
        mode: 'run',
        status: 'skipped',
        blockedReason: 'Cancelled by user.',
        durationMs: 0,
      });
      continue;
    }
    if (stopAfterFailure) {
      results.push({
        id: phase.id,
        fileName: phase.fileName,
        mode: 'run',
        status: 'skipped',
        blockedReason: 'Skipped because a previous phase failed.',
        durationMs: 0,
      });
      continue;
    }

    if (Date.now() > deadlineMs) {
      results.push({
        id: phase.id,
        fileName: phase.fileName,
        mode: 'run',
        status: 'skipped',
        blockedReason: `Plan time budget exceeded (${effectiveMaxMinutes} min).`,
        durationMs: 0,
      });
      continue;
    }

    const remainingMin = Math.max(1, Math.ceil((deadlineMs - Date.now()) / 60_000));
    emit('phase_start', {
      phaseId: phase.id,
      phaseIndex: phaseIdx + 1,
      totalPhases: phasesToRun.length,
      fileName: phase.fileName,
      task: phase.task,
    });

    try {
      const report = await runOrchestratedTask({
        mcpClient,
        repoDir,
        task: phase.task,
        specText: phase.specText,
        explicitFiles: phase.files,
        verifyCmd: phase.verify || verifyCmd,
        dryRun,
        allowDirty: true,
        yes: true,
        maxSteps: phase.maxSteps || maxSteps,
        maxMinutes: remainingMin,
        numCtx,
        codeModel,
        verifyModel,
        web: Boolean(web || phase.web),
        webQuery: phase.webQuery || '',
        webProvider,
        ...(fetchImpl ? { fetchImpl } : {}),
        webEnv,
        reuseBranchInfo: branchInfo,
        skipFinalReview: true,
        abortSignal,
        onEvent: (ev) => onEvent({ ...ev, phaseId: phase.id }),
      });

      if (!dryRun && (report.status === 'completed' || report.status === 'partial')) {
        committedAny = true;
      }
      results.push({ id: phase.id, fileName: phase.fileName, ...report });
      emit('phase_done', {
        phaseId: phase.id,
        status: report.status,
        durationMs: report.durationMs || 0,
        stepsCount: Array.isArray(report.steps) ? report.steps.length : 0,
      });

      if (report.status === 'cancelled') {
        stopAfterFailure = true;
      } else if (report.status === 'failed' || report.status === 'partial') {
        if (!continueOnError) stopAfterFailure = true;
      }
    } catch (err) {
      results.push({
        id: phase.id,
        fileName: phase.fileName,
        mode: 'run',
        status: 'failed',
        task: phase.task,
        blockedReason: err.message,
        steps: [],
        durationMs: 0,
      });
      emit('phase_done', { phaseId: phase.id, status: 'failed', error: err.message });
      if (!continueOnError) stopAfterFailure = true;
    }
  }

  let review = null;
  let diffStat = '';
  if (!dryRun && committedAny) {
    emit('review_start', { model: 'verify' });
    try {
      review = await mcpClient.callToolJson(
        'ollama_review_changes',
        {
          repo_path: repoDir,
          base_ref: branchInfo.baseSha || undefined,
          deep: true,
          think: false,
          num_ctx: numCtx,
        },
        360000
      );
      emit('review_done', { risk: review?.llm_review?.risk_level || 'unknown' });
    } catch (err) {
      review = { error: err.message };
      emit('review_warning', { error: err.message });
    }
    if (branchInfo.baseSha) {
      diffStat = await getDiffStat(repoDir, branchInfo.baseSha);
    }
  }

  const completed = results.filter((r) => r.status === 'completed' || r.status === 'dry_run').length;
  const failed = results.filter((r) => r.status === 'failed' || r.status === 'partial').length;
  const skipped = results.filter((r) => r.status === 'skipped').length;
  const status = dryRun
    ? failed === 0
      ? 'dry_run'
      : 'failed'
    : failed === 0 && skipped === 0
      ? 'completed'
      : completed > 0
        ? 'partial'
        : 'failed';

  return {
    mode: 'plan-dir',
    status,
    repoDir,
    planName: loaded.planName,
    planDir: loaded.planDir,
    branch: branchInfo,
    total: phasesToRun.length,
    completed,
    failed,
    skipped,
    results,
    review,
    diffStat,
    durationMs: Date.now() - startedAt,
  };
}

export async function runQueueWorkflow(options) {
  const {
    mcpClient,
    queueFile,
    maxMinutes = 30,
    dryRun = false,
    allowDirty = false,
    numCtx = 8192,
    codeModel = undefined,
    verifyModel = undefined,
    web = false,
    webProvider = '',
    onEvent = () => {},
  } = options;

  const startedAt = Date.now();
  const deadlineMs = startedAt + Math.max(1, maxMinutes) * 60_000;
  const raw = await fs.readFile(path.resolve(queueFile), 'utf8');
  const tasks = JSON.parse(raw);
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new Error('Queue file must contain a non-empty JSON array of tasks.');
  }

  const results = [];
  for (const entry of tasks) {
    if (Date.now() > deadlineMs) {
      results.push({
        id: entry.id || `task-${results.length + 1}`,
        status: 'skipped',
        mode: entry.mode || 'run',
        blockedReason: `Total queue time budget exceeded (${maxMinutes} min).`,
        durationMs: 0,
      });
      continue;
    }

    const remainingMin = Math.max(1, Math.ceil((deadlineMs - Date.now()) / 60_000));
    const taskId = entry.id || `task-${results.length + 1}`;
    onEvent({ stage: 'queue_task_start', id: taskId, mode: entry.mode || 'run' });

    try {
      let report;
      if (entry.mode === 'test') {
        report = await runTestWorkflow({
          mcpClient,
          repoDir: entry.repo,
          targetFile: entry.target,
          outputFile: entry.output,
          verifyCmd: entry.verify || '',
          dryRun,
          allowDirty,
          overwrite: Boolean(entry.overwrite),
          numCtx: entry.num_ctx || numCtx,
          onEvent: (ev) => onEvent({ ...ev, taskId }),
        });
      } else if (entry.mode === 'plan-dir') {
        report = await runPlanDirectoryWorkflow({
          mcpClient,
          repoDir: entry.repo,
          planDir: entry.plan_dir,
          verifyCmd: entry.verify || '',
          dryRun,
          allowDirty,
          yes: true,
          continueOnError: Boolean(entry.continue_on_error),
          maxSteps: entry.max_steps || 5,
          maxMinutes: Math.min(remainingMin, entry.max_minutes || remainingMin),
          numCtx: entry.num_ctx || numCtx,
          codeModel: entry.code_model || codeModel,
          verifyModel: entry.verify_model || verifyModel,
          web: Boolean(web || entry.web),
          webProvider: entry.web_provider || webProvider,
          onEvent: (ev) => onEvent({ ...ev, taskId }),
        });
      } else if (entry.mode === 'fix') {
        report = await runFixWorkflow({
          mcpClient,
          repoDir: entry.repo,
          logFile: entry.log,
          explicitFiles: entry.files || [],
          verifyCmd: entry.verify || '',
          dryRun,
          allowDirty,
          yes: true,
          maxSteps: entry.max_steps || 5,
          maxMinutes: Math.min(remainingMin, entry.max_minutes || remainingMin),
          numCtx: entry.num_ctx || numCtx,
          codeModel: entry.code_model || codeModel,
          verifyModel: entry.verify_model || verifyModel,
          web: Boolean(web || entry.web),
          webQuery: entry.web_query || '',
          webProvider: entry.web_provider || webProvider,
          onEvent: (ev) => onEvent({ ...ev, taskId }),
        });
      } else {
        report = await runSpecWorkflow({
          mcpClient,
          repoDir: entry.repo,
          task: entry.task,
          specPath: entry.spec,
          explicitFiles: entry.files || [],
          verifyCmd: entry.verify || '',
          dryRun,
          allowDirty,
          yes: true,
          maxSteps: entry.max_steps || 5,
          maxMinutes: Math.min(remainingMin, entry.max_minutes || remainingMin),
          numCtx: entry.num_ctx || numCtx,
          codeModel: entry.code_model || codeModel,
          verifyModel: entry.verify_model || verifyModel,
          web: Boolean(web || entry.web),
          webQuery: entry.web_query || '',
          webProvider: entry.web_provider || webProvider,
          onEvent: (ev) => onEvent({ ...ev, taskId }),
        });
      }
      results.push({ id: taskId, ...report });
    } catch (err) {
      results.push({
        id: taskId,
        mode: entry.mode || 'run',
        status: 'failed',
        repoDir: entry.repo,
        task: entry.task || entry.target || entry.log || '',
        blockedReason: err.message,
        steps: [],
        durationMs: 0,
      });
    }
  }

  return {
    mode: 'queue',
    queueFile: path.resolve(queueFile),
    total: tasks.length,
    completed: results.filter((r) => r.status === 'completed' || r.status === 'dry_run').length,
    failed: results.filter((r) => r.status === 'failed' || r.status === 'partial').length,
    skipped: results.filter((r) => r.status === 'skipped').length,
    results,
    durationMs: Date.now() - startedAt,
  };
}
