function normalizePathKey(fp) {
  return String(fp || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

/**
 * Build the structured cloud unblock handoff prompt from a Local Coder report.
 * Keeps `Next phase after unblock` on the SAME phase whenever additional planned
 * steps or phase files remain after the failed step.
 */
export function buildCloudUnblockPrompt({
  sessionTitle = 'Local Coder',
  repoDir = 'n/a',
  branch = 'n/a',
  planDir = '',
  report = {},
  activePlan = null,
  fallbackError = '',
} = {}) {
  const r = report || {};
  const results = Array.isArray(r.results) ? r.results : [];
  const donePhases = results
    .filter((ph) => ph?.status === 'completed')
    .map((ph) => ph.fileName || ph.id);
  const failedPhase = results.find((ph) => ph?.status === 'failed' || ph?.status === 'partial') || null;
  const allSteps = Array.isArray(failedPhase?.steps)
    ? failedPhase.steps
    : Array.isArray(r.steps)
      ? r.steps
      : [];
  const committedStepItems = allSteps.filter((st) => st?.status === 'committed');
  const committedSteps = committedStepItems.map(
    (st) => `#${st.id}: ${st.description || ''} (${(st.touchedFiles || []).join(', ')})`
  );
  const failedStep = allSteps.find((st) => st?.status === 'rolled_back' || st?.status === 'failed') || null;

  const plannedSteps = Array.isArray(failedPhase?.plan?.steps)
    ? failedPhase.plan.steps
    : Array.isArray(r.plan?.steps)
      ? r.plan.steps
      : [];

  const failedStepPlan = failedStep
    ? plannedSteps.find((s) => Number(s?.id) === Number(failedStep.id))
    : null;
  const failedStepFiles = Array.isArray(failedStep?.touchedFiles) && failedStep.touchedFiles.length > 0
    ? failedStep.touchedFiles
    : Array.isArray(failedStepPlan?.files)
      ? failedStepPlan.files
      : [];

  const remainingSteps =
    failedStep && plannedSteps.length > 0
      ? plannedSteps.filter((st) => Number(st?.id) > Number(failedStep.id))
      : [];

  const blockedIdx =
    activePlan && Array.isArray(activePlan.phases) && failedPhase
      ? activePlan.phases.findIndex((p) => p.id === failedPhase.id || p.fileName === failedPhase.fileName)
      : -1;
  const activePhaseSpec = blockedIdx >= 0 ? activePlan.phases[blockedIdx] : null;

  const coveredFiles = new Set();
  for (const st of committedStepItems) {
    for (const fp of st.touchedFiles || []) {
      const k = normalizePathKey(fp);
      if (k) coveredFiles.add(k);
    }
  }
  for (const fp of failedStepFiles) {
    const k = normalizePathKey(fp);
    if (k) coveredFiles.add(k);
  }
  const remainingPhaseFiles = Array.isArray(activePhaseSpec?.files)
    ? activePhaseSpec.files.filter((fp) => {
        const k = normalizePathKey(fp);
        return k && !coveredFiles.has(k);
      })
    : [];

  const hasRemainingInSamePhase = remainingSteps.length > 0 || remainingPhaseFiles.length > 0;
  let nextPhaseLine = '';
  let remainingLine = '';

  if (hasRemainingInSamePhase) {
    if (remainingSteps.length > 0) {
      remainingLine = `- Remaining steps in blocked phase: ${remainingSteps
        .map((st) => `#${st.id}: ${st.description || ''} (${(st.files || []).join(', ')})`.trim())
        .join('; ')}`;
    } else if (remainingPhaseFiles.length > 0) {
      remainingLine = `- Remaining files in blocked phase: ${remainingPhaseFiles.join(', ')}`;
    }
    if (activePhaseSpec) {
      nextPhaseLine = `- Next phase after unblock: From phase ${activePhaseSpec.index} (resume remaining steps of ${failedPhase?.fileName || failedPhase?.id})`;
    }
  } else if (blockedIdx >= 0 && blockedIdx + 1 < activePlan.phases.length) {
    nextPhaseLine = `- Next phase after unblock: From phase ${activePlan.phases[blockedIdx + 1].index}`;
  }

  const lines = [
    `Local Coder unblock request — sheet "${sessionTitle}"`,
    `- Repo: ${repoDir}`,
    `- Branch: ${branch}`,
    ...(planDir ? [`- Plan folder: ${planDir}`] : []),
    ...(donePhases.length > 0 ? [`- Completed phases: ${donePhases.join(', ')}`] : []),
    ...(failedPhase ? [`- Blocked phase: ${failedPhase.fileName || failedPhase.id} (${failedPhase.status})`] : []),
    ...(committedSteps.length > 0 ? [`- Already committed steps in blocked phase: ${committedSteps.join('; ')}`] : []),
    ...(failedStep
      ? [
          `- Failed step: #${failedStep.id} ${failedStep.description || ''}`.trim(),
          ...(failedStepFiles.length ? [`- Step files: ${failedStepFiles.join(', ')}`] : []),
          `- Error: ${failedStep.error || failedPhase?.blockedReason || r.blockedReason || 'unknown error'}`,
        ]
      : [`- Error: ${failedPhase?.blockedReason || r.blockedReason || fallbackError || 'unknown error'}`]),
    ...(remainingLine ? [remainingLine] : []),
    ...(nextPhaseLine ? [nextPhaseLine] : []),
    '',
    `Please unblock ONLY the failed step above on branch "${branch}" without redoing already-committed work, verify it compiles/passes tests, commit locally on this branch (do not push) so the working tree stays clean, and tell me which phase to resume in Local Coder.`,
  ];
  return lines.join('\n');
}
