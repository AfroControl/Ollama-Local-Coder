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
  if (!repoDir) return 'sin repo';
  const parts = repoDir.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || repoDir;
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
            <button class="lc-icon-btn" title="Renombrar" data-action="rename-session" data-id="${esc(s.id)}">✎</button>
            <button class="lc-icon-btn" title="${s.pinned ? 'Desfijar' : 'Fijar'}" data-action="pin-session" data-id="${esc(s.id)}" data-val="${s.pinned ? '0' : '1'}">📌</button>
            <button class="lc-icon-btn" title="${s.archived ? 'Restaurar' : 'Archivar'}" data-action="archive-session" data-id="${esc(s.id)}" data-val="${s.archived ? '0' : '1'}">${s.archived ? '↩' : '🗄'}</button>
            <button class="lc-icon-btn" title="Eliminar" data-action="delete-session" data-id="${esc(s.id)}">🗑</button>
          </div>
        </div>
      `;
    })
    .join('');

  return `
    <aside class="lc-sidebar">
      <div class="lc-brand">
        <span class="lc-brand-title">Local Coder</span>
        <button class="lc-btn lc-btn-primary lc-btn-sm" data-action="new-session">+ Nueva Hoja</button>
      </div>
      <div class="lc-sidebar-controls">
        <input class="lc-input" id="lc-search" placeholder="Buscar hojas..." value="${esc(state.searchQuery)}" />
        <div class="lc-tabs">
          <button class="lc-tab ${!state.showArchived ? 'active' : ''}" data-action="tab-active">Activas</button>
          <button class="lc-tab ${state.showArchived ? 'active' : ''}" data-action="tab-archived">Archivadas</button>
        </div>
      </div>
      <div class="lc-session-list">
        ${items || '<div style="padding:12px;color:var(--lc-text-3);font-size:12px">No hay hojas en esta vista.</div>'}
      </div>
    </aside>
  `;
}

function renderTopbar(state: AppState): string {
  const s = state.activeSession;
  const mode = s?.settings?.mode || 'run';
  const ollamaOk = Boolean(state.ollama?.ok);
  const roleLabel = ollamaOk
    ? `Ollama OK · ${state.ollama?.roleModels?.code || '7B'} / ${state.ollama?.roleModels?.verify || '14B'}`
    : 'Ollama offline';
  const gitPill = state.repoState?.isGitRepo
    ? `<span class="lc-pill ${state.repoState.isDirty ? 'warn' : 'ok'}">${esc(state.repoState.branch || 'HEAD')}${state.repoState.isDirty ? ' (dirty)' : ' (clean)'}</span>`
    : `<span class="lc-pill">sin git</span>`;

  return `
    <header class="lc-topbar">
      <div class="lc-row">
        <input class="lc-input lc-row-grow" id="lc-repo-input" placeholder="/ruta/al/repositorio" value="${esc(s?.repoDir || state.defaultRepoDir)}" />
        <button class="lc-btn lc-btn-sm" data-action="apply-repo">Cargar</button>
        ${gitPill}
        <span class="lc-pill ${ollamaOk ? 'ok' : 'err'}">${esc(roleLabel)}</span>
        <button class="lc-btn lc-btn-sm" data-action="open-diff" ${s?.repoDir ? '' : 'disabled'}>Ver Diff</button>
      </div>
      <div class="lc-row">
        <div class="lc-mode-bar">
          ${(['run', 'plan-dir', 'test', 'fix'] as const)
            .map((m) => `<button class="lc-mode-btn ${mode === m ? 'active' : ''}" data-action="set-mode" data-mode="${m}">${m === 'run' ? 'Run' : m === 'plan-dir' ? 'Plan Dir' : m === 'test' ? 'Tests 14B' : 'Fix Log'}</button>`)
            .join('')}
        </div>
        <input class="lc-input" style="max-width:220px" id="lc-verify-input" placeholder="Verify cmd (ej. npm test)" value="${esc(s?.settings?.verifyCmd || '')}" />
        <label class="lc-toggle"><input type="checkbox" id="lc-opt-dry" ${s?.settings?.dryRun ? 'checked' : ''} /> Dry Run</label>
        <label class="lc-toggle"><input type="checkbox" id="lc-opt-web" ${s?.settings?.web ? 'checked' : ''} /> Web</label>
        <label class="lc-toggle"><input type="checkbox" id="lc-opt-auto" ${s?.settings?.autoApprove ? 'checked' : ''} /> Auto-aprobar</label>
        ${state.capabilities.canUpdateModelContext && s ? `<button class="lc-btn lc-btn-sm" data-action="attach-context">Adjuntar al chat</button>` : ''}
        ${state.capabilities.canMessage && s ? `<button class="lc-btn lc-btn-sm" data-action="send-to-host">Enviar a chat</button>` : ''}
      </div>
    </header>
  `;
}

function renderMessage(msg: any, state: AppState): string {
  const ts = msg.ts ? new Date(msg.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  if (msg.kind === 'prompt') {
    return `
      <div class="lc-msg user">
        <div class="lc-msg-header"><strong>Tú</strong><span>${esc(ts)}</span></div>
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
        <div class="lc-msg-header"><strong>Plan propuesto (14B)</strong>${statusPill(p.approval || 'pending')}</div>
        <div>${esc(p.summary || '')}</div>
        ${p.verify_command ? `<div style="font-size:11.5px;margin-top:4px"><strong>Verify:</strong> <code>${esc(p.verify_command)}</code></div>` : ''}
        <ol class="lc-plan-steps">${stepsHtml}</ol>
        ${
          isPending
            ? `<div class="lc-row">
                <button class="lc-btn lc-btn-ok" data-action="approve-plan" data-job="${esc(p.jobId || state.activeJobId)}">Aprobar y crear rama</button>
                <button class="lc-btn lc-btn-danger" data-action="reject-plan" data-job="${esc(p.jobId || state.activeJobId)}">Cancelar</button>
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
        <div class="lc-msg-header"><strong>Investigación Web (${esc(msg.payload?.provider || 'web')})</strong><span>${esc(ts)}</span></div>
        <div style="font-size:11.5px">${sources || 'Sin fuentes'}</div>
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
                .map((f: string) => `<button class="lc-btn lc-btn-sm" data-action="open-file" data-file="${esc(f)}">Abrir ${esc(f)}</button>`)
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
        <div class="lc-msg-header"><strong>Resultado (${esc(r.mode || 'run')})</strong>${statusPill(r.status || 'completed')}</div>
        ${r.branch?.branch ? `<div style="font-size:12px">Rama: <code>${esc(r.branch.branch)}</code></div>` : ''}
        ${r.blockedReason ? `<div style="color:var(--lc-err);margin-top:4px">${esc(r.blockedReason)}</div>` : ''}
        ${risk ? `<div style="margin-top:6px"><strong>Revisión 14B:</strong> ${statusPill(risk)} ${esc(r.review.llm_review.summary || '')}</div>` : ''}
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

function renderTimeline(state: AppState): string {
  const s = state.activeSession;
  if (!s) {
    return `
      <div class="lc-timeline">
        <div class="lc-empty">
          <h3>Bienvenido a Local Coder</h3>
          <p>Crea una <strong>hoja de diálogo local</strong> para ejecutar tareas acotadas, planes de N fases desde <code>planes ollama local/</code>, tests unitarios (14B) o correcciones por log sin gastar cuota en la nube.</p>
          <button class="lc-btn lc-btn-primary" data-action="new-session">+ Crear primera hoja</button>
        </div>
      </div>
    `;
  }

  const msgs = (s.messages || []).map((m) => renderMessage(m, state)).join('');
  const liveBar = state.activeJobId
    ? `
      <div class="lc-live-bar">
        <span>${statusPill(state.activeJobStatus || 'running')} ${esc(state.liveEvents[state.liveEvents.length - 1]?.stage || 'Ejecutando...')}</span>
        <button class="lc-btn lc-btn-danger lc-btn-sm" data-action="cancel-job" data-job="${esc(state.activeJobId)}">Cancelar</button>
      </div>
    `
    : '';

  return `
    <div class="lc-timeline" id="lc-timeline">
      ${msgs || '<div class="lc-empty"><p>Hoja lista. Configura tu repo y lanza una tarea o plan abajo.</p></div>'}
      ${liveBar}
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
    const selectedPlan = getSelectedPlan(state);
    const planOptions = state.plans
      .map(
        (p) =>
          `<option value="${esc(p.planDir)}" ${selectedPlan?.planDir === p.planDir ? 'selected' : ''}>${esc(p.planName)} (${p.phaseCount} fases)</option>`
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
          `<option value="${ph.index}" ${state.startFromPhase === String(ph.index) ? 'selected' : ''}>Desde fase ${ph.index} (${esc(ph.fileName)})</option>`
      )
      .join('');

    return `
      <div class="lc-composer">
        <div class="lc-row">
          <select class="lc-select lc-row-grow" id="lc-plan-select">${planOptions || '<option value="">(sin planes en planes ollama local/)</option>'}</select>
          <select class="lc-select" style="max-width:210px" id="lc-from-phase">${fromOptions || '<option value="1">Desde fase 1</option>'}</select>
          <button class="lc-btn lc-btn-sm" data-action="rescan-plans">Actualizar</button>
          <button class="lc-btn lc-btn-sm" data-action="toggle-new-plan">+ Nuevo plan</button>
        </div>
        ${
          state.showNewPlanForm
            ? `<div class="lc-row">
                <input class="lc-input lc-row-grow" id="lc-new-plan-name" placeholder="Nombre completo del plan" value="${esc(state.newPlanName)}" />
                <input class="lc-input" style="max-width:90px" type="number" min="1" max="20" id="lc-new-plan-phases" value="${state.newPlanPhases}" />
                <button class="lc-btn lc-btn-ok lc-btn-sm" data-action="create-plan">Crear</button>
              </div>`
            : ''
        }
        ${selectedPlan ? `<div class="lc-plan-picker">${phaseRows}</div>` : ''}
        <div class="lc-row" style="justify-content:space-between">
          <label class="lc-toggle"><input type="checkbox" id="lc-opt-continue" ${s.settings.continueOnError ? 'checked' : ''} /> Continuar si una fase falla</label>
          <button class="lc-btn lc-btn-primary" data-action="start-job" ${busy || !selectedPlan ? 'disabled' : ''}>Ejecutar Plan</button>
        </div>
      </div>
    `;
  }

  if (mode === 'test') {
    return `
      <div class="lc-composer">
        <div class="lc-row">
          <input class="lc-input lc-row-grow" id="lc-target-file" placeholder="Archivo fuente (ej. src/parser.mjs)" value="${esc(state.composerTarget)}" />
          <input class="lc-input" style="max-width:240px" id="lc-output-file" placeholder="Salida test opcional" value="${esc(state.composerOutput)}" />
          <label class="lc-toggle"><input type="checkbox" id="lc-opt-overwrite" ${state.composerOverwrite ? 'checked' : ''} /> Sobrescribir</label>
          <button class="lc-btn lc-btn-primary" data-action="start-job" ${busy ? 'disabled' : ''}>Generar Tests (14B)</button>
        </div>
      </div>
    `;
  }

  if (mode === 'fix') {
    return `
      <div class="lc-composer">
        <div class="lc-row">
          <input class="lc-input lc-row-grow" id="lc-log-file" placeholder="/ruta/al/error.log" value="${esc(state.composerLogFile)}" />
          <button class="lc-btn lc-btn-primary" data-action="start-job" ${busy ? 'disabled' : ''}>Diagnosticar y Corregir</button>
        </div>
      </div>
    `;
  }

  return `
    <div class="lc-composer">
      <div class="lc-row">
        <input class="lc-input lc-row-grow" id="lc-explicit-files" placeholder="Archivos explícitos separados por coma (opcional)" value="${esc(state.composerFiles)}" />
        <input class="lc-input" style="max-width:240px" id="lc-spec-path" placeholder="Spec .md opcional" value="${esc(state.composerSpec)}" />
      </div>
      <div class="lc-row">
        <textarea class="lc-textarea lc-row-grow" rows="2" id="lc-task-input" placeholder="Describe la tarea acotada (Ctrl/Cmd + Enter para lanzar)...">${esc(state.composerTask)}</textarea>
        <button class="lc-btn lc-btn-primary" data-action="start-job" ${busy ? 'disabled' : ''}>Ejecutar</button>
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
          <button class="lc-btn lc-btn-sm" data-action="close-diff">Cerrar</button>
        </div>
        <div class="lc-modal-body">
          ${state.diffModal.diffStat ? `<pre class="lc-pre">${esc(state.diffModal.diffStat)}</pre>` : ''}
          <pre class="lc-pre">${state.diffModal.diff ? formatDiffHtml(state.diffModal.diff) : 'Sin diferencias.'}</pre>
        </div>
      </div>
    </div>
  `;
}

export function renderApp(root: HTMLElement, state: AppState): void {
  root.innerHTML = `
    <div class="lc-shell">
      ${renderSidebar(state)}
      <main class="lc-main">
        ${renderTopbar(state)}
        ${renderTimeline(state)}
        ${renderComposer(state)}
      </main>
    </div>
    ${renderDiffModal(state)}
    ${state.toast ? `<div class="lc-toast ${state.toast.isError ? 'err' : ''}">${esc(state.toast.text)}</div>` : ''}
  `;
  const timeline = document.getElementById('lc-timeline');
  if (timeline) {
    timeline.scrollTop = timeline.scrollHeight;
  }
}
