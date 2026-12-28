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
        <button class="lc-btn lc-btn-primary lc-btn-sm" title="Create a new local dialogue sheet" data-action="new-session">+ New</button>
      </div>
      <div class="lc-sidebar-controls">
        <input class="lc-input" id="lc-search" placeholder="Search sheets..." value="${esc(state.searchQuery)}" />
        <div class="lc-tabs">
          <button class="lc-tab ${!state.showArchived ? 'active' : ''}" data-action="tab-active">Active</button>
          <button class="lc-tab ${state.showArchived ? 'active' : ''}" data-action="tab-archived">Archived</button>
        </div>
      </div>
      <div class="lc-session-list">
        ${items || '<div style="padding:12px;color:var(--lc-text-3);font-size:12px">No sheets in this view.</div>'}
      </div>
    </aside>
  `;
}

function renderTopbar(state: AppState): string {
  const s = state.activeSession;
  const mode = s?.settings?.mode || 'run';
  const ollamaOk = Boolean(state.ollama?.ok);
  const activeCode = s?.settings?.codeModel || state.ollama?.roleModels?.code || '7B';
  const activeVerify = s?.settings?.verifyModel || state.ollama?.roleModels?.verify || '14B';
  const modelPillText = ollamaOk
    ? `${shortModelLabel(activeCode)} / ${shortModelLabel(activeVerify)}`
    : 'Offline';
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
          <button class="lc-icon-btn" title="${state.sidebarOpen ? 'Hide sheets sidebar' : 'Show sheets sidebar'}" data-action="toggle-sidebar">☰</button>
          <button class="lc-project-btn" title="${esc(repoDir || 'Click to choose a project folder')}" data-action="open-folder-picker" data-purpose="repo">
            <span>📁</span>
            <span class="lc-project-name">${esc(repoDir ? repoLabel(repoDir) : 'Select project…')}</span>
            ${branchText ? `<span class="lc-project-branch"><span class="lc-status-dot ${branchDotClass}"></span>${esc(branchText)}</span>` : ''}
          </button>
          <button class="lc-btn lc-btn-sm" title="Browse for a project repository" data-action="open-folder-picker" data-purpose="repo">Browse…</button>
        </div>
        <div class="lc-topbar-right">
          <button class="lc-pill-btn ${ollamaOk ? 'ok' : 'err'}" title="Configure local Ollama models (${esc(activeCode)} / ${esc(activeVerify)})" data-action="open-models">
            <span class="lc-status-dot ${ollamaOk ? 'ok' : 'err'}"></span>
            <span>${esc(modelPillText)}</span>
          </button>
          <button class="lc-btn lc-btn-sm" title="View accumulated changes on the local-coder/* branch" data-action="open-diff" ${repoDir ? '' : 'disabled'}>Diff</button>
          <button class="lc-icon-btn" title="Open step-by-step tutorial" data-action="open-guide">?</button>
        </div>
      </div>
      <div class="lc-topbar-row">
        <div class="lc-mode-bar">
          ${(['run', 'plan-dir', 'test', 'fix'] as const)
            .map((m) => {
              const title =
                m === 'run'
                  ? 'Scoped task (1–3 files)'
                  : m === 'plan-dir'
                    ? 'Run an N-phase plan from local-plans/'
                    : m === 'test'
                      ? 'Generate and verify unit tests'
                      : 'Diagnose and fix an error from a .log file';
              return `<button class="lc-mode-btn ${mode === m ? 'active' : ''}" title="${title}" data-action="set-mode" data-mode="${m}">${m === 'run' ? 'Run' : m === 'plan-dir' ? 'Plan Dir' : m === 'test' ? 'Tests' : 'Fix Log'}</button>`;
            })
            .join('')}
        </div>
        <button class="lc-btn lc-btn-sm ${state.optionsOpen ? 'lc-btn-active' : ''}" title="Show or hide run options" data-action="toggle-options">
          ⚙ Options${activeOptionsCount > 0 ? ` <span class="lc-count-badge">${activeOptionsCount}</span>` : ''}
        </button>
      </div>
      ${
        state.optionsOpen
          ? `<div class="lc-options-drawer">
              <input class="lc-input lc-options-verify" id="lc-verify-input" title="Verification command run after each patch (e.g. node --test, ./gradlew test)" placeholder="Verify cmd (e.g. npm test)" value="${esc(s?.settings?.verifyCmd || '')}" />
              <label class="lc-toggle" title="Simulate plan and patches without creating a branch or editing files"><input type="checkbox" id="lc-opt-dry" ${s?.settings?.dryRun ? 'checked' : ''} /> Dry Run</label>
              <label class="lc-toggle" title="Search docs/errors via Tavily or Brave Search API (requires API key)"><input type="checkbox" id="lc-opt-web" ${s?.settings?.web ? 'checked' : ''} /> Web</label>
              <label class="lc-toggle" title="Execute the proposed plan without pausing for manual approval"><input type="checkbox" id="lc-opt-auto" ${s?.settings?.autoApprove ? 'checked' : ''} /> Auto-approve</label>
              ${mode === 'plan-dir' ? `<label class="lc-toggle" title="Keep running subsequent phases if one phase fails"><input type="checkbox" id="lc-opt-continue" ${s?.settings?.continueOnError ? 'checked' : ''} /> Continue on error</label>` : ''}
              ${state.capabilities.canUpdateModelContext && s ? `<button class="lc-btn lc-btn-sm" title="Attach this sheet summary to the parent chat" data-action="attach-context">Attach</button>` : ''}
              ${state.capabilities.canMessage && s ? `<button class="lc-btn lc-btn-sm" title="Send this sheet summary to the parent chat" data-action="send-to-host">Send</button>` : ''}
            </div>`
          : ''
      }
    </header>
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
        <div class="lc-msg-header"><strong>Proposed Plan (14B)</strong>${statusPill(p.approval || 'pending')}</div>
        <div>${esc(p.summary || '')}</div>
        ${p.verify_command ? `<div style="font-size:11.5px;margin-top:4px"><strong>Verify:</strong> <code>${esc(p.verify_command)}</code></div>` : ''}
        <ol class="lc-plan-steps">${stepsHtml}</ol>
        ${
          isPending
            ? `<div class="lc-row">
                <button class="lc-btn lc-btn-ok" data-action="approve-plan" data-job="${esc(p.jobId || state.activeJobId)}">Approve &amp; Create Branch</button>
                <button class="lc-btn lc-btn-danger" data-action="reject-plan" data-job="${esc(p.jobId || state.activeJobId)}">Cancel</button>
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
    return `
      <div class="lc-msg">
        <div class="lc-msg-header"><strong>Result (${esc(r.mode || 'run')})</strong>${statusPill(r.status || 'completed')}</div>
        ${r.branch?.branch ? `<div style="font-size:12px">Branch: <code>${esc(r.branch.branch)}</code></div>` : ''}
        ${r.blockedReason ? `<div style="color:var(--lc-err);margin-top:4px">${esc(r.blockedReason)}</div>` : ''}
        ${risk ? `<div style="margin-top:6px"><strong>14B Review:</strong> ${statusPill(risk)} ${esc(r.review.llm_review.summary || '')}</div>` : ''}
        ${r.diffStat ? `<pre class="lc-pre">${esc(r.diffStat)}</pre>` : ''}
      </div>
    `;
  }

  if (msg.kind === 'error') {
    return `
      <div class="lc-msg error">
        <div class="lc-msg-header"><strong>Error</strong><span>${esc(ts)}</span></div>
        <div>${esc(msg.text || '')}</div>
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

function renderEmptySuggestions(): string {
  return `
    <div class="lc-quick-pills">
      <button class="lc-btn" data-action="open-folder-picker" data-purpose="plan">📂 Browse Plan Folder</button>
      <button class="lc-btn" data-action="quick-dry-run">Dry Run Task</button>
      <button class="lc-btn" data-action="quick-models">⚙ Models</button>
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
          <p>Create a dialogue sheet to run local tasks or N-phase plans from <code>local-plans/</code>.</p>
          ${renderEmptySuggestions()}
          <div class="lc-row" style="justify-content:center;margin-top:12px">
            <button class="lc-btn lc-btn-primary" data-action="new-session">+ New Sheet</button>
          </div>
        </div>
      </div>
    `;
  }

  const msgs = (s.messages || []).map((m) => renderMessage(m, state)).join('');
  const liveBar = state.activeJobId
    ? `
      <div class="lc-live-bar">
        <span>${statusPill(state.activeJobStatus || 'running')} ${esc(state.liveEvents[state.liveEvents.length - 1]?.stage || 'Running...')}</span>
        <button class="lc-btn lc-btn-danger lc-btn-sm" data-action="cancel-job" data-job="${esc(state.activeJobId)}">Cancel</button>
      </div>
    `
    : '';

  return `
    <div class="lc-timeline" id="lc-timeline">
      ${
        msgs ||
        `<div class="lc-empty">
          <p>Pick a folder or start a task below.</p>
          ${renderEmptySuggestions()}
        </div>`
      }
      ${liveBar}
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
          <input class="lc-input lc-row-grow" id="lc-new-plan-name" placeholder="Full plan name" value="${esc(state.newPlanName)}" />
          <input class="lc-input" style="max-width:90px" type="number" min="1" max="20" id="lc-new-plan-phases" value="${state.newPlanPhases}" />
          <button class="lc-btn lc-btn-ok lc-btn-sm" data-action="create-plan">Create</button>
        </div>`
      : '';

    if (state.plans.length === 0) {
      return `
        <div class="lc-composer">
          ${renderModeTip(state, mode)}
          <div class="lc-plan-empty">
            <div class="lc-plan-empty-title">Select a plan folder</div>
            <div class="lc-plan-empty-sub">Browse to your repo, a <code>local-plans/</code> directory, or a specific plan folder.</div>
            <div class="lc-row">
              <button class="lc-btn lc-btn-primary" data-action="open-folder-picker" data-purpose="plan">📂 Browse Folder…</button>
              <button class="lc-btn lc-btn-sm" data-action="toggle-new-plan">+ New plan</button>
            </div>
            ${newPlanForm}
            <div class="lc-row">
              <input class="lc-input lc-row-grow" id="lc-plan-path-input" placeholder="Or paste path (e.g. /home/.../local-plans/)" value="${esc(state.planPathDraft)}" />
              <button class="lc-btn lc-btn-sm" data-action="apply-plan-path">Load</button>
            </div>
          </div>
        </div>
      `;
    }

    const selectedPlan = getSelectedPlan(state);
    const planOptions = state.plans
      .map(
        (p) =>
          `<option value="${esc(p.planDir)}" ${selectedPlan?.planDir === p.planDir ? 'selected' : ''}>${esc(p.planName)} (${p.phaseCount} phases)</option>`
      )
      .join('');
    const phaseRows = (selectedPlan?.phases || [])
      .map((ph) => {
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
    const fromOptions = (selectedPlan?.phases || [])
      .map(
        (ph) =>
          `<option value="${ph.index}" ${state.startFromPhase === String(ph.index) ? 'selected' : ''}>From phase ${ph.index}</option>`
      )
      .join('');

    return `
      <div class="lc-composer">
        ${renderModeTip(state, mode)}
        <div class="lc-row">
          <select class="lc-select lc-row-grow" id="lc-plan-select">${planOptions}</select>
          <button class="lc-btn lc-btn-sm" title="Browse for another plan folder" data-action="open-folder-picker" data-purpose="plan">Browse…</button>
          <button class="lc-icon-btn" title="Rescan plan folder" data-action="rescan-plans">↻</button>
          <button class="lc-icon-btn" title="Create a new plan folder" data-action="toggle-new-plan">+</button>
        </div>
        ${selectedPlan ? `<div class="lc-plan-path-caption" title="${esc(selectedPlan.planDir)}">${esc(selectedPlan.planDir)}</div>` : ''}
        ${newPlanForm}
        ${selectedPlan ? `<div class="lc-plan-picker">${phaseRows}</div>` : ''}
        <div class="lc-row" style="justify-content:space-between">
          <select class="lc-select" style="width:auto;min-width:130px" id="lc-from-phase" title="Resume starting from phase N">${fromOptions || '<option value="1">From phase 1</option>'}</select>
          <button class="lc-btn lc-btn-primary" data-action="start-job" ${busy || !selectedPlan ? 'disabled' : ''}>Run Plan</button>
        </div>
      </div>
    `;
  }

  if (mode === 'test') {
    return `
      <div class="lc-composer">
        ${renderModeTip(state, mode)}
        <div class="lc-row">
          <input class="lc-input lc-row-grow" id="lc-target-file" placeholder="Source file (e.g. src/parser.mjs)" value="${esc(state.composerTarget)}" />
          <input class="lc-input" style="max-width:240px" id="lc-output-file" placeholder="Optional test output" value="${esc(state.composerOutput)}" />
          <label class="lc-toggle"><input type="checkbox" id="lc-opt-overwrite" ${state.composerOverwrite ? 'checked' : ''} /> Overwrite</label>
          <button class="lc-btn lc-btn-primary" data-action="start-job" ${busy ? 'disabled' : ''}>Generate Tests (14B)</button>
        </div>
      </div>
    `;
  }

  if (mode === 'fix') {
    return `
      <div class="lc-composer">
        ${renderModeTip(state, mode)}
        <div class="lc-row">
          <input class="lc-input lc-row-grow" id="lc-log-file" placeholder="/path/to/error.log" value="${esc(state.composerLogFile)}" />
          <button class="lc-btn lc-btn-primary" data-action="start-job" ${busy ? 'disabled' : ''}>Diagnose &amp; Fix</button>
        </div>
      </div>
    `;
  }

  return `
    <div class="lc-composer">
      ${renderModeTip(state, mode)}
      <div class="lc-row">
        <input class="lc-input lc-row-grow" id="lc-explicit-files" placeholder="Explicit files (comma-separated, optional)" value="${esc(state.composerFiles)}" />
        <input class="lc-input" style="max-width:240px" id="lc-spec-path" placeholder="Optional spec .md" value="${esc(state.composerSpec)}" />
      </div>
      <div class="lc-row">
        <textarea class="lc-textarea lc-row-grow" rows="2" id="lc-task-input" placeholder="Describe a scoped task (Ctrl/Cmd + Enter to run)...">${esc(state.composerTask)}</textarea>
        <button class="lc-btn lc-btn-primary" data-action="start-job" ${busy ? 'disabled' : ''}>Run</button>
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

  const title = fm.purpose === 'plan' ? 'Choose Plan Folder' : 'Choose Project Folder';
  const chips = fm.quickRoots
    .map((r) => {
      const icon = r.kind === 'recent' ? '🕒' : r.kind === 'home' ? '⌂' : '📁';
      return `<button class="lc-folder-chip" title="${esc(r.path)}" data-action="browse-dir" data-path="${esc(r.path)}">${icon} ${esc(r.label)}</button>`;
    })
    .join('');

  const highlightRow =
    fm.hasPlansDir && fm.plansDirPath
      ? `<button class="lc-folder-row-highlight" data-action="browse-dir" data-path="${esc(fm.plansDirPath)}">
          <span>📂 Open <strong>${esc(repoLabel(fm.plansDirPath))}/</strong> directly</span>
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
          <button class="lc-btn lc-btn-sm" data-action="pick-folder" data-path="${esc(entry.path)}">Select</button>
        </div>
      `;
    })
    .join('');

  let footerSummary = `Folder: ${repoLabel(fm.currentDir)}`;
  if (fm.planCount > 0) {
    const repoSuffix = fm.detectedRepoRoot ? ` · repo: ${repoLabel(fm.detectedRepoRoot)}` : '';
    footerSummary = `✓ ${fm.planCount} plan${fm.planCount === 1 ? '' : 's'} found${repoSuffix}`;
  } else if (fm.isGitRepo) {
    footerSummary = '✓ Git repo ready';
  } else if (fm.detectedRepoRoot) {
    footerSummary = `Inside repo: ${repoLabel(fm.detectedRepoRoot)}`;
  }

  return `
    <div class="lc-modal-backdrop" data-action="close-folder-modal">
      <div class="lc-modal lc-folder-modal" data-stop="1">
        <div class="lc-modal-head">
          <strong>${title}</strong>
          <button class="lc-btn lc-btn-sm" data-action="close-folder-modal">✕</button>
        </div>
        <div class="lc-modal-body lc-folder-body">
          ${chips ? `<div class="lc-folder-chips">${chips}</div>` : ''}
          <div class="lc-row">
            <button class="lc-btn lc-btn-sm" data-action="browse-up" ${fm.parentDir ? '' : 'disabled'}>↑ Up</button>
            <input class="lc-input lc-row-grow" id="lc-folder-path-input" value="${esc(fm.pathDraft)}" placeholder="/path/to/folder" />
            <button class="lc-btn lc-btn-sm" data-action="browse-go">Go</button>
          </div>
          ${fm.error ? `<div class="lc-folder-error">${esc(fm.error)}</div>` : ''}
          <div class="lc-folder-list">
            ${highlightRow}
            ${
              fm.loading
                ? '<div class="lc-folder-empty">Loading folders…</div>'
                : entryRows || '<div class="lc-folder-empty">No subfolders here.</div>'
            }
          </div>
        </div>
        <div class="lc-modal-foot">
          <span class="lc-folder-summary" title="${esc(fm.currentDir)}">${esc(footerSummary)}</span>
          <div class="lc-row" style="gap:6px">
            <button class="lc-btn lc-btn-sm" data-action="close-folder-modal">Cancel</button>
            <button class="lc-btn lc-btn-primary lc-btn-sm" data-action="pick-folder" data-path="${esc(fm.currentDir)}" ${fm.currentDir ? '' : 'disabled'}>Use This Folder</button>
          </div>
        </div>
      </div>
    </div>
  `;
}

export function renderApp(root: HTMLElement, state: AppState): void {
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
    timeline.scrollTop = timeline.scrollHeight;
  }
}
