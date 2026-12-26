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
        <div class="lc-row" style="gap:4px">
          <button class="lc-btn lc-btn-sm" title="Abrir tutorial paso a paso" data-action="open-guide">? Guía</button>
          <button class="lc-btn lc-btn-primary lc-btn-sm" title="Crear una nueva hoja de diálogo local" data-action="new-session">+ Nueva Hoja</button>
        </div>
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
  const activeCode = s?.settings?.codeModel || state.ollama?.roleModels?.code || '7B';
  const activeVerify = s?.settings?.verifyModel || state.ollama?.roleModels?.verify || '14B';
  const roleLabel = ollamaOk
    ? `Ollama OK · ${activeCode} / ${activeVerify}`
    : 'Ollama offline';
  const gitPill = state.repoState?.isGitRepo
    ? `<span class="lc-pill ${state.repoState.isDirty ? 'warn' : 'ok'}" title="Estado del árbol de trabajo Git">${esc(state.repoState.branch || 'HEAD')}${state.repoState.isDirty ? ' (dirty)' : ' (clean)'}</span>`
    : `<span class="lc-pill" title="El directorio actual no es un repositorio Git">sin git</span>`;

  return `
    <header class="lc-topbar">
      <div class="lc-row">
        <input class="lc-input lc-row-grow" id="lc-repo-input" title="Ruta absoluta del repositorio Git donde trabajará el coder" placeholder="/ruta/al/repositorio" value="${esc(s?.repoDir || state.defaultRepoDir)}" />
        <button class="lc-btn lc-btn-sm" title="Cargar estado Git y escanear planes en este repositorio" data-action="apply-repo">Cargar</button>
        ${gitPill}
        <button class="lc-btn lc-btn-sm" title="Configurar modelos locales de Ollama para esta hoja" data-action="open-models">⚙ Modelos</button>
        <span class="lc-pill ${ollamaOk ? 'ok' : 'err'}" title="Modelos activos: Editor / Arquitecto">${esc(roleLabel)}</span>
        <button class="lc-btn lc-btn-sm" title="Ver cambios acumulados en la rama local-coder/*" data-action="open-diff" ${s?.repoDir ? '' : 'disabled'}>Ver Diff</button>
      </div>
      <div class="lc-row">
        <div class="lc-mode-bar">
          ${(['run', 'plan-dir', 'test', 'fix'] as const)
            .map((m) => {
              const title =
                m === 'run'
                  ? 'Tarea puntual acotada (1–3 archivos)'
                  : m === 'plan-dir'
                    ? 'Ejecutar plan de N fases desde planes ollama local/'
                    : m === 'test'
                      ? 'Generar y verificar tests unitarios'
                      : 'Diagnosticar y corregir un error desde un archivo .log';
              return `<button class="lc-mode-btn ${mode === m ? 'active' : ''}" title="${title}" data-action="set-mode" data-mode="${m}">${m === 'run' ? 'Run' : m === 'plan-dir' ? 'Plan Dir' : m === 'test' ? 'Tests 14B' : 'Fix Log'}</button>`;
            })
            .join('')}
        </div>
        <input class="lc-input" style="max-width:220px" id="lc-verify-input" title="Comando de validación tras cada parche (ej. node --test, ./gradlew test). Si falla 3 veces se revierte el paso." placeholder="Verify cmd (ej. npm test)" value="${esc(s?.settings?.verifyCmd || '')}" />
        <label class="lc-toggle" title="Simula plan y parches sin crear rama ni modificar archivos"><input type="checkbox" id="lc-opt-dry" ${s?.settings?.dryRun ? 'checked' : ''} /> Dry Run</label>
        <label class="lc-toggle" title="Busca documentación o errores en Tavily/Brave (requiere API key)"><input type="checkbox" id="lc-opt-web" ${s?.settings?.web ? 'checked' : ''} /> Web</label>
        <label class="lc-toggle" title="Ejecuta el plan sin pausar para pedir aprobación manual"><input type="checkbox" id="lc-opt-auto" ${s?.settings?.autoApprove ? 'checked' : ''} /> Auto-aprobar</label>
        ${state.capabilities.canUpdateModelContext && s ? `<button class="lc-btn lc-btn-sm" title="Adjunta el resumen de esta hoja al chat padre" data-action="attach-context">Adjuntar al chat</button>` : ''}
        ${state.capabilities.canMessage && s ? `<button class="lc-btn lc-btn-sm" title="Envía el resumen de esta hoja al chat padre" data-action="send-to-host">Enviar a chat</button>` : ''}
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

function renderEmptySuggestions(): string {
  return `
    <div class="lc-quick-grid">
      <button class="lc-quick-card" data-action="quick-dry-run">
        <strong>1. Probar en Dry Run</strong>
        <span>Simula una tarea en modo Run sin modificar archivos ni ramas.</span>
      </button>
      <button class="lc-quick-card" data-action="quick-plan-dir">
        <strong>2. Ejecutar plan por fases</strong>
        <span>Carga una carpeta de <code>planes ollama local/</code> con N fases.</span>
      </button>
      <button class="lc-quick-card" data-action="quick-tests">
        <strong>3. Generar tests unitarios</strong>
        <span>Usa tu modelo arquitecto para escribir y validar tests.</span>
      </button>
      <button class="lc-quick-card" data-action="quick-models">
        <strong>4. Configurar tus modelos</strong>
        <span>Revisa qué modelos tienes en Ollama y asigna roles.</span>
      </button>
    </div>
    <div class="lc-tip-box" style="justify-content:center;flex-wrap:wrap;gap:8px;margin-top:8px">
      <span>¿Quieres seguir el proyecto o aportar código?</span>
      <a href="#" data-action="open-link" data-url="https://github.com/AfroControl/Ollama-Local-Coder" style="color:var(--lc-accent-text);font-weight:600">GitHub: Ollama-Local-Coder ↗</a>
      <span>·</span>
      <a href="#" data-action="open-link" data-url="https://github.com/AfroControl/ollama-local-mcp" style="color:var(--lc-accent-text)">Servidor MCP ↗</a>
    </div>
  `;
}

function renderTimeline(state: AppState): string {
  const s = state.activeSession;
  if (!s) {
    return `
      <div class="lc-timeline">
        <div class="lc-empty" style="max-width:600px">
          <h3>Bienvenido a Local Coder</h3>
          <p>Crea una <strong>hoja de diálogo local</strong> para ejecutar tareas acotadas, planes de N fases desde <code>planes ollama local/</code>, tests unitarios o correcciones por log a 0 tokens en la nube.</p>
          ${renderEmptySuggestions()}
          <div class="lc-row" style="justify-content:center;margin-top:8px">
            <button class="lc-btn lc-btn-primary" data-action="new-session">+ Crear primera hoja</button>
            <button class="lc-btn" data-action="open-guide">? Ver tutorial completo</button>
          </div>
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
      ${
        msgs ||
        `<div class="lc-empty" style="max-width:600px">
          <p><strong>Hoja lista.</strong> Carga tu repositorio arriba o elige una sugerencia rápida:</p>
          ${renderEmptySuggestions()}
        </div>`
      }
      ${liveBar}
    </div>
  `;
}

function renderModeTip(state: AppState, mode: string): string {
  if (!state.showTips) {
    return `<div style="display:flex;justify-content:flex-end"><button class="lc-icon-btn" data-action="toggle-tips">Mostrar sugerencias</button></div>`;
  }
  const tips: Record<string, string> = {
    run: 'Sugerencia (Run): funciona mejor con 1–3 archivos y un Verify cmd claro. Usa Dry Run la primera vez para revisar el plan.',
    'plan-dir': 'Sugerencia (Plan Dir): divide planes largos en N archivos .md (<=120 líneas) dentro de planes ollama local/. Usa "Desde fase X" para retomar.',
    test: 'Sugerencia (Tests): deja vacía la ruta de salida para usar la convención estándar. Añade Verify cmd para auto-corregir tests si fallan.',
    fix: 'Sugerencia (Fix Log): activa el switch Web arriba si el error viene de una librería reciente (requiere TAVILY_API_KEY o BRAVE_API_KEY).',
  };
  return `
    <div class="lc-tip-box">
      <span>💡 ${esc(tips[mode] || tips.run)}</span>
      <span style="display:inline-flex;align-items:center;gap:8px;white-space:nowrap">
        <a href="#" data-action="open-link" data-url="https://github.com/AfroControl/Ollama-Local-Coder" title="Seguir el proyecto o aportar código en GitHub" style="color:var(--lc-accent-text)">GitHub ↗</a>
        <button class="lc-icon-btn" title="Ocultar cuadros de sugerencia" data-action="toggle-tips">Ocultar</button>
      </span>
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
        ${renderModeTip(state, mode)}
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
        ${renderModeTip(state, mode)}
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
        ${renderModeTip(state, mode)}
        <div class="lc-row">
          <input class="lc-input lc-row-grow" id="lc-log-file" placeholder="/ruta/al/error.log" value="${esc(state.composerLogFile)}" />
          <button class="lc-btn lc-btn-primary" data-action="start-job" ${busy ? 'disabled' : ''}>Diagnosticar y Corregir</button>
        </div>
      </div>
    `;
  }

  return `
    <div class="lc-composer">
      ${renderModeTip(state, mode)}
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

function renderGuideModal(state: AppState): string {
  if (!state.guideModal?.open) return '';
  const tab = state.guideModal.tab || 'start';
  const tiers = state.modelCatalog?.hardwareTiers || [];
  let body = '';

  if (tab === 'start') {
    body = `
      <p><strong>Local Coder</strong> te da hojas de diálogo persistentes en local (<strong>0 tokens en la nube</strong>), guardadas en <code>~/.local/share/ollama-local-coder/sessions/</code> y compartidas con <code>local-coder ui</code> (Android Studio / navegador).</p>
      <ol style="padding-left:18px;line-height:1.6">
        <li><strong>Hojas (izquierda):</strong> usa 1 hoja por feature, bug o plan. Puedes renombrar, fijar, archivar o buscar.</li>
        <li><strong>Repo + Cargar:</strong> elige el directorio Git. Si el árbol está <code>dirty</code>, se bloquea la edición por seguridad.</li>
        <li><strong>Verify cmd:</strong> pon tu comando de prueba (ej. <code>node --test</code> o <code>./gradlew test</code>). Si falla 3 veces, se revierte el paso.</li>
        <li><strong>Dry Run:</strong> prueba primero sin crear rama ni escribir archivos.</li>
        <li><strong>Aprobar plan:</strong> el modelo arquitecto propone pasos; tú decides <em>Aprobar y crear rama</em> o <em>Cancelar</em>.</li>
        <li><strong>Ver Diff:</strong> revisa todos los cambios de la rama <code>local-coder/*</code>. Nunca toca <code>main</code> ni hace <code>git push</code>.</li>
      </ol>
      <div class="lc-tip-box" style="margin-top:12px;align-items:flex-start;flex-direction:column;gap:5px">
        <strong>🎨 Opcional: ver tus agentes en vivo con Pixel Agents</strong>
        <span><strong>Dónde encontrarlo:</strong> extensión <strong>Pixel Agents</strong> en VS Code / Open VSX Marketplace (<a href="#" data-action="open-link" data-url="https://github.com/pablodelucca/pixel-agents" style="color:var(--lc-accent-text)">github.com/pablodelucca/pixel-agents</a>).</span>
        <span><strong>¿Hay que configurar algo?</strong> Sí, 2 pasos rápidos: (1) instala la extensión y abre su panel (activa <em>Watch All Sessions</em> y desactiva <em>Ghost Headless Agents</em> en sus settings para ver los avatares nítidos); (2) confirma <code>"OLLAMA_PIXEL_AGENTS": "true"</code> en el <code>mcp_config.json</code> de <code>ollama-local-mcp</code>. Con eso aparecerán los avatares locales (<code>🟢</code>) trabajando en vivo (y con su <code>hooks.json</code> también el agente de la nube <code>🔵</code>).</span>
      </div>
      <div class="lc-tip-box" style="margin-top:8px;justify-content:flex-start;flex-wrap:wrap;gap:6px">
        <span>⭐ Sigue el proyecto o aporta mejoras/PRs en</span>
        <a href="#" data-action="open-link" data-url="https://github.com/AfroControl/Ollama-Local-Coder" style="color:var(--lc-accent-text);font-weight:600">github.com/AfroControl/Ollama-Local-Coder ↗</a>
      </div>
    `;
  } else if (tab === 'modes') {
    body = `
      <table class="lc-table">
        <thead><tr><th>Modo</th><th>Cuándo usarlo</th><th>Qué hace</th></tr></thead>
        <tbody>
          <tr><td><strong>Run</strong></td><td>Tareas puntuales de 1–3 archivos</td><td>Discover → Extract → Plan → Aprobar → Parches SEARCH/REPLACE → Verify → Revisión final.</td></tr>
          <tr><td><strong>Plan Dir</strong></td><td>Planes grandes en N archivos <code>.md</code></td><td>Lee <code>planes ollama local/&lt;Nombre&gt;/</code>, permite elegir fases o retomar desde fase X en una sola rama.</td></tr>
          <tr><td><strong>Tests 14B</strong></td><td>Agregar cobertura unitaria</td><td>Usa tu modelo arquitecto para escribir tests y auto-corregirlos hasta 2 intentos con Verify cmd.</td></tr>
          <tr><td><strong>Fix Log</strong></td><td>Crashes o errores de compilación</td><td>Resume el <code>.log</code>, ubica archivos/líneas, aplica parche y recompila. Con <code>Web</code> busca el error online.</td></tr>
        </tbody>
      </table>
    `;
  } else if (tab === 'cloud') {
    body = `
      <p>El flujo ideal combina un modelo grande en la nube (Gemini / Claude) como arquitecto con tus modelos locales como ejecutores a costo $0:</p>
      <ol style="padding-left:18px;line-height:1.6">
        <li>Diseña la arquitectura en tu chat de Gemini/Claude.</li>
        <li>Al aprobar, pídele: <em>"Exporta este plan en N fases para Local Coder usando coder_export_plan_folder"</em>.</li>
        <li>Abre <strong>Local Coder</strong> → modo <strong>Plan Dir</strong> → pulsa <strong>Actualizar</strong> → selecciona el plan y ejecútalo.</li>
        <li>Si un paso se bloquea en panel lateral (<code>aux_pane</code>), pulsa <strong>Adjuntar al chat</strong> para destrabar solo ese punto con la nube.</li>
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
      <p><strong>Funciona con cualquier modelo que tengas en Ollama</strong> — no está atado a una laptop específica. Pulsa <strong>⚙ Modelos</strong> arriba para detectar los tuyos y asignar roles.</p>
      <table class="lc-table">
        <thead><tr><th>Hardware</th><th>Editor rápido</th><th>Arquitecto / Revisor</th><th>num_ctx</th><th>Notas</th></tr></thead>
        <tbody>${tierRows}</tbody>
      </table>
      <div class="lc-tip-box" style="margin-top:12px;align-items:flex-start;flex-direction:column;gap:5px">
        <strong>🔌 ¿Usas modelos locales fuera de Ollama (LM Studio, llama.cpp, vLLM)?</strong>
        <span>Hoy <code>ollama-local-coder</code> / <code>ollama-local-mcp</code> usan la API nativa de Ollama (<code>/api/generate</code>, <code>/api/tags</code>, <code>/api/embed</code>), así que servidores solo OpenAI-compatibles (<code>/v1/chat/completions</code>) no conectan directo todavía.</span>
        <span>Si ya tienes archivos <code>.gguf</code> descargados, puedes importarlos a Ollama <strong>sin volver a descargarlos</strong>: crea un <code>Modelfile</code> con <code>FROM /ruta/al/modelo.gguf</code> y ejecuta <code>ollama create mi-modelo -f Modelfile</code>.</span>
      </div>
    `;
  }

  return `
    <div class="lc-modal-backdrop" data-action="close-guide">
      <div class="lc-modal" data-stop="1">
        <div class="lc-modal-head">
          <strong>Guía de Local Coder</strong>
          <button class="lc-btn lc-btn-sm" data-action="close-guide">Cerrar</button>
        </div>
        <div class="lc-modal-body">
          <div class="lc-guide-tabs">
            <button class="lc-tab ${tab === 'start' ? 'active' : ''}" data-action="guide-tab" data-tab="start">Primeros pasos</button>
            <button class="lc-tab ${tab === 'modes' ? 'active' : ''}" data-action="guide-tab" data-tab="modes">4 Modos</button>
            <button class="lc-tab ${tab === 'cloud' ? 'active' : ''}" data-action="guide-tab" data-tab="cloud">Gemini / Claude</button>
            <button class="lc-tab ${tab === 'models' ? 'active' : ''}" data-action="guide-tab" data-tab="models">Modelos y tu PC</button>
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
    `<option value="">(automático del servidor MCP)</option>` +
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
          <strong>⚙ Modelos locales (Ollama)</strong>
          <button class="lc-btn lc-btn-sm" data-action="close-models">Cerrar</button>
        </div>
        <div class="lc-modal-body">
          ${
            s
              ? `<div class="lc-row" style="margin-bottom:10px">
                  <label style="flex:1;min-width:200px"><strong>Editor rápido (parches / extracción):</strong>
                    <select class="lc-select" id="lc-model-code">${modelOpts(curCode)}</select>
                  </label>
                  <label style="flex:1;min-width:200px"><strong>Arquitecto / Revisor / Tests:</strong>
                    <select class="lc-select" id="lc-model-verify">${modelOpts(curVerify)}</select>
                  </label>
                  <label style="width:140px"><strong>num_ctx:</strong>
                    <select class="lc-select" id="lc-model-ctx">
                      ${[4096, 8192, 16384].map((n) => `<option value="${n}" ${curCtx === n ? 'selected' : ''}>${n}</option>`).join('')}
                    </select>
                  </label>
                </div>
                <div class="lc-row" style="margin-bottom:12px">
                  <button class="lc-btn lc-btn-primary lc-btn-sm" data-action="save-models">Guardar en esta hoja</button>
                  <button class="lc-btn lc-btn-ok lc-btn-sm" data-action="apply-suggested-models">Aplicar recomendados (${esc(suggested.codeModel || 'n/a')} / ${esc(suggested.verifyModel || 'n/a')})</button>
                </div>`
              : `<div class="lc-tip-box" style="margin-bottom:10px">Crea o abre una hoja para guardar modelos específicos por sesión.</div>`
          }
          ${missingTips.map((t: string) => `<div class="lc-tip-box" style="margin-bottom:8px">💡 ${esc(t)}</div>`).join('')}
          <h4 style="margin:10px 0 4px">Modelos detectados en tu Ollama (${catalog.length})</h4>
          <table class="lc-table">
            <thead><tr><th>Modelo</th><th>Rol detectado</th><th>Para qué sirve</th></tr></thead>
            <tbody>${catalogRows || '<tr><td colspan="3">Ollama no reportó modelos instalados.</td></tr>'}</tbody>
          </table>
          <h4 style="margin:14px 0 4px">Guía rápida por hardware (referencia)</h4>
          <table class="lc-table">
            <thead><tr><th>VRAM / RAM</th><th>Editor sugerido</th><th>Arquitecto sugerido</th><th>num_ctx</th></tr></thead>
            <tbody>${tierRows}</tbody>
          </table>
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
    ${renderGuideModal(state)}
    ${renderModelsModal(state)}
    ${state.toast ? `<div class="lc-toast ${state.toast.isError ? 'err' : ''}">${esc(state.toast.text)}</div>` : ''}
  `;
  const timeline = document.getElementById('lc-timeline');
  if (timeline) {
    timeline.scrollTop = timeline.scrollHeight;
  }
}
