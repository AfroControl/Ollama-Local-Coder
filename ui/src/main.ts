import { formatDuration, saveLang } from './i18n.ts';
import { renderApp } from './render.ts';
import { createInitialState, type CoderMode } from './state.ts';
import { createTransport } from './transport.ts';

const root = document.getElementById('app')!;
const transport = createTransport();
const state = createInitialState(transport.getCapabilities());

let pollTimer: number | null = null;
let liveClockTimer: number | null = null;
let toastTimer: number | null = null;

const SCROLL_SELECTORS = [
  '.lc-plan-picker',
  '.lc-timeline',
  '.lc-session-list',
  '.lc-modal-body',
  '.lc-folder-list',
  '.lc-live-activity',
  '.lc-composer',
  '.lc-main',
];

function paint() {
  const savedScroll: Array<{ sel: string; top: number; left: number }> = [];
  for (const sel of SCROLL_SELECTORS) {
    const el = root.querySelector(sel) as HTMLElement | null;
    if (el) {
      savedScroll.push({ sel, top: el.scrollTop, left: el.scrollLeft });
    }
  }
  const winX = window.scrollX;
  const winY = window.scrollY;

  renderApp(root, state);
  bindInputs();

  for (const item of savedScroll) {
    const el = root.querySelector(item.sel) as HTMLElement | null;
    if (el) {
      el.scrollTop = item.top;
      el.scrollLeft = item.left;
    }
  }
  if (winY > 0 || winX > 0) {
    window.scrollTo(winX, winY);
  }
}

function showToast(text: string, isError = false) {
  state.toast = { text, isError };
  paint();
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    state.toast = null;
    paint();
  }, 3500);
}

function stopPolling() {
  if (pollTimer) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (liveClockTimer) {
    window.clearInterval(liveClockTimer);
    liveClockTimer = null;
  }
}

function ensureLiveClock() {
  if (liveClockTimer || !state.activeJobId) return;
  liveClockTimer = window.setInterval(() => {
    const el = document.getElementById('lc-live-timer');
    const startedIso = state.activeProgress?.startedAt || state.activeStartedAt;
    if (!el || !startedIso) return;
    el.textContent = formatDuration(Date.now() - Date.parse(startedIso));
  }, 1000);
}

async function refreshSessions() {
  const res = await transport.callTool('app_list_sessions', {
    query: state.searchQuery,
    archived: state.showArchived,
  });
  state.sessions = res.sessions || [];
}

async function refreshPlans(repoDir?: string, baseDir?: string) {
  const targetRepo = repoDir || state.activeSession?.repoDir || state.defaultRepoDir;
  const targetBase = baseDir !== undefined ? baseDir : state.customPlansBaseDir;
  if (!targetRepo && !targetBase) return;
  const res = await transport.callTool('app_scan_plans', {
    ...(targetRepo ? { repo_dir: targetRepo } : {}),
    ...(targetBase ? { base_dir: targetBase } : {}),
  });
  state.plansBaseDir = res.baseDir || '';
  state.plans = res.plans || [];
  if (!state.plans.some((p) => p.planDir === state.selectedPlanDir)) {
    state.selectedPlanDir = state.activeSession?.planDir || state.plans[0]?.planDir || '';
    state.selectedPhaseIds = [];
    state.startFromPhase = '1';
  }
}

function basenameLabel(dirPath: string): string {
  const parts = String(dirPath || '').replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || dirPath;
}

function normalizePath(p: string): string {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
}

async function browseFolder(dir: string, purpose?: 'repo' | 'plan') {
  const activePurpose = purpose || state.folderModal?.purpose || 'repo';
  if (!state.folderModal) {
    state.folderModal = {
      open: true,
      purpose: activePurpose,
      currentDir: dir,
      pathDraft: dir,
      parentDir: '',
      homeDir: '',
      isGitRepo: false,
      detectedRepoRoot: '',
      hasPlansDir: false,
      plansDirPath: '',
      planCount: 0,
      planNames: [],
      quickRoots: [],
      entries: [],
      loading: true,
      error: '',
    };
  } else {
    state.folderModal = {
      ...state.folderModal,
      open: true,
      purpose: activePurpose,
      loading: true,
      error: '',
    };
  }
  paint();
  try {
    const res = await transport.callTool('app_browse_dir', {
      dir: dir || undefined,
      purpose: activePurpose,
    });
    state.folderModal = {
      open: true,
      purpose: activePurpose,
      currentDir: res.currentDir || dir,
      pathDraft: res.currentDir || dir,
      parentDir: res.parentDir || '',
      homeDir: res.homeDir || '',
      isGitRepo: Boolean(res.isGitRepo),
      detectedRepoRoot: res.detectedRepoRoot || '',
      hasPlansDir: Boolean(res.hasPlansDir),
      plansDirPath: res.plansDirPath || '',
      planCount: res.planCount || 0,
      planNames: res.planNames || [],
      quickRoots: res.quickRoots || [],
      entries: res.entries || [],
      loading: false,
      error: res.error || '',
    };
  } catch (err: any) {
    if (state.folderModal) {
      state.folderModal = {
        ...state.folderModal,
        loading: false,
        error: err?.message || String(err),
      };
    }
  }
  paint();
}

async function openFolderPicker(purpose: 'repo' | 'plan', startDir?: string) {
  const fallback =
    purpose === 'plan'
      ? state.selectedPlanDir || state.plansBaseDir || state.activeSession?.repoDir || state.defaultRepoDir || ''
      : state.activeSession?.repoDir || state.defaultRepoDir || '';
  await browseFolder(startDir || fallback, purpose);
}

async function applyPickedFolder(rawPath: string, purpose: 'repo' | 'plan') {
  const target = rawPath.trim();
  if (!target) {
    showToast('Select or enter a folder path first.', true);
    return;
  }

  let scan = await transport.callTool('app_scan_plans', { base_dir: target });
  if ((!scan.plans || scan.plans.length === 0) && purpose === 'repo') {
    const repoScan = await transport.callTool('app_scan_plans', { repo_dir: target });
    if (repoScan.plans?.length > 0 || !scan.detectedRepoRoot) {
      scan = repoScan;
    }
  }

  const foundPlans = Array.isArray(scan.plans) ? scan.plans : [];
  const normTarget = normalizePath(target);
  const resolvedRepoDir =
    scan.detectedRepoRoot ||
    (purpose === 'repo' ? target : state.activeSession?.repoDir || state.defaultRepoDir || target);

  const defaultBase = normalizePath(`${resolvedRepoDir}/local-plans`);
  const scanBase = normalizePath(scan.baseDir || '');
  state.customPlansBaseDir = foundPlans.length > 0 && scanBase && scanBase !== defaultBase ? scan.baseDir : '';

  const targetBaseName = basenameLabel(target).toLowerCase();
  const switchToPlanMode =
    purpose === 'plan' ||
    targetBaseName === 'local-plans' ||
    targetBaseName === 'planes ollama local' ||
    (foundPlans.length > 0 && normalizePath(resolvedRepoDir) !== normTarget);

  if (!state.activeSession) {
    const created = await transport.callTool('app_create_session', {
      title: basenameLabel(resolvedRepoDir) || `Sheet ${state.sessions.length + 1}`,
      repo_dir: resolvedRepoDir,
    });
    state.activeSession = created.session;
  }

  const matchedPlan =
    foundPlans.find((p: any) => normalizePath(p.planDir) === normTarget) || foundPlans[0] || null;
  const patch: Record<string, any> = {
    session_id: state.activeSession!.id,
    repo_dir: resolvedRepoDir,
  };
  if (matchedPlan) patch.plan_dir = matchedPlan.planDir;
  if (switchToPlanMode) patch.settings = { mode: 'plan-dir' };

  await transport.callTool('app_update_session', patch);
  state.folderModal = null;
  state.planPathDraft = '';
  state.selectedPhaseIds = [];
  state.startFromPhase = '1';

  await refreshSessions();
  await loadSession(state.activeSession!.id);

  // Preserve the exact scan result and matched plan selection
  state.plans = foundPlans;
  state.plansBaseDir = scan.baseDir || '';
  state.selectedPlanDir = matchedPlan?.planDir || '';
  paint();

  if (foundPlans.length > 0) {
    showToast(`Loaded ${foundPlans.length} plan${foundPlans.length === 1 ? '' : 's'} from ${basenameLabel(resolvedRepoDir)}`);
  } else {
    showToast(`Project set to ${basenameLabel(resolvedRepoDir)}`);
  }
}

async function loadSession(sessionId: string) {
  const res = await transport.callTool('app_get_session', { session_id: sessionId });
  state.activeSession = res.session;
  state.repoState = res.repoState || null;
  state.pendingPlan = null;
  if (res.session?.activeJob?.jobId) {
    state.activeJobId = res.session.activeJob.jobId;
    state.activeJobStatus = res.session.activeJob.status;
    state.activeJobCursor = 0;
    state.activeProgress = null;
    state.activeStartedAt = '';
    state.activityLogOpen = false;
    void pollActiveJob();
  } else {
    state.activeJobId = null;
    state.activeJobStatus = null;
    state.activeProgress = null;
    state.activeStartedAt = '';
    state.activityLogOpen = false;
    state.liveEvents = [];
    stopPolling();
  }
  if (res.session?.repoDir) {
    await refreshPlans(res.session.repoDir).catch(() => {});
  }
  paint();
}

async function pollActiveJob() {
  if (pollTimer) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (!state.activeJobId) {
    stopPolling();
    return;
  }
  ensureLiveClock();
  try {
    const res = await transport.callTool('app_poll_job', {
      job_id: state.activeJobId,
      cursor: state.activeJobCursor,
    });
    const prevStatus = state.activeJobStatus;
    const prevStage = state.activeProgress?.currentStage || '';
    const prevTotal = state.activeProgress?.totalEvents || 0;
    const prevPending = Boolean(state.pendingPlan);
    const hadProgress = Boolean(state.activeProgress);
    const hasNewEvents = Array.isArray(res.events) && res.events.length > 0;

    state.activeJobStatus = res.status;
    state.activeJobCursor = res.cursor || state.activeJobCursor;
    state.pendingPlan = res.pendingPlan || null;
    if (res.progress) state.activeProgress = res.progress;
    if (res.startedAt) state.activeStartedAt = res.startedAt;
    if (hasNewEvents) {
      state.liveEvents = [...state.liveEvents, ...res.events].slice(-50);
    }

    const done = ['completed', 'partial', 'failed', 'cancelled', 'dry_run'].includes(res.status);
    let sessionRefreshed = false;
    if (res.status !== prevStatus || res.events?.some((e: any) => ['awaiting_approval', 'step_committed', 'phase_done', 'job_finished'].includes(e.stage))) {
      if (state.activeSession) {
        const refreshed = await transport.callTool('app_get_session', { session_id: state.activeSession.id });
        state.activeSession = refreshed.session;
        state.repoState = refreshed.repoState || state.repoState;
        sessionRefreshed = true;
      }
      await refreshSessions();
    }

    if (done) {
      stopPolling();
      state.activeJobId = null;
      state.activeJobStatus = null;
      state.pendingPlan = null;
      state.activeProgress = null;
      state.activeStartedAt = '';
      state.activityLogOpen = false;
      paint();
      return;
    }

    const nextStage = res.progress?.currentStage || prevStage;
    const nextTotal = res.progress?.totalEvents || prevTotal;
    const nextPending = Boolean(res.pendingPlan);
    const shouldPaint =
      sessionRefreshed ||
      res.status !== prevStatus ||
      hasNewEvents ||
      nextStage !== prevStage ||
      nextTotal !== prevTotal ||
      nextPending !== prevPending ||
      (!hadProgress && Boolean(res.progress));

    if (shouldPaint) {
      paint();
    }
    pollTimer = window.setTimeout(pollActiveJob, 1000);
  } catch {
    stopPolling();
    state.activeJobId = null;
    state.activeJobStatus = null;
    state.activeProgress = null;
    state.activeStartedAt = '';
    state.activityLogOpen = false;
    paint();
  }
}

async function updateActiveSettings(patch: Record<string, any>) {
  if (!state.activeSession) return;
  const res = await transport.callTool('app_update_session', {
    session_id: state.activeSession.id,
    settings: patch,
  });
  state.activeSession = res.session;
  await refreshSessions();
  paint();
}

async function handleStartJob() {
  const s = state.activeSession;
  if (!s) return;
  const mode = s.settings.mode || 'run';
  const params: Record<string, any> = {
    repoDir: s.repoDir || state.defaultRepoDir,
  };

  if (mode === 'run') {
    if (!state.composerTask.trim()) {
      showToast('Enter a task to run.', true);
      return;
    }
    params.task = state.composerTask.trim();
    if (state.composerFiles.trim()) {
      params.explicitFiles = state.composerFiles.split(',').map((f) => f.trim()).filter(Boolean);
    }
    if (state.composerSpec.trim()) {
      params.specPath = state.composerSpec.trim();
    }
  } else if (mode === 'plan-dir') {
    if (!state.selectedPlanDir) {
      showToast('Select a plan folder first.', true);
      return;
    }
    params.planDir = state.selectedPlanDir;
    params.startFromPhase = state.startFromPhase || '1';
    if (state.selectedPhaseIds.length > 0) {
      params.selectedPhases = state.selectedPhaseIds;
    }
  } else if (mode === 'test') {
    if (!state.composerTarget.trim()) {
      showToast('Specify the source file.', true);
      return;
    }
    params.targetFile = state.composerTarget.trim();
    if (state.composerOutput.trim()) params.outputFile = state.composerOutput.trim();
    params.overwrite = state.composerOverwrite;
  } else if (mode === 'fix') {
    if (!state.composerLogFile.trim()) {
      showToast('Specify the log file path.', true);
      return;
    }
    params.logFile = state.composerLogFile.trim();
  }

  try {
    const res = await transport.callTool('app_start_job', {
      session_id: s.id,
      mode,
      params,
    });
    if (mode === 'run') state.composerTask = '';
    state.activeJobId = res.jobId;
    state.activeJobStatus = res.status;
    state.activeJobCursor = 0;
    state.activeStartedAt = res.startedAt || new Date().toISOString();
    state.activeProgress = null;
    state.activityLogOpen = false;
    state.liveEvents = [];
    const refreshed = await transport.callTool('app_get_session', { session_id: s.id });
    state.activeSession = refreshed.session;
    await refreshSessions();
    paint();
    void pollActiveJob();
  } catch (err: any) {
    showToast(err?.message || String(err), true);
  }
}

function bindInputs() {
  const bindVal = (id: string, fn: (val: string) => void) => {
    const el = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;
    if (!el) return;
    el.addEventListener('input', () => fn(el.value));
  };
  bindVal('lc-search', (v) => {
    state.searchQuery = v;
    void refreshSessions().then(paint);
  });
  bindVal('lc-task-input', (v) => { state.composerTask = v; });
  bindVal('lc-explicit-files', (v) => { state.composerFiles = v; });
  bindVal('lc-spec-path', (v) => { state.composerSpec = v; });
  bindVal('lc-target-file', (v) => { state.composerTarget = v; });
  bindVal('lc-output-file', (v) => { state.composerOutput = v; });
  bindVal('lc-log-file', (v) => { state.composerLogFile = v; });
  bindVal('lc-new-plan-name', (v) => { state.newPlanName = v; });
  bindVal('lc-new-plan-phases', (v) => { state.newPlanPhases = Number.parseInt(v, 10) || 3; });
  bindVal('lc-plan-path-input', (v) => { state.planPathDraft = v; });
  bindVal('lc-folder-path-input', (v) => {
    if (state.folderModal) state.folderModal.pathDraft = v;
  });

  const folderPathEl = document.getElementById('lc-folder-path-input') as HTMLInputElement | null;
  if (folderPathEl) {
    folderPathEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void browseFolder(folderPathEl.value.trim());
      }
    });
  }

  const planPathEl = document.getElementById('lc-plan-path-input') as HTMLInputElement | null;
  if (planPathEl) {
    planPathEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void applyPickedFolder(planPathEl.value, 'plan');
      }
    });
  }

  const taskEl = document.getElementById('lc-task-input') as HTMLTextAreaElement | null;
  if (taskEl) {
    taskEl.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        void handleStartJob();
      }
    });
  }

  const verifyEl = document.getElementById('lc-verify-input') as HTMLInputElement | null;
  if (verifyEl) {
    verifyEl.addEventListener('change', () => {
      void updateActiveSettings({ verifyCmd: verifyEl.value.trim() });
    });
  }

  const bindCheck = (id: string, fn: (checked: boolean) => void) => {
    const el = document.getElementById(id) as HTMLInputElement | null;
    if (!el) return;
    el.addEventListener('change', () => fn(el.checked));
  };
  bindCheck('lc-opt-dry', (c) => { void updateActiveSettings({ dryRun: c }); });
  bindCheck('lc-opt-web', (c) => { void updateActiveSettings({ web: c }); });
  bindCheck('lc-opt-auto', (c) => { void updateActiveSettings({ autoApprove: c }); });
  bindCheck('lc-opt-continue', (c) => { void updateActiveSettings({ continueOnError: c }); });
  bindCheck('lc-opt-overwrite', (c) => { state.composerOverwrite = c; });

  const planSel = document.getElementById('lc-plan-select') as HTMLSelectElement | null;
  if (planSel) {
    planSel.addEventListener('change', () => {
      state.selectedPlanDir = planSel.value;
      state.selectedPhaseIds = [];
      state.startFromPhase = '1';
      paint();
    });
  }

  const fromSel = document.getElementById('lc-from-phase') as HTMLSelectElement | null;
  if (fromSel) {
    fromSel.addEventListener('change', () => {
      state.startFromPhase = fromSel.value || '1';
    });
  }
}

root.addEventListener('click', async (ev) => {
  const target = ev.target as HTMLElement | null;
  if (!target) return;
  if (target.closest('[data-stop]') && !target.closest('[data-action]')) return;
  const el = target.closest('[data-action]') as HTMLElement | null;
  if (!el) return;
  const action = el.dataset.action;

  try {
    if (action === 'new-session') {
      const res = await transport.callTool('app_create_session', {
        title: `Sheet ${state.sessions.length + 1}`,
        repo_dir: state.activeSession?.repoDir || state.defaultRepoDir,
      });
      state.showArchived = false;
      await refreshSessions();
      await loadSession(res.session.id);
    } else if (action === 'select-session') {
      const id = el.dataset.id!;
      await loadSession(id);
    } else if (action === 'rename-session') {
      ev.stopPropagation();
      const id = el.dataset.id!;
      const cur = state.sessions.find((s) => s.id === id);
      const next = window.prompt('New sheet name:', cur?.title || '');
      if (next && next.trim()) {
        await transport.callTool('app_update_session', { session_id: id, title: next.trim() });
        if (state.activeSession?.id === id) state.activeSession.title = next.trim();
        await refreshSessions();
        paint();
      }
    } else if (action === 'pin-session') {
      ev.stopPropagation();
      const id = el.dataset.id!;
      await transport.callTool('app_update_session', { session_id: id, pinned: el.dataset.val === '1' });
      await refreshSessions();
      paint();
    } else if (action === 'archive-session') {
      ev.stopPropagation();
      const id = el.dataset.id!;
      await transport.callTool('app_update_session', { session_id: id, archived: el.dataset.val === '1' });
      if (state.activeSession?.id === id && el.dataset.val === '1') state.activeSession = null;
      await refreshSessions();
      paint();
    } else if (action === 'delete-session') {
      ev.stopPropagation();
      const id = el.dataset.id!;
      if (!window.confirm('Delete this dialogue sheet permanently?')) return;
      await transport.callTool('app_delete_session', { session_id: id });
      if (state.activeSession?.id === id) state.activeSession = null;
      await refreshSessions();
      paint();
    } else if (action === 'tab-active') {
      state.showArchived = false;
      await refreshSessions();
      paint();
    } else if (action === 'tab-archived') {
      state.showArchived = true;
      await refreshSessions();
      paint();
    } else if (action === 'apply-repo') {
      const repoInput = document.getElementById('lc-repo-input') as HTMLInputElement | null;
      const repoDir = repoInput?.value.trim() || '';
      if (repoDir) {
        await applyPickedFolder(repoDir, 'repo');
      }
    } else if (action === 'toggle-sidebar') {
      state.sidebarOpen = !state.sidebarOpen;
      paint();
    } else if (action === 'toggle-options') {
      state.optionsOpen = !state.optionsOpen;
      paint();
    } else if (action === 'toggle-lang') {
      state.lang = state.lang === 'en' ? 'es' : 'en';
      saveLang(state.lang);
      paint();
    } else if (action === 'toggle-activity-log') {
      state.activityLogOpen = !state.activityLogOpen;
      paint();
    } else if (action === 'open-folder-picker') {
      const purpose = el.dataset.purpose === 'plan' ? 'plan' : 'repo';
      await openFolderPicker(purpose);
    } else if (action === 'close-folder-modal') {
      if (el.classList.contains('lc-modal-backdrop') && target !== el) return;
      state.folderModal = null;
      paint();
    } else if (action === 'browse-dir') {
      const dir = el.dataset.path || '';
      if (dir) await browseFolder(dir);
    } else if (action === 'browse-up') {
      if (state.folderModal?.parentDir) {
        await browseFolder(state.folderModal.parentDir);
      }
    } else if (action === 'browse-go') {
      const input = document.getElementById('lc-folder-path-input') as HTMLInputElement | null;
      const next = input?.value.trim() || state.folderModal?.pathDraft || '';
      if (next) await browseFolder(next);
    } else if (action === 'pick-folder') {
      ev.stopPropagation();
      const picked = el.dataset.path || state.folderModal?.currentDir || '';
      const purpose = state.folderModal?.purpose || 'repo';
      await applyPickedFolder(picked, purpose);
    } else if (action === 'apply-plan-path') {
      const input = document.getElementById('lc-plan-path-input') as HTMLInputElement | null;
      const raw = input?.value || state.planPathDraft;
      await applyPickedFolder(raw, 'plan');
    } else if (action === 'set-mode') {
      await updateActiveSettings({ mode: el.dataset.mode as CoderMode });
    } else if (action === 'start-job') {
      await handleStartJob();
    } else if (action === 'cancel-job') {
      await transport.callTool('app_cancel_job', { job_id: el.dataset.job! });
      showToast('Cancellation requested.');
    } else if (action === 'approve-plan') {
      await transport.callTool('app_approve_plan', { job_id: el.dataset.job!, approved: true });
      state.activeJobStatus = 'running';
      state.pendingPlan = null;
      paint();
      void pollActiveJob();
    } else if (action === 'reject-plan') {
      await transport.callTool('app_approve_plan', { job_id: el.dataset.job!, approved: false });
      state.activeJobStatus = 'cancelling';
      state.pendingPlan = null;
      paint();
      void pollActiveJob();
    } else if (action === 'rescan-plans') {
      await refreshPlans();
      paint();
    } else if (action === 'toggle-new-plan') {
      state.showNewPlanForm = !state.showNewPlanForm;
      paint();
    } else if (action === 'create-plan') {
      if (!state.newPlanName.trim()) {
        showToast('Enter a plan name first.', true);
        return;
      }
      const created = await transport.callTool('app_init_plan', {
        repo_dir: state.activeSession?.repoDir || state.defaultRepoDir,
        plan_name: state.newPlanName.trim(),
        phases_count: state.newPlanPhases || 3,
      });
      state.newPlanName = '';
      state.showNewPlanForm = false;
      state.selectedPlanDir = created.planDir;
      await refreshPlans();
      showToast(`Plan created: ${created.planName}`);
    } else if (action === 'toggle-phase') {
      const id = el.dataset.id!;
      const plan = state.plans.find((p) => p.planDir === state.selectedPlanDir);
      const allIds = (plan?.phases || []).map((p) => p.id);
      const current = state.selectedPhaseIds.length === 0 ? [...allIds] : [...state.selectedPhaseIds];
      const idx = current.indexOf(id);
      if (idx === -1) current.push(id);
      else current.splice(idx, 1);
      state.selectedPhaseIds = current;
      paint();
    } else if (action === 'open-diff') {
      if (!state.activeSession?.repoDir) return;
      const res = await transport.callTool('app_get_diff', {
        repo_dir: state.activeSession.repoDir,
        base_ref: state.activeSession.baseBranch || undefined,
      });
      state.diffModal = {
        open: true,
        title: `Git Diff — ${res.branch || 'HEAD'}`,
        diffStat: res.diffStat || '',
        diff: res.diff || '',
      };
      paint();
    } else if (action === 'close-diff') {
      state.diffModal = null;
      paint();
    } else if (action === 'open-guide') {
      state.guideModal = { open: true, tab: state.guideModal.tab || 'start' };
      paint();
    } else if (action === 'close-guide') {
      state.guideModal = { ...state.guideModal, open: false };
      paint();
    } else if (action === 'guide-tab') {
      state.guideModal = { open: true, tab: (el.dataset.tab as any) || 'start' };
      paint();
    } else if (action === 'open-models') {
      state.modelsModalOpen = true;
      paint();
    } else if (action === 'close-models') {
      state.modelsModalOpen = false;
      paint();
    } else if (action === 'save-models') {
      const codeSel = document.getElementById('lc-model-code') as HTMLSelectElement | null;
      const verifySel = document.getElementById('lc-model-verify') as HTMLSelectElement | null;
      const ctxSel = document.getElementById('lc-model-ctx') as HTMLSelectElement | null;
      const planMinSel = document.getElementById('lc-model-plan-minutes') as HTMLSelectElement | null;
      await updateActiveSettings({
        codeModel: codeSel?.value || '',
        verifyModel: verifySel?.value || '',
        numCtx: Number.parseInt(ctxSel?.value || '8192', 10) || 8192,
        planMaxMinutes: Number.parseInt(planMinSel?.value || '0', 10) || 0,
      });
      state.modelsModalOpen = false;
      showToast('Models saved for this sheet.');
    } else if (action === 'apply-suggested-models') {
      const sug = state.modelCatalog?.suggested || {};
      await updateActiveSettings({
        codeModel: sug.codeModel || '',
        verifyModel: sug.verifyModel || '',
      });
      state.modelsModalOpen = false;
      showToast(`Applied: ${sug.codeModel || 'auto'} / ${sug.verifyModel || 'auto'}`);
    } else if (action === 'toggle-tips') {
      state.showTips = !state.showTips;
      paint();
    } else if (
      action === 'quick-dry-run' ||
      action === 'quick-plan-dir' ||
      action === 'quick-tests' ||
      action === 'quick-models'
    ) {
      if (!state.activeSession) {
        const res = await transport.callTool('app_create_session', {
          title: `Sheet ${state.sessions.length + 1}`,
          repo_dir: state.defaultRepoDir,
        });
        await refreshSessions();
        await loadSession(res.session.id);
      }
      if (action === 'quick-dry-run') {
        await updateActiveSettings({ mode: 'run', dryRun: true });
      } else if (action === 'quick-plan-dir') {
        await updateActiveSettings({ mode: 'plan-dir' });
        await refreshPlans();
        paint();
      } else if (action === 'quick-tests') {
        await updateActiveSettings({ mode: 'test' });
      } else if (action === 'quick-models') {
        state.modelsModalOpen = true;
        paint();
      }
    } else if (action === 'open-link') {
      ev.preventDefault();
      await transport.openLink(el.dataset.url || '');
    } else if (action === 'open-file') {
      const file = el.dataset.file || '';
      const full = state.activeSession?.repoDir ? `${state.activeSession.repoDir}/${file}` : file;
      const ok = await transport.openFile(full);
      if (!ok) showToast(`File: ${full}`);
    } else if (action === 'escalate-to-cloud') {
      if (!state.activeSession) return;
      const msgId = el.dataset.msgId || '';
      const targetMsg =
        (msgId && state.activeSession.messages.find((m) => m.id === msgId)) ||
        [...state.activeSession.messages].reverse().find((m) => m.kind === 'report' || m.kind === 'error');
      const r = targetMsg?.payload || {};
      const branch = r.branch?.branch || state.activeSession.activeBranch || 'n/a';
      const repoDir = state.activeSession.repoDir || state.defaultRepoDir || 'n/a';
      const planDir = r.planDir || state.activeSession.planDir || state.selectedPlanDir || '';
      const results = Array.isArray(r.results) ? r.results : [];
      const donePhases = results
        .filter((ph: any) => ph.status === 'completed')
        .map((ph: any) => ph.fileName || ph.id);
      const failedPhase = results.find((ph: any) => ph.status === 'failed' || ph.status === 'partial');
      const allSteps = Array.isArray(failedPhase?.steps) ? failedPhase.steps : Array.isArray(r.steps) ? r.steps : [];
      const committedSteps = allSteps
        .filter((st: any) => st.status === 'committed')
        .map((st: any) => `#${st.id}: ${st.description || ''} (${(st.touchedFiles || []).join(', ')})`);
      const failedStep = allSteps.find((st: any) => st.status === 'rolled_back' || st.status === 'failed');

      const activePlan = state.plans.find((p) => p.planDir === planDir);
      const nextPhaseIdx = (() => {
        if (!activePlan || !failedPhase) return '';
        const idx = activePlan.phases.findIndex((p) => p.id === failedPhase.id || p.fileName === failedPhase.fileName);
        if (idx >= 0 && idx + 1 < activePlan.phases.length) {
          return String(activePlan.phases[idx + 1].index);
        }
        return '';
      })();

      const lines = [
        `Local Coder unblock request — sheet "${state.activeSession.title}"`,
        `- Repo: ${repoDir}`,
        `- Branch: ${branch}`,
        ...(planDir ? [`- Plan folder: ${planDir}`] : []),
        ...(donePhases.length > 0 ? [`- Completed phases: ${donePhases.join(', ')}`] : []),
        ...(failedPhase ? [`- Blocked phase: ${failedPhase.fileName || failedPhase.id} (${failedPhase.status})`] : []),
        ...(committedSteps.length > 0 ? [`- Already committed steps in blocked phase: ${committedSteps.join('; ')}`] : []),
        ...(failedStep
          ? [
              `- Failed step: #${failedStep.id} ${failedStep.description || ''}`.trim(),
              ...(failedStep.touchedFiles?.length ? [`- Step files: ${failedStep.touchedFiles.join(', ')}`] : []),
              `- Error: ${failedStep.error || failedPhase?.blockedReason || r.blockedReason || 'unknown error'}`,
            ]
          : [`- Error: ${failedPhase?.blockedReason || r.blockedReason || targetMsg?.text || 'unknown error'}`]),
        ...(nextPhaseIdx ? [`- Next phase after unblock: From phase ${nextPhaseIdx}`] : []),
        '',
        `Please unblock ONLY the failed step above on branch "${branch}" without redoing already-committed work, verify it compiles/passes tests, commit locally on this branch (do not push) so the working tree stays clean, and tell me which phase to resume in Local Coder.`,
      ];
      const ok = await transport.sendMessageToHost(lines.join('\n'));
      showToast(ok ? 'Sent unblock handoff to cloud chat.' : 'Not available on this surface.', !ok);
    } else if (action === 'attach-context' || action === 'send-to-host') {
      if (!state.activeSession) return;
      const isLiveJob =
        Boolean(state.activeJobId) &&
        (state.activeJobStatus === 'running' || state.activeJobStatus === 'awaiting_approval');
      let payloadData: any;
      if (isLiveJob) {
        payloadData = {
          jobId: state.activeJobId,
          status: state.activeJobStatus,
          progress: state.activeProgress,
          recentEvents: state.liveEvents.slice(-8),
        };
      } else {
        const lastMsg = [...state.activeSession.messages]
          .reverse()
          .find((m) => m.kind === 'report' || m.kind === 'error');
        payloadData = lastMsg?.payload || lastMsg?.text || 'no report yet';
      }
      const summary = `Local Coder sheet "${state.activeSession.title}" (branch: ${state.activeSession.activeBranch || 'n/a'}): ${JSON.stringify(payloadData).slice(0, 1500)}`;
      const ok =
        action === 'attach-context'
          ? await transport.updateHostContext(`Local Coder: ${state.activeSession.title}`, summary)
          : await transport.sendMessageToHost(summary);
      showToast(ok ? 'Sent to chat.' : 'Not available on this surface.', !ok);
    }
  } catch (err: any) {
    showToast(err?.message || String(err), true);
  }
});

async function bootstrap() {
  paint();
  let focusSessionId = '';
  let focusRepo = '';

  await transport.connect({
    onToolResult(data) {
      if (data?.focusSessionId) focusSessionId = data.focusSessionId;
      if (data?.repoDir) focusRepo = data.repoDir;
    },
    onJobEvent(payload) {
      if (state.activeJobId && payload?.jobId === state.activeJobId) {
        void pollActiveJob();
      }
    },
  });
  state.capabilities = transport.getCapabilities();

  const boot = await transport.callTool('app_get_bootstrap', {
    repo_dir: focusRepo || undefined,
    session_id: focusSessionId || undefined,
  });
  state.loading = false;
  state.dataDir = boot.dataDir || '';
  state.defaultRepoDir = boot.defaultRepoDir || '';
  state.recentRepos = boot.recentRepos || [];
  state.repoState = boot.repoState || null;
  state.ollama = boot.ollama || null;
  state.modelCatalog = boot.modelCatalog || null;
  state.sessions = boot.sessions || [];
  state.activeSession = boot.activeSession || null;
  state.plansBaseDir = boot.plansInfo?.baseDir || '';
  state.plans = boot.plansInfo?.plans || [];
  state.selectedPlanDir = state.activeSession?.planDir || state.plans[0]?.planDir || '';

  if (state.activeSession?.activeJob?.jobId) {
    state.activeJobId = state.activeSession.activeJob.jobId;
    state.activeJobStatus = state.activeSession.activeJob.status;
    void pollActiveJob();
  }
  paint();
}

void bootstrap().catch((err) => {
  state.loading = false;
  showToast(`Failed to start UI: ${err?.message || String(err)}`, true);
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (state.folderModal?.open) {
    state.folderModal = null;
    paint();
  } else if (state.diffModal?.open) {
    state.diffModal = null;
    paint();
  } else if (state.modelsModalOpen) {
    state.modelsModalOpen = false;
    paint();
  } else if (state.guideModal?.open) {
    state.guideModal = { ...state.guideModal, open: false };
    paint();
  }
});
