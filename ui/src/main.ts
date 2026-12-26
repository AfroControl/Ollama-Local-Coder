import { renderApp } from './render.ts';
import { createInitialState, type CoderMode } from './state.ts';
import { createTransport } from './transport.ts';

const root = document.getElementById('app')!;
const transport = createTransport();
const state = createInitialState(transport.getCapabilities());

let pollTimer: number | null = null;
let toastTimer: number | null = null;

function paint() {
  renderApp(root, state);
  bindInputs();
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
}

async function refreshSessions() {
  const res = await transport.callTool('app_list_sessions', {
    query: state.searchQuery,
    archived: state.showArchived,
  });
  state.sessions = res.sessions || [];
}

async function refreshPlans(repoDir?: string) {
  const targetRepo = repoDir || state.activeSession?.repoDir || state.defaultRepoDir;
  if (!targetRepo) return;
  const res = await transport.callTool('app_scan_plans', { repo_dir: targetRepo });
  state.plansBaseDir = res.baseDir || '';
  state.plans = res.plans || [];
  if (!state.plans.some((p) => p.planDir === state.selectedPlanDir)) {
    state.selectedPlanDir = state.activeSession?.planDir || state.plans[0]?.planDir || '';
    state.selectedPhaseIds = [];
    state.startFromPhase = '1';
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
    void pollActiveJob();
  } else {
    state.activeJobId = null;
    state.activeJobStatus = null;
    state.liveEvents = [];
    stopPolling();
  }
  if (res.session?.repoDir) {
    await refreshPlans(res.session.repoDir).catch(() => {});
  }
  paint();
}

async function pollActiveJob() {
  stopPolling();
  if (!state.activeJobId) return;
  try {
    const res = await transport.callTool('app_poll_job', {
      job_id: state.activeJobId,
      cursor: state.activeJobCursor,
    });
    const prevStatus = state.activeJobStatus;
    state.activeJobStatus = res.status;
    state.activeJobCursor = res.cursor || state.activeJobCursor;
    state.pendingPlan = res.pendingPlan || null;
    if (Array.isArray(res.events) && res.events.length > 0) {
      state.liveEvents = [...state.liveEvents, ...res.events].slice(-50);
    }

    const done = ['completed', 'partial', 'failed', 'cancelled', 'dry_run'].includes(res.status);
    if (res.status !== prevStatus || res.events?.some((e: any) => ['awaiting_approval', 'step_committed', 'phase_done', 'job_finished'].includes(e.stage))) {
      if (state.activeSession) {
        const refreshed = await transport.callTool('app_get_session', { session_id: state.activeSession.id });
        state.activeSession = refreshed.session;
        state.repoState = refreshed.repoState || state.repoState;
      }
      await refreshSessions();
    }

    if (done) {
      state.activeJobId = null;
      state.activeJobStatus = null;
      state.pendingPlan = null;
      paint();
      return;
    }
    paint();
    pollTimer = window.setTimeout(pollActiveJob, 1000);
  } catch {
    state.activeJobId = null;
    state.activeJobStatus = null;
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
      showToast('Escribe la tarea a ejecutar.', true);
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
      showToast('Selecciona una carpeta de plan.', true);
      return;
    }
    params.planDir = state.selectedPlanDir;
    params.startFromPhase = state.startFromPhase || '1';
    if (state.selectedPhaseIds.length > 0) {
      params.selectedPhases = state.selectedPhaseIds;
    }
  } else if (mode === 'test') {
    if (!state.composerTarget.trim()) {
      showToast('Indica el archivo fuente.', true);
      return;
    }
    params.targetFile = state.composerTarget.trim();
    if (state.composerOutput.trim()) params.outputFile = state.composerOutput.trim();
    params.overwrite = state.composerOverwrite;
  } else if (mode === 'fix') {
    if (!state.composerLogFile.trim()) {
      showToast('Indica la ruta del log.', true);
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
        title: `Hoja ${state.sessions.length + 1}`,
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
      const next = window.prompt('Nuevo nombre para la hoja:', cur?.title || '');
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
      if (!window.confirm('¿Eliminar esta hoja de diálogo definitivamente?')) return;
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
      if (state.activeSession && repoDir) {
        await transport.callTool('app_update_session', { session_id: state.activeSession.id, repo_dir: repoDir });
        await loadSession(state.activeSession.id);
      }
    } else if (action === 'set-mode') {
      await updateActiveSettings({ mode: el.dataset.mode as CoderMode });
    } else if (action === 'start-job') {
      await handleStartJob();
    } else if (action === 'cancel-job') {
      await transport.callTool('app_cancel_job', { job_id: el.dataset.job! });
      showToast('Cancelación solicitada.');
    } else if (action === 'approve-plan') {
      await transport.callTool('app_approve_plan', { job_id: el.dataset.job!, approved: true });
      void pollActiveJob();
    } else if (action === 'reject-plan') {
      await transport.callTool('app_approve_plan', { job_id: el.dataset.job!, approved: false });
      void pollActiveJob();
    } else if (action === 'rescan-plans') {
      await refreshPlans();
      paint();
    } else if (action === 'toggle-new-plan') {
      state.showNewPlanForm = !state.showNewPlanForm;
      paint();
    } else if (action === 'create-plan') {
      if (!state.newPlanName.trim()) {
        showToast('Escribe un nombre para el plan.', true);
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
      showToast(`Plan creado: ${created.planName}`);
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
      await updateActiveSettings({
        codeModel: codeSel?.value || '',
        verifyModel: verifySel?.value || '',
        numCtx: Number.parseInt(ctxSel?.value || '8192', 10) || 8192,
      });
      state.modelsModalOpen = false;
      showToast('Modelos guardados en esta hoja.');
    } else if (action === 'apply-suggested-models') {
      const sug = state.modelCatalog?.suggested || {};
      await updateActiveSettings({
        codeModel: sug.codeModel || '',
        verifyModel: sug.verifyModel || '',
      });
      state.modelsModalOpen = false;
      showToast(`Aplicados: ${sug.codeModel || 'auto'} / ${sug.verifyModel || 'auto'}`);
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
          title: `Hoja ${state.sessions.length + 1}`,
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
      if (!ok) showToast(`Archivo: ${full}`);
    } else if (action === 'attach-context' || action === 'send-to-host') {
      if (!state.activeSession) return;
      const lastMsg = [...state.activeSession.messages].reverse().find((m) => m.kind === 'report' || m.kind === 'error');
      const summary = `Local Coder sheet "${state.activeSession.title}" (branch: ${state.activeSession.activeBranch || 'n/a'}): ${JSON.stringify(lastMsg?.payload || lastMsg?.text || 'no report yet').slice(0, 1500)}`;
      const ok =
        action === 'attach-context'
          ? await transport.updateHostContext(`Local Coder: ${state.activeSession.title}`, summary)
          : await transport.sendMessageToHost(summary);
      showToast(ok ? 'Enviado al chat.' : 'No disponible en esta superficie.', !ok);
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
  showToast(`Error iniciando UI: ${err?.message || String(err)}`, true);
});
