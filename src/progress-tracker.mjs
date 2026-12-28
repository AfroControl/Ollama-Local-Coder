const MAX_ACTIVITY = 40;
const TERMINAL_PHASE_STATUSES = new Set([
  'completed',
  'dry_run',
  'partial',
  'failed',
  'cancelled',
  'skipped',
]);
const TERMINAL_STEP_STATUSES = new Set([
  'committed',
  'dry_run_ok',
  'rolled_back',
  'failed',
  'skipped',
]);

export function createInitialProgress({ mode = 'run', startedAt, summary = '' } = {}) {
  const ts = startedAt || new Date().toISOString();
  return {
    mode: mode || 'run',
    summary: String(summary || ''),
    startedAt: ts,
    finishedAt: null,
    lastActivityAt: ts,
    lastHeartbeatAt: null,
    heartbeatMessage: '',
    currentStage: 'job_started',
    currentDetail: {},
    branch: '',
    planName: '',
    prep: {
      discover: 'pending',
      web: 'skipped',
      extract: 'pending',
      plan: 'pending',
      branch: 'pending',
    },
    phases: [],
    steps: [],
    review: { status: 'pending', model: '', risk: '', error: '' },
    activity: [],
    totalEvents: 0,
  };
}

function findOrCreatePhase(progress, entry) {
  if (!entry.phaseId) return null;
  let phase = progress.phases.find((p) => p.id === entry.phaseId);
  if (!phase) {
    phase = {
      id: entry.phaseId,
      index: entry.phaseIndex || progress.phases.length + 1,
      fileName: entry.fileName || entry.phaseId,
      task: entry.task || '',
      status: 'pending',
      startedAt: null,
      finishedAt: null,
      durationMs: 0,
      currentSubstage: '',
      error: '',
      steps: [],
    };
    progress.phases.push(phase);
  }
  return phase;
}

function getStepContainer(progress, entry) {
  if (entry.phaseId) {
    const phase = findOrCreatePhase(progress, entry);
    if (phase) return phase.steps;
  }
  return progress.steps;
}

function findOrCreateStep(container, entry) {
  const id = entry.stepId;
  if (id === undefined || id === null) return null;
  let step = container.find((s) => String(s.id) === String(id));
  if (!step) {
    step = {
      id,
      description: entry.description || `Step ${id}`,
      files: Array.isArray(entry.files) ? entry.files : [],
      status: 'pending',
      attempt: 0,
      model: '',
      role: '',
      substage: '',
      verifyCmd: '',
      sha: '',
      error: '',
      touchedFiles: [],
    };
    container.push(step);
  }
  return step;
}

function buildCompactDetail(entry) {
  const detail = {};
  for (const key of [
    'phaseId',
    'phaseIndex',
    'totalPhases',
    'fileName',
    'stepId',
    'attempt',
    'model',
    'role',
    'command',
    'description',
    'error',
    'status',
    'risk',
    'branch',
    'operations',
    'source',
    'output',
    'query',
  ]) {
    if (entry[key] !== undefined && entry[key] !== null && entry[key] !== '') {
      detail[key] = entry[key];
    }
  }
  if (Array.isArray(entry.files) && entry.files.length > 0) {
    detail.files = entry.files.slice(0, 6);
  }
  if (Array.isArray(entry.touchedFiles) && entry.touchedFiles.length > 0) {
    detail.touchedFiles = entry.touchedFiles.slice(0, 6);
  }
  return detail;
}

export function applyProgressEvent(progress, entry) {
  if (!progress || !entry || typeof entry !== 'object') return progress;
  const ts = entry.ts || new Date().toISOString();
  progress.lastActivityAt = ts;

  // Heartbeat events prove Ollama is alive without overwriting the active stage
  if (entry.stage === 'progress') {
    progress.lastHeartbeatAt = ts;
    progress.heartbeatMessage = String(entry.message || entry.status || '').slice(0, 120);
    return progress;
  }

  const stage = String(entry.stage || 'event');
  progress.totalEvents = (progress.totalEvents || 0) + 1;
  progress.currentStage = stage;
  progress.currentDetail = buildCompactDetail(entry);

  const activityItem = {
    ts,
    stage,
    ...(entry.phaseId ? { phaseId: entry.phaseId } : {}),
    ...(entry.stepId !== undefined && entry.stepId !== null ? { stepId: entry.stepId } : {}),
    ...(entry.model ? { model: entry.model } : {}),
    ...(entry.attempt ? { attempt: entry.attempt } : {}),
    ...(entry.command || entry.description || entry.fileName || entry.status
      ? { detail: String(entry.command || entry.description || entry.fileName || entry.status).slice(0, 140) }
      : {}),
    ...(entry.error ? { error: String(entry.error).slice(0, 160) } : {}),
  };
  progress.activity.push(activityItem);
  if (progress.activity.length > MAX_ACTIVITY) {
    progress.activity.splice(0, progress.activity.length - MAX_ACTIVITY);
  }

  const phase = entry.phaseId ? findOrCreatePhase(progress, entry) : null;
  if (phase && stage !== 'phase_done' && phase.status === 'running') {
    phase.currentSubstage = stage;
  }

  switch (stage) {
    case 'plan_dir_loaded': {
      if (entry.planName) progress.planName = entry.planName;
      if (Array.isArray(entry.phases)) {
        progress.phases = entry.phases.map((p, idx) => ({
          id: p.id,
          index: p.index || idx + 1,
          fileName: p.fileName || p.id,
          task: p.task || '',
          status: 'pending',
          startedAt: null,
          finishedAt: null,
          durationMs: 0,
          currentSubstage: '',
          error: '',
          steps: [],
        }));
      }
      break;
    }
    case 'phase_start': {
      if (phase) {
        phase.status = 'running';
        phase.startedAt = ts;
        phase.currentSubstage = 'phase_start';
        if (entry.phaseIndex) phase.index = entry.phaseIndex;
        if (entry.fileName) phase.fileName = entry.fileName;
        if (entry.task) phase.task = entry.task;
      }
      break;
    }
    case 'phase_done': {
      if (phase) {
        phase.status = entry.status || 'completed';
        phase.finishedAt = ts;
        if (entry.durationMs) {
          phase.durationMs = entry.durationMs;
        } else if (phase.startedAt) {
          phase.durationMs = Math.max(0, Date.parse(ts) - Date.parse(phase.startedAt));
        }
        phase.currentSubstage = '';
        if (entry.error) phase.error = String(entry.error).slice(0, 200);
      }
      break;
    }
    case 'discover_start':
      progress.prep.discover = 'running';
      break;
    case 'discover_done':
      progress.prep.discover = 'done';
      break;
    case 'web_research_start':
      progress.prep.web = 'running';
      break;
    case 'web_research_done':
    case 'web_research_warning':
      progress.prep.web = 'done';
      break;
    case 'extract_start':
      progress.prep.extract = 'running';
      break;
    case 'extract_done':
    case 'extract_warning':
      progress.prep.extract = 'done';
      break;
    case 'plan_start':
      progress.prep.plan = 'running';
      break;
    case 'awaiting_approval':
      progress.prep.plan = 'awaiting_approval';
      break;
    case 'plan_approved':
      progress.prep.plan = 'done';
      break;
    case 'plan_done': {
      progress.prep.plan = 'done';
      if (Array.isArray(entry.plan?.steps)) {
        const mapped = entry.plan.steps.map((st, idx) => ({
          id: st.id ?? idx + 1,
          description: st.description || `Step ${idx + 1}`,
          files: Array.isArray(st.files) ? st.files : [],
          status: 'pending',
          attempt: 0,
          model: '',
          role: '',
          substage: '',
          verifyCmd: '',
          sha: '',
          error: '',
          touchedFiles: [],
        }));
        if (phase) {
          phase.steps = mapped;
        } else {
          progress.steps = mapped;
        }
      }
      break;
    }
    case 'branch_ready':
      progress.prep.branch = 'done';
      if (entry.branch) progress.branch = entry.branch;
      break;
    case 'step_attempt_start': {
      const container = getStepContainer(progress, entry);
      const step = findOrCreateStep(container, entry);
      if (step) {
        step.status = 'running';
        step.attempt = entry.attempt || 1;
        step.model = entry.model || '';
        step.role = entry.role || '';
        step.substage = 'generate';
        step.error = '';
        if (entry.description) step.description = entry.description;
        if (Array.isArray(entry.files) && entry.files.length > 0) step.files = entry.files;
      }
      break;
    }
    case 'patch_apply_start': {
      const step = findOrCreateStep(getStepContainer(progress, entry), entry);
      if (step) step.substage = 'patch';
      break;
    }
    case 'verify_start': {
      const step = findOrCreateStep(getStepContainer(progress, entry), entry);
      if (step) {
        step.substage = 'verify';
        step.verifyCmd = entry.command || '';
      }
      break;
    }
    case 'commit_start': {
      const step = findOrCreateStep(getStepContainer(progress, entry), entry);
      if (step) step.substage = 'commit';
      break;
    }
    case 'step_attempt_failed': {
      const step = findOrCreateStep(getStepContainer(progress, entry), entry);
      if (step) {
        step.substage = 'retry';
        step.error = String(entry.error || '').slice(0, 200);
      }
      break;
    }
    case 'step_committed': {
      const step = findOrCreateStep(getStepContainer(progress, entry), entry);
      if (step) {
        step.status = 'committed';
        step.substage = '';
        step.sha = entry.sha || '';
        step.touchedFiles = Array.isArray(entry.touchedFiles) ? entry.touchedFiles : [];
        step.error = '';
      }
      break;
    }
    case 'step_dry_run_ok': {
      const step = findOrCreateStep(getStepContainer(progress, entry), entry);
      if (step) {
        step.status = 'dry_run_ok';
        step.substage = '';
        step.touchedFiles = Array.isArray(entry.touchedFiles) ? entry.touchedFiles : [];
        step.error = '';
      }
      break;
    }
    case 'step_rolled_back': {
      const step = findOrCreateStep(getStepContainer(progress, entry), entry);
      if (step) {
        step.status = 'rolled_back';
        step.substage = '';
        step.error = String(entry.error || '').slice(0, 200);
      }
      break;
    }
    case 'review_start':
      progress.review = { status: 'running', model: entry.model || '', risk: '', error: '' };
      break;
    case 'review_done':
      progress.review = {
        ...progress.review,
        status: 'done',
        risk: entry.risk || '',
      };
      break;
    case 'review_warning':
      progress.review = {
        ...progress.review,
        status: 'warning',
        error: String(entry.error || '').slice(0, 200),
      };
      break;
    case 'job_finished': {
      progress.finishedAt = ts;
      const finalStatus = entry.status || 'completed';
      for (const p of progress.phases) {
        if (!TERMINAL_PHASE_STATUSES.has(p.status)) {
          if (p.status === 'running') {
            p.status = finalStatus;
            p.finishedAt = ts;
            p.currentSubstage = '';
            if (!p.durationMs && p.startedAt) {
              p.durationMs = Math.max(0, Date.parse(ts) - Date.parse(p.startedAt));
            }
          }
        }
        for (const s of p.steps || []) {
          if (!TERMINAL_STEP_STATUSES.has(s.status) && s.status === 'running') {
            s.status = finalStatus === 'completed' ? 'committed' : 'failed';
            s.substage = '';
          }
        }
      }
      for (const s of progress.steps) {
        if (!TERMINAL_STEP_STATUSES.has(s.status) && s.status === 'running') {
          s.status = finalStatus === 'completed' ? 'committed' : 'failed';
          s.substage = '';
        }
      }
      if (progress.review.status === 'pending' || progress.review.status === 'running') {
        progress.review.status = 'skipped';
      }
      break;
    }
    default:
      break;
  }

  return progress;
}
