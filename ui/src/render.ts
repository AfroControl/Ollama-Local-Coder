import { formatDuration, formatStageLabel, t, type UiLang } from './i18n.ts';
import type { AppState, PlanFolderInfo } from './state.ts';

function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function repoLabel(repoDir: string): string {
  if (!repoDir) return 'no repo';
  const parts = repoDir.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || repoDir;
}

function shortModelLabel(model: string): string {
  const raw = String(model || '').trim();
  if (!raw) return 'auto';
  const clean = raw.replace(/:latest$/i, '');
  const colonIdx = clean.indexOf(':');
  if (colonIdx !== -1 && colonIdx < clean.length - 1) {
    return clean.slice(colonIdx + 1).toUpperCase();
  }
  return clean.length > 14 ? `${clean.slice(0, 12)}…` : clean;
}

function formatDiffHtml(diff: string): string {
  return String(diff || '')
    .split('\n')
    .map((line) => {
      if (line.startsWith('+') && !line.startsWith('+++')) {
        return `<span class="lc-diff-add">${esc(line)}</span>`;
      }
      if (line.startsWith('-') && !line.startsWith('---')) {
        return `<span class="lc-diff-del">${esc(line)}</span>`;
      }
      return esc(line);
    })
    .join('\n');
}

function statusPill(status: string): string {
  const s = String(status || 'idle').toLowerCase();
  if (s === 'completed' || s === 'committed' || s === 'dry_run') return `<span class="lc-pill ok">${esc(s)}</span>`;
  if (s === 'running' || s === 'awaiting_approval' || s === 'partial') return `<span class="lc-pill warn">${esc(s)}</span>`;
  if (s === 'failed' || s === 'rolled_back') return `<span class="lc-pill err">${esc(s)}</span>`;
  return `<span class="lc-pill">${esc(s)}</span>`;
}

function renderSidebar(state: AppState): string {
  const items = state.sessions
    .map((s) => {
      const isActive = state.activeSession?.id === s.id;
      const badge = s.activeJob
        ? statusPill(s.activeJob.status)
        : s.lastStatus && s.lastStatus !== 'idle'
          ? statusPill(s.lastStatus)
          : '';
      return `
        <div class="lc-session-item ${isActive ? 'active' : ''}" data-action="select-session" data-id="${esc(s.id)}">
          <div class="lc-session-title">${s.pinned ? '📌 ' : ''}${esc(s.title)}</div>
          <div class="lc-session-meta">
            <span>${esc(repoLabel(s.repoDir))}${s.activeBranch ? ` · ${esc(s.activeBranch.replace(/^local-coder\//, ''))}` : ''} · ${s.messageCount || 0} msgs</span>
            ${badge}
          </div>
          <div class="lc-session-actions">
            <button class="lc-icon-btn" title="Rename" data-action="rename-session" data-id="${esc(s.id)}">✎</button>
            <button class="lc-icon-btn" title="${s.pinned ? 'Unpin' : 'Pin'}" data-action="pin-session" data-id="${esc(s.id)}" data-val="${s.pinned ? '0' : '1'}">📌</button>
            <button class="lc-icon-btn" title="${s.archived ? 'Restore' : 'Archive'}" data-action="archive-session" data-id="${esc(s.id)}" data-val="${s.archived ? '0' : '1'}">${s.archived ? '↩' : '🗄'}</button>
            <button class="lc-icon-btn" title="Delete" data-action="delete-session" data-id="${esc(s.id)}">🗑</button>
          </div>
        </div>
      `;
    })
    .join('');

  return `
    <aside class="lc-sidebar">
      <div class="lc-brand">
        <span class="lc-brand-title">Local Coder</span>
        <button class="lc-btn lc-btn-primary lc-btn-sm" title="${esc(t(state.lang, 'newSheetBtn'))}" data-action="new-session">${esc(t(state.lang, 'newSheet'))}</button>
      </div>
      <div class="lc-sidebar-controls">
        <input class="lc-input" id="lc-search" placeholder="${esc(t(state.lang, 'searchSheets'))}" value="${esc(state.searchQuery)}" />
        <div class="lc-tabs">
          <button class="lc-tab ${!state.showArchived ? 'active' : ''}" data-action="tab-active">${esc(t(state.lang, 'activeTab'))}</button>
          <button class="lc-tab ${state.showArchived ? 'active' : ''}" data-action="tab-archived">${esc(t(state.lang, 'archivedTab'))}</button>
        </div>
      </div>
      <div class="lc-session-list">
        ${items || `<div style="padding:12px;color:var(--lc-text-3);font-size:12px">${esc(t(state.lang, 'noSheets'))}</div>`}
      </div>
    </aside>
  `;
}

function renderTopbar(state: AppState): string {
  const s = state.activeSession;
  const lang = state.lang;
  const mode = s?.settings?.mode || 'run';
  const ollamaOk = Boolean(state.ollama?.ok);
  const activeCode = s?.settings?.codeModel || state.ollama?.roleModels?.code || '7B';
  const activeVerify = s?.settings?.verifyModel || state.ollama?.roleModels?.verify || '14B';
  const modelPillText = ollamaOk
    ? `${shortModelLabel(activeCode)} / ${shortModelLabel(activeVerify)}`
    : t(lang, 'offline');
  const repoDir = s?.repoDir || state.defaultRepoDir || '';
  const branchText = state.repoState?.isGitRepo
    ? `${state.repoState.branch || 'HEAD'}${state.repoState.isDirty ? '*' : ''}`
    : repoDir
      ? 'no git'
      : '';
  const branchDotClass = state.repoState?.isGitRepo
    ? state.repoState.isDirty
      ? 'warn'
      : 'ok'
    : '';
  const activeOptionsCount = [
    Boolean(s?.settings?.verifyCmd?.trim()),
    Boolean(s?.settings?.dryRun),
    Boolean(s?.settings?.web),
    Boolean(s?.settings?.autoApprove),
    mode === 'plan-dir' && Boolean(s?.settings?.continueOnError),
  ].filter(Boolean).length;

  return `
    <header class="lc-topbar">
      <div class="lc-topbar-row">
        <div class="lc-topbar-left">
          <button class="lc-icon-btn" title="${esc(t(lang, state.sidebarOpen ? 'toggleSidebarHide' : 'toggleSidebarShow'))}" data-action="toggle-sidebar">☰</button>
          <button class="lc-project-btn" title="${esc(repoDir || t(lang, 'selectProject'))}" data-action="open-folder-picker" data-purpose="repo">
            <span>📁</span>
            <span class="lc-project-name">${esc(repoDir ? repoLabel(repoDir) : t(lang, 'selectProject'))}</span>
            ${branchText ? `<span class="lc-project-branch" title="${esc(branchText)}"><span class="lc-status-dot ${branchDotClass}"></span><span class="lc-project-branch-text">${esc(branchText)}</span></span>` : ''}
          </button>
          <button class="lc-btn lc-btn-sm" title="${esc(t(lang, 'chooseProjectFolder'))}" data-action="open-folder-picker" data-purpose="repo">${esc(t(lang, 'browse'))}</button>
        </div>
        <div class="lc-topbar-right">
          <button class="lc-pill-btn ${ollamaOk ? 'ok' : 'err'}" title="${esc(t(lang, 'modelsTitle'))} (${esc(activeCode)} / ${esc(activeVerify)})" data-action="open-models">
            <span class="lc-status-dot ${ollamaOk ? 'ok' : 'err'}"></span>
            <span class="lc-pill-text">${esc(modelPillText)}</span>
          </button>
          <button class="lc-btn lc-btn-sm" title="${esc(t(lang, 'diffTitle'))}" data-action="open-diff" ${repoDir ? '' : 'disabled'}>${esc(t(lang, 'diff'))}</button>
          <button class="lc-btn lc-btn-sm" title="${esc(t(lang, 'switchLangTitle'))}" data-action="toggle-lang">${lang === 'en' ? 'ES' : 'EN'}</button>
          <button class="lc-icon-btn" title="${esc(t(lang, 'guideTitle'))}" data-action="open-guide">?</button>
        </div>
      </div>
      <div class="lc-topbar-row">
        <div class="lc-mode-bar">
          ${(['run', 'plan-dir', 'test', 'fix'] as const)
            .map((m) => {
              const label =
                m === 'run'
                  ? t(lang, 'modeRun')
                  : m === 'plan-dir'
                    ? t(lang, 'modePlanDir')
                    : m === 'test'
                      ? t(lang, 'modeTest')
                      : t(lang, 'modeFix');
              return `<button class="lc-mode-btn ${mode === m ? 'active' : ''}" data-action="set-mode" data-mode="${m}">${esc(label)}</button>`;
            })
            .join('')}
        </div>
        <button class="lc-btn lc-btn-sm ${state.optionsOpen ? 'lc-btn-active' : ''}" data-action="toggle-options">
          ⚙ ${esc(t(lang, 'options'))}${activeOptionsCount > 0 ? ` <span class="lc-count-badge">${activeOptionsCount}</span>` : ''}
        </button>
      </div>
      ${
        state.optionsOpen
          ? `<div class="lc-options-drawer">
              <input class="lc-input lc-options-verify" id="lc-verify-input" placeholder="${esc(t(lang, 'verifyCmdPlaceholder'))}" value="${esc(s?.settings?.verifyCmd || '')}" />
              <label class="lc-toggle"><input type="checkbox" id="lc-opt-dry" ${s?.settings?.dryRun ? 'checked' : ''} /> ${esc(t(lang, 'dryRun'))}</label>
              <label class="lc-toggle"><input type="checkbox" id="lc-opt-web" ${s?.settings?.web ? 'checked' : ''} /> ${esc(t(lang, 'web'))}</label>
              <label class="lc-toggle"><input type="checkbox" id="lc-opt-auto" ${s?.settings?.autoApprove ? 'checked' : ''} /> ${esc(t(lang, 'autoApprove'))}</label>
              ${mode === 'plan-dir' ? `<label class="lc-toggle"><input type="checkbox" id="lc-opt-continue" ${s?.settings?.continueOnError ? 'checked' : ''} /> ${esc(t(lang, 'continueOnError'))}</label>` : ''}
              ${state.capabilities.canUpdateModelContext && s ? `<button class="lc-btn lc-btn-sm" data-action="attach-context">${esc(t(lang, 'attach'))}</button>` : ''}
              ${state.capabilities.canMessage && s ? `<button class="lc-btn lc-btn-sm" data-action="send-to-host">${esc(t(lang, 'send'))}</button>` : ''}
            </div>`
          : ''
      }
    </header>
  `;
}

function renderStatusIcon(status: string): string {
  const s = String(status || 'pending').toLowerCase();
  if (s === 'completed' || s === 'committed' || s === 'done' || s === 'dry_run' || s === 'dry_run_ok') {
    return '<span class="lc-check-icon ok">✓</span>';
  }
  if (s === 'running' || s === 'awaiting_approval') {
    return '<span class="lc-check-icon active"><span class="lc-step-spin"></span></span>';
  }
  if (s === 'failed' || s === 'rolled_back' || s === 'cancelled') {
    return '<span class="lc-check-icon err">✕</span>';
  }
  if (s === 'partial' || s === 'warning') {
    return '<span class="lc-check-icon warn">!</span>';
  }
  if (s === 'skipped') {
    return '<span class="lc-check-icon skipped">–</span>';
  }
  return '<span class="lc-check-icon pending">○</span>';
}

function formatStepSubstage(lang: UiLang, step: any): string {
  const model = step.model ? shortModelLabel(step.model) : '';
  const attempt = step.attempt ? t(lang, 'attemptOf', { n: step.attempt }) : '';
  const escalated = step.role === 'verify' && Number(step.attempt || 0) >= 3 ? ` · ${t(lang, 'escalated14b')}` : '';
  if (step.substage === 'generate') {
    return `${t(lang, 'editing')}${model ? ` ${model}` : ''}${attempt ? ` (${attempt})` : ''}${escalated}`;
  }
  if (step.substage === 'patch') return t(lang, 'applyingPatch');
  if (step.substage === 'verify') {
    return `${t(lang, 'verifying')}${step.verifyCmd ? `: ${step.verifyCmd}` : ''}`;
  }
  if (step.substage === 'commit') return t(lang, 'committing');
  if (step.substage === 'retry') return `${t(lang, 'retrying')}${step.error ? `: ${String(step.error).slice(0, 70)}` : ''}`;
  return '';
}

function renderStepRows(steps: any[], lang: UiLang): string {
  return steps
    .map((st) => {
      const isRun = st.status === 'running';
      const isDone = st.status === 'committed' || st.status === 'dry_run_ok';
      const isErr = st.status === 'rolled_back' || st.status === 'failed';
      const cls = isRun ? 'active' : isDone ? 'done' : isErr ? 'err' : '';
      const subText = isRun ? formatStepSubstage(lang, st) : '';
      const rightMeta = st.sha
        ? `<code class="lc-sha">${esc(String(st.sha).slice(0, 7))}</code>`
        : isDone && st.touchedFiles?.length
          ? `${st.touchedFiles.length} file${st.touchedFiles.length === 1 ? '' : 's'}`
          : '';
      return `
        <div class="lc-check-item ${cls}">
          ${renderStatusIcon(st.status)}
          <div class="lc-check-body">
            <div class="lc-check-line">
              <span class="lc-check-text">${esc(st.description || `Step ${st.id}`)}</span>
              ${rightMeta ? `<span class="lc-check-meta">${rightMeta}</span>` : ''}
            </div>
            ${subText ? `<div class="lc-check-sub">${esc(subText)}</div>` : ''}
            ${isErr && st.error ? `<div class="lc-check-err">${esc(String(st.error).slice(0, 140))}</div>` : ''}
          </div>
        </div>
      `;
    })
    .join('');
}

function renderProgressChecklist(progress: any, lang: UiLang, isLive: boolean): string {
  if (!progress) return '';
  const parts: string[] = [];

  if (progress.branch) {
    parts.push(
      `<div class="lc-check-item done">
        ${renderStatusIcon('done')}
        <div class="lc-check-body">
          <div class="lc-check-line">
            <span class="lc-check-text">${esc(t(lang, 'branch'))}: <code>${esc(progress.branch)}</code></span>
          </div>
        </div>
      </div>`
    );
  }

  if (progress.mode === 'plan-dir' && Array.isArray(progress.phases) && progress.phases.length > 0) {
    for (const ph of progress.phases) {
      const isRun = ph.status === 'running';
      const isDone = ph.status === 'completed' || ph.status === 'dry_run';
      const isErr = ph.status === 'failed' || ph.status === 'cancelled';
      const cls = isRun ? 'active' : isDone ? 'done' : isErr ? 'err' : '';
      const metaParts: string[] = [];
      if (ph.durationMs) metaParts.push(formatDuration(ph.durationMs));
      else if (isRun) metaParts.push(t(lang, 'statusRunning'));
      else if (ph.status === 'pending') metaParts.push(t(lang, 'statusPending'));
      else if (ph.status === 'skipped') metaParts.push(t(lang, 'statusSkipped'));
      else if (isErr) metaParts.push(t(lang, 'statusFailed'));
      else if (ph.status === 'partial') metaParts.push(t(lang, 'statusPartial'));

      const subSteps = Array.isArray(ph.steps) && ph.steps.length > 0
        ? `<div class="lc-check-substeps">${renderStepRows(ph.steps, lang)}</div>`
        : isRun && ph.currentSubstage
          ? `<div class="lc-check-substeps"><div class="lc-check-sub">${esc(formatStageLabel(lang, ph.currentSubstage, progress.currentDetail))}</div></div>`
          : '';

      parts.push(
        `<div class="lc-check-item ${cls}">
          ${renderStatusIcon(ph.status)}
          <div class="lc-check-body">
            <div class="lc-check-line">
              <span class="lc-check-text"><strong>${esc(t(lang, 'phaseLabel', { n: ph.index }))}</strong> · ${esc(ph.fileName)}${ph.task ? ` <span class="lc-check-muted">— ${esc(ph.task)}</span>` : ''}</span>
              <span class="lc-check-meta">${esc(metaParts.join(' · '))}</span>
            </div>
            ${ph.error ? `<div class="lc-check-err">${esc(ph.error)}</div>` : ''}
            ${subSteps}
          </div>
        </div>`
      );
    }
  } else {
    const prep = progress.prep || {};
    const prepItems = [
      { key: 'discover', label: t(lang, 'repoMap'), status: prep.discover || 'pending' },
      ...(prep.web && prep.web !== 'skipped'
        ? [{ key: 'web', label: t(lang, 'webResearch'), status: prep.web }]
        : []),
      { key: 'extract', label: t(lang, 'contextExtract'), status: prep.extract || 'pending' },
      { key: 'plan', label: t(lang, 'plan14b'), status: prep.plan || 'pending' },
    ];
    parts.push(
      `<div class="lc-prep-bar">
        ${prepItems
          .map(
            (it) => `<span class="lc-prep-chip ${it.status === 'done' ? 'done' : it.status === 'running' || it.status === 'awaiting_approval' ? 'active' : ''}">
              ${it.status === 'running' || it.status === 'awaiting_approval' ? '<span class="lc-step-spin"></span>' : it.status === 'done' ? '✓' : '○'}
              ${esc(it.label)}
            </span>`
          )
          .join('')}
      </div>`
    );
    if (Array.isArray(progress.steps) && progress.steps.length > 0) {
      parts.push(renderStepRows(progress.steps, lang));
    }
  }

  const rev = progress.review || {};
  if (rev.status && (rev.status !== 'skipped' || isLive)) {
    const revCls = rev.status === 'running' ? 'active' : rev.status === 'done' ? 'done' : rev.status === 'warning' ? 'warn' : '';
    const revMeta = rev.risk
      ? `<span class="lc-pill ${rev.risk === 'high' ? 'err' : rev.risk === 'medium' ? 'warn' : 'ok'}">${esc(rev.risk)}</span>`
      : rev.status === 'running'
        ? esc(t(lang, 'statusRunning'))
        : rev.status === 'skipped'
          ? esc(t(lang, 'statusSkipped'))
          : esc(t(lang, 'statusPending'));
    parts.push(
      `<div class="lc-check-item ${revCls}">
        ${renderStatusIcon(rev.status)}
        <div class="lc-check-body">
          <div class="lc-check-line">
            <span class="lc-check-text">${esc(t(lang, 'finalReview'))}</span>
            <span class="lc-check-meta">${revMeta}</span>
          </div>
          ${rev.error ? `<div class="lc-check-err">${esc(rev.error)}</div>` : ''}
        </div>
      </div>`
    );
  }

  return `<div class="lc-checklist">${parts.join('')}</div>`;
}

function summarizeProgressCounts(progress: any, lang: UiLang): string {
  if (!progress) return '';
  if (progress.mode === 'plan-dir' && Array.isArray(progress.phases) && progress.phases.length > 0) {
    const done = progress.phases.filter((p: any) => p.status === 'completed' || p.status === 'dry_run').length;
    return t(lang, 'phasesCompleted', { done, total: progress.phases.length });
  }
  if (Array.isArray(progress.steps) && progress.steps.length > 0) {
    const done = progress.steps.filter((s: any) => s.status === 'committed' || s.status === 'dry_run_ok').length;
    return t(lang, 'stepsCompleted', { done, total: progress.steps.length });
  }
  return '';
}

function renderLiveProgressCard(state: AppState): string {
  if (!state.activeJobId) return '';
  const lang = state.lang;
  const progress = state.activeProgress;
  const status = state.activeJobStatus || 'running';
  const isAwaiting = status === 'awaiting_approval';
  const startedIso = progress?.startedAt || state.activeStartedAt;
  const elapsedMs = startedIso ? Math.max(0, Date.now() - Date.parse(startedIso)) : 0;

  let headTitle = t(lang, 'working');
  if (isAwaiting) headTitle = t(lang, 'awaitingApproval');
  else if (status === 'cancelling') headTitle = t(lang, 'cancelling');
  else if (progress?.mode === 'plan-dir' && progress?.phases?.length) {
    const activePhase = progress.phases.find((p: any) => p.status === 'running');
    if (activePhase) {
      headTitle = `${t(lang, 'working')} · ${t(lang, 'phaseOf', { cur: activePhase.index, total: progress.phases.length })}`;
    }
  }

  const stageLine = progress?.currentStage
    ? formatStageLabel(lang, progress.currentStage, progress.currentDetail || {})
    : formatStageLabel(lang, state.liveEvents[state.liveEvents.length - 1]?.stage || 'job_started', {});

  const activity = Array.isArray(progress?.activity) ? progress.activity : [];
  const totalEvents = progress?.totalEvents || activity.length;

  const activityHtml =
    state.activityLogOpen && activity.length > 0
      ? `<div class="lc-activity-log">
          ${[...activity]
            .reverse()
            .map((a: any) => {
              const time = a.ts ? new Date(a.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
              return `<div class="lc-activity-row">
                <span class="lc-activity-time">${esc(time)}</span>
                <span class="lc-activity-stage">${esc(formatStageLabel(lang, a.stage, a))}</span>
                ${a.error ? `<span class="lc-activity-err">${esc(a.error)}</span>` : ''}
              </div>`;
            })
            .join('')}
        </div>`
      : '';

  const awaitingBar = isAwaiting
    ? `<div class="lc-await-actions">
        <div class="lc-await-text">${esc(state.pendingPlan?.summary || t(lang, 'approvalPrompt'))}</div>
        <div class="lc-row" style="gap:8px">
          <button class="lc-btn lc-btn-ok" data-action="approve-plan" data-job="${esc(state.activeJobId)}">${esc(t(lang, 'approveBranch'))}</button>
          <button class="lc-btn lc-btn-danger" data-action="reject-plan" data-job="${esc(state.activeJobId)}">${esc(t(lang, 'cancel'))}</button>
        </div>
      </div>`
    : '';

  return `
    <div class="lc-live-card ${isAwaiting ? 'awaiting' : ''}">
      <div class="lc-live-head">
        <div class="lc-live-title-group">
          ${isAwaiting ? '<span class="lc-await-icon">⏸</span>' : '<span class="lc-spinner"></span>'}
          <strong class="lc-live-title">${esc(headTitle)}</strong>
          <span class="lc-live-timer" id="lc-live-timer">${esc(formatDuration(elapsedMs))}</span>
        </div>
        <div class="lc-row" style="gap:8px">
          ${
            isAwaiting
              ? `<span class="lc-pill warn">${esc(t(lang, 'actionRequired'))}</span>`
              : `<span class="lc-pulse-badge"><span class="lc-pulse-dot"></span>${esc(t(lang, 'activeBadge'))}</span>
                 <button class="lc-btn lc-btn-danger lc-btn-sm" data-action="cancel-job" data-job="${esc(state.activeJobId)}">${esc(t(lang, 'cancel'))}</button>`
          }
        </div>
      </div>
      <div class="lc-live-sub">${esc(stageLine)}</div>
      ${awaitingBar}
      ${progress ? renderProgressChecklist(progress, lang, true) : ''}
      ${
        totalEvents > 0
          ? `<button class="lc-activity-toggle" data-action="toggle-activity-log">
              ${state.activityLogOpen ? '▾' : '▸'} ${esc(state.activityLogOpen ? t(lang, 'hideActivity') : t(lang, 'detailedActivity', { n: totalEvents }))}
            </button>${activityHtml}`
          : ''
      }
    </div>
  `;
}

function renderMessage(msg: any, state: AppState): string {
  const ts = msg.ts ? new Date(msg.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  if (msg.kind === 'prompt') {
    return `
      <div class="lc-msg user">
        <div class="lc-msg-header"><strong>You</strong><span>${esc(ts)}</span></div>
        <div>${esc(msg.text || '')}</div>
      </div>
    `;
  }

  if (msg.kind === 'plan') {
    const p = msg.payload || {};
    const stepsHtml = (p.steps || [])
      .map(
        (st: any) =>
          `<li><strong>[${esc(st.action || 'edit')}]</strong> ${esc(st.description)} <span style="color:var(--lc-text-2)">(${esc((st.files || []).join(', '))})</span></li>`
      )
      .join('');
    const isPending = p.approval === 'pending' && state.activeJobStatus === 'awaiting_approval';
    return `
      <div class="lc-msg plan">
        <div class="lc-msg-header"><strong>${esc(t(state.lang, 'proposedPlan'))}</strong>${statusPill(p.approval || 'pending')}</div>
        <div>${esc(p.summary || '')}</div>
        ${p.verify_command ? `<div style="font-size:11.5px;margin-top:4px"><strong>Verify:</strong> <code>${esc(p.verify_command)}</code></div>` : ''}
        <ol class="lc-plan-steps">${stepsHtml}</ol>
        ${
          isPending
            ? `<div class="lc-row">
                <button class="lc-btn lc-btn-ok" data-action="approve-plan" data-job="${esc(p.jobId || state.activeJobId)}">${esc(t(state.lang, 'approveBranch'))}</button>
                <button class="lc-btn lc-btn-danger" data-action="reject-plan" data-job="${esc(p.jobId || state.activeJobId)}">${esc(t(state.lang, 'cancel'))}</button>
              </div>`
            : ''
        }
      </div>
    `;
  }

  if (msg.kind === 'web_research') {
    const sources = (msg.payload?.sources || [])
      .map((u: string) => `<a href="#" data-action="open-link" data-url="${esc(u)}" style="color:var(--lc-accent-text)">${esc(u)}</a>`)
      .join('<br/>');
    return `
      <div class="lc-msg">
        <div class="lc-msg-header"><strong>Web Research (${esc(msg.payload?.provider || 'web')})</strong><span>${esc(ts)}</span></div>
        <div style="font-size:11.5px">${sources || 'No sources returned'}</div>
      </div>
    `;
  }

  if (msg.kind === 'step_event') {
    const ev = msg.payload || {};
    return `
      <div class="lc-msg">
        <div class="lc-msg-header"><strong>${esc(ev.stage)}</strong><span>${esc(ev.model || '')} ${esc(ts)}</span></div>
        <div>${esc(ev.phaseId ? `${ev.phaseId}: ` : '')}${esc(ev.sha ? `commit ${String(ev.sha).slice(0, 8)}` : ev.error || ev.status || '')}</div>
        ${
          Array.isArray(ev.touchedFiles) && ev.touchedFiles.length > 0 && state.capabilities.canOpenAuxFile
            ? `<div class="lc-row" style="margin-top:6px">${ev.touchedFiles
                .map((f: string) => `<button class="lc-btn lc-btn-sm" data-action="open-file" data-file="${esc(f)}">Open ${esc(f)}</button>`)
                .join('')}</div>`
            : ''
        }
      </div>
    `;
  }

  if (msg.kind === 'report') {
    const r = msg.payload || {};
    const risk = r.review?.llm_review?.risk_level;
    const progSummary = r.progress ? summarizeProgressCounts(r.progress, state.lang) : '';
    const progDur = r.durationMs ? formatDuration(r.durationMs) : '';
    const collapsedProgress = r.progress
      ? `<details class="lc-progress-details">
          <summary>${esc(t(state.lang, 'executionProgress'))}${progSummary ? ` · ${esc(progSummary)}` : ''}${progDur ? ` · ${esc(progDur)}` : ''}</summary>
          ${renderProgressChecklist(r.progress, state.lang, false)}
        </details>`
      : '';
    const unblockAction =
      (r.status === 'failed' || r.status === 'partial') && state.capabilities.canMessage
        ? `<div class="lc-row" style="margin-top:8px;align-items:center;gap:8px">
            <button class="lc-btn lc-btn-primary lc-btn-sm" data-action="escalate-to-cloud" data-msg-id="${esc(msg.id || '')}">☁ Unblock in Cloud</button>
            <span style="font-size:11px;color:var(--lc-text-3)">Sends the failed phase/step to chat so the cloud agent fixes just the blocker and Local Coder resumes.</span>
          </div>`
        : '';
    return `
      <div class="lc-msg">
        <div class="lc-msg-header"><strong>${esc(t(state.lang, 'result'))} (${esc(r.mode || 'run')})</strong>${statusPill(r.status || 'completed')}</div>
        ${r.branch?.branch ? `<div style="font-size:12px">${esc(t(state.lang, 'branch'))}: <code>${esc(r.branch.branch)}</code></div>` : ''}
        ${r.blockedReason ? `<div style="color:var(--lc-err);margin-top:4px">${esc(r.blockedReason)}</div>` : ''}
        ${risk ? `<div style="margin-top:6px"><strong>14B Review:</strong> ${statusPill(risk)} ${esc(r.review.llm_review.summary || '')}</div>` : ''}
        ${collapsedProgress}
        ${unblockAction}
        ${r.diffStat ? `<pre class="lc-pre">${esc(r.diffStat)}</pre>` : ''}
      </div>
    `;
  }

  if (msg.kind === 'error') {
    const p = msg.payload?.progress;
    const progSummary = p ? summarizeProgressCounts(p, state.lang) : '';
    const collapsedProgress = p
      ? `<details class="lc-progress-details">
          <summary>${esc(t(state.lang, 'executionProgress'))}${progSummary ? ` · ${esc(progSummary)}` : ''}</summary>
          ${renderProgressChecklist(p, state.lang, false)}
        </details>`
      : '';
    const unblockAction = state.capabilities.canMessage
      ? `<div class="lc-row" style="margin-top:8px;align-items:center;gap:8px">
          <button class="lc-btn lc-btn-primary lc-btn-sm" data-action="escalate-to-cloud" data-msg-id="${esc(msg.id || '')}">☁ Unblock in Cloud</button>
          <span style="font-size:11px;color:var(--lc-text-3)">Sends this error to chat so the cloud agent fixes just the blocker and Local Coder resumes.</span>
        </div>`
      : '';
    return `
      <div class="lc-msg error">
        <div class="lc-msg-header"><strong>${esc(t(state.lang, 'error'))}</strong><span>${esc(ts)}</span></div>
        <div>${esc(msg.text || '')}</div>
        ${collapsedProgress}
        ${unblockAction}
      </div>
    `;
  }

  return `
    <div class="lc-msg">
      <div class="lc-msg-header"><strong>${esc(msg.role)}</strong><span>${esc(ts)}</span></div>
      <div>${esc(msg.text || '')}</div>
    </div>
  `;
}

function renderEmptySuggestions(lang: UiLang): string {
  return `
    <div class="lc-quick-pills">
      <button class="lc-btn" data-action="open-folder-picker" data-purpose="plan">📂 ${esc(t(lang, 'browsePlanFolder'))}</button>
      <button class="lc-btn" data-action="quick-dry-run">${esc(t(lang, 'quickDryRun'))}</button>
      <button class="lc-btn" data-action="quick-models">⚙ ${esc(t(lang, 'quickModels'))}</button>
    </div>
  `;
}

function renderTimeline(state: AppState): string {
  const s = state.activeSession;
  if (!s) {
    return `
      <div class="lc-timeline">
        <div class="lc-empty">
          <h3>Local Coder</h3>
          <p>${esc(t(state.lang, 'emptyWelcomeSub'))}</p>
          ${renderEmptySuggestions(state.lang)}
          <div class="lc-row" style="justify-content:center;margin-top:12px">
            <button class="lc-btn lc-btn-primary" data-action="new-session">${esc(t(state.lang, 'newSheetBtn'))}</button>
          </div>
        </div>
      </div>
    `;
  }

  const msgs = (s.messages || []).map((m) => renderMessage(m, state)).join('');
  const liveCard = renderLiveProgressCard(state);

  return `
    <div class="lc-timeline" id="lc-timeline">
      ${
        msgs ||
        `<div class="lc-empty">
          <p>${esc(t(state.lang, 'emptySheetPrompt'))}</p>
          ${renderEmptySuggestions(state.lang)}
        </div>`
      }
      ${liveCard}
    </div>
  `;
}

function renderModeTip(state: AppState, mode: string): string {
  if (!state.showTips) return '';
  const tips: Record<string, string> = {
    run: 'Tip (Run): works best on 1–3 files with a clear Verify cmd. Try Dry Run first to preview the plan.',
    'plan-dir': 'Tip (Plan Dir): split large plans into N short .md files (<=120 lines) inside local-plans/. Use "From phase N" to resume.',
    test: 'Tip (Tests): leave output empty to use the standard test path convention. Add Verify cmd for auto-fix retries.',
    fix: 'Tip (Fix Log): enable the Web toggle above for unfamiliar library errors (requires TAVILY_API_KEY or BRAVE_API_KEY).',
  };
  return `
    <div class="lc-tip-box">
      <span>💡 ${esc(tips[mode] || tips.run)}</span>
      <button class="lc-icon-btn" title="Hide tips" data-action="toggle-tips">Hide</button>
    </div>
  `;
}

function getSelectedPlan(state: AppState): PlanFolderInfo | null {
  return state.plans.find((p) => p.planDir === state.selectedPlanDir) || state.plans[0] || null;
}

function renderComposer(state: AppState): string {
  const s = state.activeSession;
  if (!s) return '';
  const mode = s.settings?.mode || 'run';
  const busy = Boolean(state.activeJobId);

  if (mode === 'plan-dir') {
    const newPlanForm = state.showNewPlanForm
      ? `<div class="lc-row">
          <input class="lc-input lc-row-grow" id="lc-new-plan-name" placeholder="${esc(t(state.lang, 'planNamePlaceholder'))}" value="${esc(state.newPlanName)}" />
          <input class="lc-input" style="max-width:90px" type="number" min="1" max="20" id="lc-new-plan-phases" value="${state.newPlanPhases}" />
          <button class="lc-btn lc-btn-ok lc-btn-sm" data-action="create-plan">${esc(t(state.lang, 'create'))}</button>
        </div>`
      : '';

    if (state.plans.length === 0) {
      return `
        <div class="lc-composer">
          ${renderModeTip(state, mode)}
          <div class="lc-plan-empty">
            <div class="lc-plan-empty-title">${esc(t(state.lang, 'selectPlanTitle'))}</div>
            <div class="lc-plan-empty-sub">${esc(t(state.lang, 'selectPlanSub'))}</div>
            <div class="lc-row">
              <button class="lc-btn lc-btn-primary" data-action="open-folder-picker" data-purpose="plan">📂 ${esc(t(state.lang, 'browseFolder'))}</button>
              <button class="lc-btn lc-btn-sm" data-action="toggle-new-plan">${esc(t(state.lang, 'newPlan'))}</button>
            </div>
            ${newPlanForm}
            <div class="lc-row">
              <input class="lc-input lc-row-grow" id="lc-plan-path-input" placeholder="${esc(t(state.lang, 'pastePlanPlaceholder'))}" value="${esc(state.planPathDraft)}" />
              <button class="lc-btn lc-btn-sm" data-action="apply-plan-path">${esc(t(state.lang, 'load'))}</button>
            </div>
          </div>
        </div>
      `;
    }

    const selectedPlan = getSelectedPlan(state);
    const allPhases = selectedPlan?.phases || [];
    const completedPhases = allPhases.filter((ph) => ph.completed);
    const pendingPhases = allPhases.filter((ph) => !ph.completed);
    const isEs = state.lang === 'es';
    const planOptions = state.plans
      .map(
        (p) =>
          `<option value="${esc(p.planDir)}" ${selectedPlan?.planDir === p.planDir ? 'selected' : ''}>${esc(p.planName)} (${p.completedCount ? `${p.completedCount}/${p.phaseCount} done` : `${p.phaseCount} phases`})</option>`
      )
      .join('');
    const phaseRows = allPhases
      .map((ph) => {
        if (ph.completed) {
          const sourceLabel = ph.completedBy === 'git' ? 'git' : ph.completedBy === 'session' ? 'session' : 'detected';
          return `
            <label class="lc-phase-row completed" title="${esc(isEs ? `Completada (${sourceLabel}) — bloqueada para no repetirla` : `Completed (${sourceLabel}) — locked`)}">
              <input type="checkbox" checked disabled />
              <div>
                <strong>${ph.index}. ${esc(ph.fileName)}</strong><span class="lc-phase-done-badge">✓ ${esc(isEs ? 'Hecha' : 'Done')}</span> — ${esc(ph.task)}
                ${ph.files?.length ? `<div style="color:var(--lc-text-3);font-size:11px">${esc(ph.files.join(', '))}</div>` : ''}
              </div>
            </label>
          `;
        }
        const checked =
          state.selectedPhaseIds.length === 0 || state.selectedPhaseIds.includes(ph.id);
        return `
          <label class="lc-phase-row">
            <input type="checkbox" data-action="toggle-phase" data-id="${esc(ph.id)}" ${checked ? 'checked' : ''} />
            <div>
              <strong>${ph.index}. ${esc(ph.fileName)}</strong> — ${esc(ph.task)}
              ${ph.files?.length ? `<div style="color:var(--lc-text-3);font-size:11px">${esc(ph.files.join(', '))}</div>` : ''}
            </div>
          </label>
        `;
      })
      .join('');
    const fromOptions = allPhases
      .map((ph) =>
        ph.completed
          ? `<option value="${ph.index}" disabled>✓ ${esc(t(state.lang, 'fromPhase', { n: ph.index }))} · ${esc(ph.id.slice(0, 24))} (${isEs ? 'hecha' : 'done'})</option>`
          : `<option value="${ph.index}" ${state.startFromPhase === String(ph.index) ? 'selected' : ''}>${esc(t(state.lang, 'fromPhase', { n: ph.index }))} · ${esc(ph.id.slice(0, 28))}</option>`
      )
      .join('');
    const selectedPendingCount =
      state.selectedPhaseIds.length === 0
        ? pendingPhases.length
        : pendingPhases.filter((p) => state.selectedPhaseIds.includes(p.id)).length;
    const countLabel = completedPhases.length > 0
      ? `${selectedPendingCount}/${pendingPhases.length} ${isEs ? 'pendientes' : 'pending'} · ${completedPhases.length} ${isEs ? 'hechas' : 'done'}`
      : `${selectedPendingCount}/${allPhases.length}`;
    const phasePickerBar = selectedPlan
      ? `<div class="lc-plan-picker-bar">
          <button type="button" class="lc-plan-toggle" data-action="toggle-phase-collapse" title="Collapse or show the phase checklist">
            ${state.phaseListMode === 'collapsed' ? '▸' : '▾'} ${esc(isEs ? 'Fases' : 'Phases')} (${esc(countLabel)})
          </button>
          <div style="display:flex;align-items:center;gap:4px">
            ${state.selectedPhaseIds.length > 0 && pendingPhases.length > 0 ? `<button type="button" class="lc-plan-toggle" data-action="select-all-phases" title="${esc(isEs ? 'Marcar todas las pendientes' : 'Check all pending phases')}">${esc(isEs ? 'Todas' : 'All')}</button>` : ''}
            ${state.phaseListMode !== 'collapsed' ? `<button type="button" class="lc-plan-toggle" data-action="toggle-phase-expand" title="Expand or compact phase list">${state.phaseListMode === 'expanded' ? '⤡ Compact' : '⤢ Expand'}</button>` : ''}
          </div>
        </div>`
      : '';
    const phasePickerBody =
      selectedPlan && state.phaseListMode !== 'collapsed'
        ? `<div class="lc-plan-picker ${state.phaseListMode === 'expanded' ? 'expanded' : ''}">${phaseRows}</div>`
        : '';
    const allDone = Boolean(selectedPlan) && pendingPhases.length === 0;

    return `
      <div class="lc-composer">
        ${renderModeTip(state, mode)}
        <div class="lc-row">
          <select class="lc-select lc-row-grow" id="lc-plan-select">${planOptions}</select>
          <button class="lc-btn lc-btn-sm" data-action="open-folder-picker" data-purpose="plan">${esc(t(state.lang, 'browse'))}</button>
          <button class="lc-icon-btn" title="Rescan plan folder" data-action="rescan-plans">↻</button>
          <button class="lc-icon-btn" title="${esc(t(state.lang, 'newPlan'))}" data-action="toggle-new-plan">+</button>
        </div>
        ${selectedPlan ? `<div class="lc-plan-path-caption" title="${esc(selectedPlan.planDir)}">${esc(selectedPlan.planDir)}</div>` : ''}
        ${newPlanForm}
        ${phasePickerBar}
        ${phasePickerBody}
        <div class="lc-row" style="justify-content:space-between;gap:8px">
          <select class="lc-select" style="width:auto;min-width:160px;max-width:65%" id="lc-from-phase" title="Resume shortcut: skips phases before the selected phase and runs from here onward (combines with checked boxes).">${fromOptions || `<option value="1">${esc(t(state.lang, 'fromPhase', { n: 1 }))}</option>`}</select>
          <button class="lc-btn lc-btn-primary" data-action="start-job" ${busy || !selectedPlan || allDone ? 'disabled' : ''} ${allDone ? `title="${esc(isEs ? 'Todas las fases completadas' : 'All phases completed')}"` : ''}>${esc(t(state.lang, 'runPlan'))}</button>
        </div>
      </div>
    `;
  }

  if (mode === 'test') {
    return `
      <div class="lc-composer">
        ${renderModeTip(state, mode)}
        <div class="lc-row">
          <input class="lc-input lc-row-grow" id="lc-target-file" placeholder="${esc(t(state.lang, 'sourceFilePlaceholder'))}" value="${esc(state.composerTarget)}" />
          <input class="lc-input" style="max-width:240px" id="lc-output-file" placeholder="${esc(t(state.lang, 'optionalOutputPlaceholder'))}" value="${esc(state.composerOutput)}" />
          <label class="lc-toggle"><input type="checkbox" id="lc-opt-overwrite" ${state.composerOverwrite ? 'checked' : ''} /> ${esc(t(state.lang, 'overwrite'))}</label>
          <button class="lc-btn lc-btn-primary" data-action="start-job" ${busy ? 'disabled' : ''}>${esc(t(state.lang, 'generateTests'))}</button>
        </div>
      </div>
    `;
  }

  if (mode === 'fix') {
    return `
      <div class="lc-composer">
        ${renderModeTip(state, mode)}
        <div class="lc-row">
          <input class="lc-input lc-row-grow" id="lc-log-file" placeholder="${esc(t(state.lang, 'logFilePlaceholder'))}" value="${esc(state.composerLogFile)}" />
          <button class="lc-btn lc-btn-primary" data-action="start-job" ${busy ? 'disabled' : ''}>${esc(t(state.lang, 'diagnoseFix'))}</button>
        </div>
      </div>
    `;
  }

  return `
    <div class="lc-composer">
      ${renderModeTip(state, mode)}
      <div class="lc-row">
        <input class="lc-input lc-row-grow" id="lc-explicit-files" placeholder="${esc(t(state.lang, 'explicitFilesPlaceholder'))}" value="${esc(state.composerFiles)}" />
        <input class="lc-input" style="max-width:240px" id="lc-spec-path" placeholder="${esc(t(state.lang, 'optionalSpecPlaceholder'))}" value="${esc(state.composerSpec)}" />
      </div>
      <div class="lc-row">
        <textarea class="lc-textarea lc-row-grow" rows="2" id="lc-task-input" placeholder="${esc(t(state.lang, 'taskPlaceholder'))}">${esc(state.composerTask)}</textarea>
        <button class="lc-btn lc-btn-primary" data-action="start-job" ${busy ? 'disabled' : ''}>${esc(t(state.lang, 'run'))}</button>
      </div>
    </div>
  `;
}

function renderDiffModal(state: AppState): string {
  if (!state.diffModal?.open) return '';
  return `
    <div class="lc-modal-backdrop" data-action="close-diff">
      <div class="lc-modal" data-stop="1">
        <div class="lc-modal-head">
          <strong>${esc(state.diffModal.title)}</strong>
          <button class="lc-btn lc-btn-sm" data-action="close-diff">Close</button>
        </div>
        <div class="lc-modal-body">
          ${state.diffModal.diffStat ? `<pre class="lc-pre">${esc(state.diffModal.diffStat)}</pre>` : ''}
          <pre class="lc-pre">${state.diffModal.diff ? formatDiffHtml(state.diffModal.diff) : 'No changes.'}</pre>
        </div>
      </div>
    </div>
  `;
}

function renderGuideModal(state: AppState): string {
  if (!state.guideModal?.open) return '';
  const tab = state.guideModal.tab || 'start';
  const tiers = state.modelCatalog?.hardwareTiers || [];
  let body = '';

  if (tab === 'start') {
    body = `
      <p><strong>Local Coder</strong> gives you persistent local dialogue sheets (<strong>0 cloud tokens</strong>), saved in <code>~/.local/share/ollama-local-coder/sessions/</code> and shared with <code>local-coder ui</code> (Android Studio / browser).</p>
      <ol style="padding-left:18px;line-height:1.6">
        <li><strong>Sheets (left):</strong> keep 1 sheet per feature, bug, or plan. Rename, pin, archive, or search anytime.</li>
        <li><strong>Repo + Load:</strong> point to a Git repository. Dirty trees are safely blocked from editing.</li>
        <li><strong>Verify cmd:</strong> set your check command (e.g. <code>node --test</code> or <code>./gradlew test</code>). Failed steps roll back after 3 attempts.</li>
        <li><strong>Dry Run:</strong> preview plan and patches without creating a branch or editing disk.</li>
        <li><strong>Approve plan:</strong> the architect model proposes steps; click <em>Approve &amp; Create Branch</em> or <em>Cancel</em>.</li>
        <li><strong>View Diff:</strong> inspect changes on the <code>local-coder/*</code> branch. Never touches <code>main</code> or pushes automatically.</li>
      </ol>
      <div class="lc-tip-box" style="margin-top:12px;align-items:flex-start;flex-direction:column;gap:5px">
        <strong>🎨 Optional: watch agents live with Pixel Agents</strong>
        <span><strong>Where to find it:</strong> install the <strong>Pixel Agents</strong> extension from VS Code / Open VSX Marketplace (<a href="#" data-action="open-link" data-url="https://github.com/pablodelucca/pixel-agents" style="color:var(--lc-accent-text)">github.com/pablodelucca/pixel-agents</a>).</span>
        <span><strong>Setup required:</strong> 2 quick steps — (1) open the Pixel Agents panel, enable <em>Watch All Sessions</em>, and disable <em>Ghost Headless Agents</em> in its settings; (2) set <code>"OLLAMA_PIXEL_AGENTS": "true"</code> in your <code>ollama-local-mcp</code> <code>mcp_config.json</code>. Local model avatars (<code>🟢</code>) animate live (and cloud avatars <code>🔵</code> appear when hooks are enabled).</span>
      </div>
      <div class="lc-tip-box" style="margin-top:8px;justify-content:flex-start;flex-wrap:wrap;gap:6px">
        <span>⭐ Star, follow updates, or open PRs at</span>
        <a href="#" data-action="open-link" data-url="https://github.com/AfroControl/Ollama-Local-Coder" style="color:var(--lc-accent-text);font-weight:600">github.com/AfroControl/Ollama-Local-Coder ↗</a>
      </div>
    `;
  } else if (tab === 'modes') {
    body = `
      <table class="lc-table">
        <thead><tr><th>Mode</th><th>Best for</th><th>Pipeline</th></tr></thead>
        <tbody>
          <tr><td><strong>Run</strong></td><td>Scoped 1–3 file tasks</td><td>Discover → Extract → Plan → Approve → SEARCH/REPLACE → Verify → Final review.</td></tr>
          <tr><td><strong>Plan Dir</strong></td><td>Larger plans split into N <code>.md</code> phases</td><td>Scans <code>local-plans/&lt;Name&gt;/</code> (and legacy <code>planes ollama local/</code>). Pick phases or resume from phase X on one branch.</td></tr>
          <tr><td><strong>Tests (14B)</strong></td><td>Unit test coverage</td><td>Uses your architect model to draft tests and auto-fix up to 2 attempts with Verify cmd.</td></tr>
          <tr><td><strong>Fix Log</strong></td><td>Crashes or build errors</td><td>Summarizes the <code>.log</code>, locates files/lines, patches, and re-verifies. Combine with <code>Web</code> for online lookup.</td></tr>
        </tbody>
      </table>
    `;
  } else if (tab === 'cloud') {
    body = `
      <p>Pair a cloud planner (Gemini / Claude) with local execution at zero cloud cost:</p>
      <ol style="padding-left:18px;line-height:1.6">
        <li>Design the architecture in your Gemini/Claude chat.</li>
        <li>Ask: <em>"Export this plan as N phases for Local Coder using coder_export_plan_folder"</em>.</li>
        <li>Open <strong>Local Coder</strong> → <strong>Plan Dir</strong> → click <strong>Refresh</strong> → select the plan and run.</li>
        <li>If a step blocks in <code>aux_pane</code>, click <strong>Attach to chat</strong> to unblock just that step with the cloud model.</li>
      </ol>
    `;
  } else {
    const tierRows = tiers
      .map(
        (t: any) =>
          `<tr><td><strong>${esc(t.label)}</strong></td><td>${esc(t.editor)}</td><td>${esc(t.architect)}</td><td><code>${esc(t.numCtx)}</code></td><td>${esc(t.notes)}</td></tr>`
      )
      .join('');
    body = `
      <p><strong>Works with any Ollama models you install</strong> — not locked to one laptop. Click <strong>⚙ Models</strong> above to detect yours and assign roles.</p>
      <table class="lc-table">
        <thead><tr><th>Hardware</th><th>Fast Editor</th><th>Architect / Reviewer</th><th>num_ctx</th><th>Notes</th></tr></thead>
        <tbody>${tierRows}</tbody>
      </table>
      <div class="lc-tip-box" style="margin-top:12px;align-items:flex-start;flex-direction:column;gap:5px">
        <strong>🔌 Using non-Ollama local models (LM Studio, llama.cpp, vLLM)?</strong>
        <span>Today <code>ollama-local-coder</code> / <code>ollama-local-mcp</code> use the native Ollama HTTP API (<code>/api/generate</code>, <code>/api/tags</code>, <code>/api/embed</code>), so OpenAI-only <code>/v1</code> servers do not connect directly yet.</span>
        <span>If you already have <code>.gguf</code> files, import them into Ollama <strong>without re-downloading</strong>: create a <code>Modelfile</code> containing <code>FROM /path/to/model.gguf</code> and run <code>ollama create my-model -f Modelfile</code>.</span>
      </div>
    `;
  }

  return `
    <div class="lc-modal-backdrop" data-action="close-guide">
      <div class="lc-modal" data-stop="1">
        <div class="lc-modal-head">
          <strong>Local Coder Guide</strong>
          <button class="lc-btn lc-btn-sm" data-action="close-guide">Close</button>
        </div>
        <div class="lc-modal-body">
          <div class="lc-guide-tabs">
            <button class="lc-tab ${tab === 'start' ? 'active' : ''}" data-action="guide-tab" data-tab="start">Getting Started</button>
            <button class="lc-tab ${tab === 'modes' ? 'active' : ''}" data-action="guide-tab" data-tab="modes">4 Modes</button>
            <button class="lc-tab ${tab === 'cloud' ? 'active' : ''}" data-action="guide-tab" data-tab="cloud">Gemini / Claude</button>
            <button class="lc-tab ${tab === 'models' ? 'active' : ''}" data-action="guide-tab" data-tab="models">Models &amp; Hardware</button>
          </div>
          ${body}
        </div>
      </div>
    </div>
  `;
}

function renderModelsModal(state: AppState): string {
  if (!state.modelsModalOpen) return '';
  const catalog = state.modelCatalog?.catalog || [];
  const suggested = state.modelCatalog?.suggested || {};
  const missingTips = state.modelCatalog?.missingTips || [];
  const tiers = state.modelCatalog?.hardwareTiers || [];
  const s = state.activeSession;
  const curCode = s?.settings?.codeModel || '';
  const curVerify = s?.settings?.verifyModel || '';
  const curCtx = s?.settings?.numCtx || 8192;
  const curPlanMinutes = s?.settings?.planMaxMinutes || 0;

  const modelOpts = (selected: string) =>
    `<option value="">(MCP server auto default)</option>` +
    catalog
      .filter((m: any) => m.role !== 'embed')
      .map(
        (m: any) =>
          `<option value="${esc(m.tag)}" ${selected === m.tag ? 'selected' : ''}>${esc(m.tag)} — ${esc(m.roleLabel)}</option>`
      )
      .join('');

  const catalogRows = catalog
    .map(
      (m: any) =>
        `<tr><td><code>${esc(m.tag)}</code></td><td><span class="lc-badge-role">${esc(m.roleLabel)}</span></td><td>${esc(m.recommendedFor)}</td></tr>`
    )
    .join('');

  const tierRows = tiers
    .map(
      (t: any) =>
        `<tr><td><strong>${esc(t.label)}</strong></td><td>${esc(t.editor)}</td><td>${esc(t.architect)}</td><td><code>${esc(t.numCtx)}</code></td></tr>`
    )
    .join('');

  return `
    <div class="lc-modal-backdrop" data-action="close-models">
      <div class="lc-modal" data-stop="1">
        <div class="lc-modal-head">
          <strong>⚙ Local Models (Ollama)</strong>
          <button class="lc-btn lc-btn-sm" data-action="close-models">Close</button>
        </div>
        <div class="lc-modal-body">
          ${
            s
              ? `<div class="lc-row" style="margin-bottom:10px">
                  <label style="flex:1;min-width:200px"><strong>Fast Editor (patches / extraction):</strong>
                    <select class="lc-select" id="lc-model-code">${modelOpts(curCode)}</select>
                  </label>
                  <label style="flex:1;min-width:200px"><strong>Architect / Reviewer / Tests:</strong>
                    <select class="lc-select" id="lc-model-verify">${modelOpts(curVerify)}</select>
                  </label>
                  <label style="width:140px"><strong>num_ctx:</strong>
                    <select class="lc-select" id="lc-model-ctx">
                      ${[4096, 8192, 16384].map((n) => `<option value="${n}" ${curCtx === n ? 'selected' : ''}>${n}</option>`).join('')}
                    </select>
                  </label>
                  <label style="width:190px"><strong>Plan budget (min):</strong>
                    <select class="lc-select" id="lc-model-plan-minutes">
                      <option value="0" ${curPlanMinutes === 0 ? 'selected' : ''}>Auto (10m × phase, min 45m)</option>
                      ${[30, 60, 90, 120, 180, 240].map((m) => `<option value="${m}" ${curPlanMinutes === m ? 'selected' : ''}>${m} min</option>`).join('')}
                    </select>
                  </label>
                </div>
                <div class="lc-row" style="margin-bottom:12px">
                  <button class="lc-btn lc-btn-primary lc-btn-sm" data-action="save-models">Save to Sheet</button>
                  <button class="lc-btn lc-btn-ok lc-btn-sm" data-action="apply-suggested-models">Apply Recommended (${esc(suggested.codeModel || 'auto')} / ${esc(suggested.verifyModel || 'auto')})</button>
                </div>`
              : `<div class="lc-tip-box" style="margin-bottom:10px">Create or open a sheet to save per-session model overrides.</div>`
          }
          ${missingTips.map((t: string) => `<div class="lc-tip-box" style="margin-bottom:8px">💡 ${esc(t)}</div>`).join('')}
          <h4 style="margin:10px 0 4px">Installed Ollama Models (${catalog.length})</h4>
          <table class="lc-table">
            <thead><tr><th>Model</th><th>Detected Role</th><th>Best For</th></tr></thead>
            <tbody>${catalogRows || '<tr><td colspan="3">Ollama reported no installed models.</td></tr>'}</tbody>
          </table>
          <h4 style="margin:14px 0 4px">Hardware Reference Tiers</h4>
          <table class="lc-table">
            <thead><tr><th>VRAM / RAM</th><th>Suggested Editor</th><th>Suggested Architect</th><th>num_ctx</th></tr></thead>
            <tbody>${tierRows}</tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

function renderFolderModal(state: AppState): string {
  const fm = state.folderModal;
  if (!fm?.open) return '';
  const lang = state.lang;

  const title = fm.purpose === 'plan' ? t(lang, 'choosePlanFolder') : t(lang, 'chooseProjectFolder');
  const chips = fm.quickRoots
    .map((r) => {
      const icon = r.kind === 'recent' ? '🕒' : r.kind === 'home' ? '⌂' : '📁';
      return `<button class="lc-folder-chip" title="${esc(r.path)}" data-action="browse-dir" data-path="${esc(r.path)}">${icon} ${esc(r.label)}</button>`;
    })
    .join('');

  const highlightRow =
    fm.hasPlansDir && fm.plansDirPath
      ? `<button class="lc-folder-row-highlight" data-action="browse-dir" data-path="${esc(fm.plansDirPath)}">
          <span>📂 ${esc(t(lang, 'openDirDirectly', { dir: repoLabel(fm.plansDirPath) }))}</span>
          <span class="lc-pill ok">${fm.planCount} plan${fm.planCount === 1 ? '' : 's'}</span>
        </button>`
      : '';

  const entryRows = fm.entries
    .map((entry) => {
      const badges = [
        entry.hasPlansDir ? '<span class="lc-pill lc-pill-accent">plans</span>' : '',
        entry.isPlanFolder ? '<span class="lc-pill ok">plan</span>' : '',
        entry.isGitRepo ? '<span class="lc-pill">git</span>' : '',
      ]
        .filter(Boolean)
        .join('');
      return `
        <div class="lc-folder-row">
          <button class="lc-folder-nav" data-action="browse-dir" data-path="${esc(entry.path)}" title="${esc(entry.path)}">
            <span class="lc-folder-icon">📁</span>
            <span class="lc-folder-name">${esc(entry.name)}</span>
            <span class="lc-folder-badges">${badges}</span>
          </button>
          <button class="lc-btn lc-btn-sm" data-action="pick-folder" data-path="${esc(entry.path)}">${esc(t(lang, 'select'))}</button>
        </div>
      `;
    })
    .join('');

  let footerSummary = repoLabel(fm.currentDir);
  if (fm.planCount > 0) {
    const repoSuffix = fm.detectedRepoRoot ? ` · repo: ${repoLabel(fm.detectedRepoRoot)}` : '';
    footerSummary = `✓ ${t(lang, 'plansFound', { n: fm.planCount })}${repoSuffix}`;
  } else if (fm.isGitRepo) {
    footerSummary = `✓ ${t(lang, 'gitRepoReady')}`;
  } else if (fm.detectedRepoRoot) {
    footerSummary = t(lang, 'insideRepo', { repo: repoLabel(fm.detectedRepoRoot) });
  }

  return `
    <div class="lc-modal-backdrop" data-action="close-folder-modal">
      <div class="lc-modal lc-folder-modal" data-stop="1">
        <div class="lc-modal-head">
          <strong>${esc(title)}</strong>
          <button class="lc-btn lc-btn-sm" data-action="close-folder-modal">✕</button>
        </div>
        <div class="lc-modal-body lc-folder-body">
          ${chips ? `<div class="lc-folder-chips">${chips}</div>` : ''}
          <div class="lc-row">
            <button class="lc-btn lc-btn-sm" data-action="browse-up" ${fm.parentDir ? '' : 'disabled'}>${esc(t(lang, 'up'))}</button>
            <input class="lc-input lc-row-grow" id="lc-folder-path-input" value="${esc(fm.pathDraft)}" placeholder="/path/to/folder" />
            <button class="lc-btn lc-btn-sm" data-action="browse-go">${esc(t(lang, 'go'))}</button>
          </div>
          ${fm.error ? `<div class="lc-folder-error">${esc(fm.error)}</div>` : ''}
          <div class="lc-folder-list">
            ${highlightRow}
            ${
              fm.loading
                ? `<div class="lc-folder-empty">${esc(t(lang, 'loadingFolders'))}</div>`
                : entryRows || `<div class="lc-folder-empty">${esc(t(lang, 'noSubfolders'))}</div>`
            }
          </div>
        </div>
        <div class="lc-modal-foot">
          <span class="lc-folder-summary" title="${esc(fm.currentDir)}">${esc(footerSummary)}</span>
          <div class="lc-row" style="gap:6px">
            <button class="lc-btn lc-btn-sm" data-action="close-folder-modal">${esc(t(lang, 'cancel'))}</button>
            <button class="lc-btn lc-btn-primary lc-btn-sm" data-action="pick-folder" data-path="${esc(fm.currentDir)}" ${fm.currentDir ? '' : 'disabled'}>${esc(t(lang, 'useThisFolder'))}</button>
          </div>
        </div>
      </div>
    </div>
  `;
}

let lastRenderedSessionId = '';

export function renderApp(root: HTMLElement, state: AppState): void {
  const prevTimeline = document.getElementById('lc-timeline');
  const prevActivityLog = root.querySelector('.lc-activity-log') as HTMLElement | null;
  const sessionId = state.activeSession?.id || '';
  const sessionChanged = sessionId !== lastRenderedSessionId;
  const wasAtBottom =
    !prevTimeline ||
    sessionChanged ||
    prevTimeline.scrollHeight - prevTimeline.scrollTop - prevTimeline.clientHeight < 48;
  const prevScrollTop = prevTimeline ? prevTimeline.scrollTop : 0;
  const prevActivityScroll = prevActivityLog ? prevActivityLog.scrollTop : 0;
  lastRenderedSessionId = sessionId;

  root.innerHTML = `
    <div class="lc-shell ${state.sidebarOpen ? '' : 'sidebar-collapsed'}">
      ${renderSidebar(state)}
      <main class="lc-main">
        ${renderTopbar(state)}
        ${renderTimeline(state)}
        ${renderComposer(state)}
      </main>
    </div>
    ${renderDiffModal(state)}
    ${renderGuideModal(state)}
    ${renderModelsModal(state)}
    ${renderFolderModal(state)}
    ${state.toast ? `<div class="lc-toast ${state.toast.isError ? 'err' : ''}">${esc(state.toast.text)}</div>` : ''}
  `;
  const timeline = document.getElementById('lc-timeline');
  if (timeline) {
    timeline.scrollTop = wasAtBottom ? timeline.scrollHeight : prevScrollTop;
  }
  const nextActivityLog = root.querySelector('.lc-activity-log') as HTMLElement | null;
  if (nextActivityLog && prevActivityScroll > 0) {
    nextActivityLog.scrollTop = prevActivityScroll;
  }
}
