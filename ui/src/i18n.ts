export type UiLang = 'en' | 'es';

const LANG_KEY = 'lc_lang';

export function loadSavedLang(): UiLang {
  try {
    const raw = window.localStorage.getItem(LANG_KEY);
    return raw === 'es' ? 'es' : 'en';
  } catch {
    return 'en';
  }
}

export function saveLang(lang: UiLang): void {
  try {
    window.localStorage.setItem(LANG_KEY, lang);
  } catch {
    // Ignore storage errors inside restricted iframes
  }
}

const STRINGS: Record<UiLang, Record<string, string>> = {
  en: {
    newSheet: '+ New',
    newSheetBtn: '+ New Sheet',
    searchSheets: 'Search sheets...',
    activeTab: 'Active',
    archivedTab: 'Archived',
    noSheets: 'No sheets in this view.',
    selectProject: 'Select project…',
    browse: 'Browse…',
    browseFolder: 'Browse Folder…',
    browsePlanFolder: 'Browse Plan Folder',
    offline: 'Offline',
    diff: 'Diff',
    options: 'Options',
    verifyCmdPlaceholder: 'Verify cmd (e.g. npm test)',
    dryRun: 'Dry Run',
    web: 'Web',
    autoApprove: 'Auto-approve',
    continueOnError: 'Continue on error',
    attach: 'Attach',
    send: 'Send',
    modeRun: 'Run',
    modePlanDir: 'Plan Dir',
    modeTest: 'Tests',
    modeFix: 'Fix Log',
    emptyWelcomeSub: 'Create a dialogue sheet to run local tasks or N-phase plans from local-plans/.',
    emptySheetPrompt: 'Pick a folder or start a task below.',
    quickDryRun: 'Dry Run Task',
    quickModels: 'Models',
    selectPlanTitle: 'Select a plan folder',
    selectPlanSub: 'Browse to your repo, a local-plans/ directory, or a specific plan folder.',
    newPlan: '+ New plan',
    planNamePlaceholder: 'Full plan name',
    create: 'Create',
    pastePlanPlaceholder: 'Or paste path (e.g. /home/.../local-plans/)',
    load: 'Load',
    fromPhase: 'From phase {n}',
    runPlan: 'Run Plan',
    sourceFilePlaceholder: 'Source file (e.g. src/parser.mjs)',
    optionalOutputPlaceholder: 'Optional test output',
    overwrite: 'Overwrite',
    generateTests: 'Generate Tests (14B)',
    logFilePlaceholder: '/path/to/error.log',
    diagnoseFix: 'Diagnose & Fix',
    explicitFilesPlaceholder: 'Explicit files (comma-separated, optional)',
    optionalSpecPlaceholder: 'Optional spec .md',
    taskPlaceholder: 'Describe a scoped task (Ctrl/Cmd + Enter to run)...',
    run: 'Run',
    choosePlanFolder: 'Choose Plan Folder',
    chooseProjectFolder: 'Choose Project Folder',
    up: '↑ Up',
    go: 'Go',
    select: 'Select',
    cancel: 'Cancel',
    useThisFolder: 'Use This Folder',
    loadingFolders: 'Loading folders…',
    noSubfolders: 'No subfolders here.',
    openDirDirectly: 'Open {dir}/ directly',
    plansFound: '{n} plan(s) found',
    gitRepoReady: 'Git repo ready',
    insideRepo: 'Inside repo: {repo}',
    proposedPlan: 'Proposed Plan (14B)',
    approveBranch: 'Approve & Create Branch',
    result: 'Result',
    error: 'Error',
    working: 'Working',
    awaitingApproval: 'Awaiting approval',
    actionRequired: 'Action required',
    approvalPrompt: 'Review the proposed plan and approve to create the branch and start editing.',
    cancelling: 'Cancelling',
    activeBadge: 'active',
    phaseOf: 'Phase {cur}/{total}',
    executionProgress: 'Execution progress',
    phasesCompleted: '{done}/{total} phases',
    stepsCompleted: '{done}/{total} steps',
    branch: 'Branch',
    repoMap: 'Repo map',
    webResearch: 'Web research',
    contextExtract: 'Context extraction',
    plan14b: 'Plan (14B)',
    finalReview: 'Final Architect review (14B)',
    detailedActivity: 'Detailed activity ({n} events)',
    hideActivity: 'Hide activity',
    statusPending: 'pending',
    statusRunning: 'running',
    statusCompleted: 'completed',
    statusFailed: 'failed',
    statusRolledBack: 'rolled back',
    statusSkipped: 'skipped',
    statusDone: 'done',
    statusPartial: 'partial',
    statusCancelled: 'cancelled',
    statusDryRun: 'dry run',
    attemptOf: 'attempt {n}/3',
    escalated14b: 'escalated to 14B',
    editing: 'editing',
    applyingPatch: 'applying patch',
    verifying: 'verifying',
    committing: 'committing',
    retrying: 'retrying after error',
    switchLangTitle: 'Switch UI language (English / Español)',
    toggleSidebarHide: 'Hide sheets sidebar',
    toggleSidebarShow: 'Show sheets sidebar',
    guideTitle: 'Open step-by-step tutorial',
    modelsTitle: 'Configure local Ollama models',
    diffTitle: 'View accumulated changes on local-coder/* branch',
    phaseLabel: 'Phase {n}',
  },
  es: {
    newSheet: '+ Nueva',
    newSheetBtn: '+ Nueva hoja',
    searchSheets: 'Buscar hojas...',
    activeTab: 'Activas',
    archivedTab: 'Archivadas',
    noSheets: 'No hay hojas en esta vista.',
    selectProject: 'Elegir proyecto…',
    browse: 'Explorar…',
    browseFolder: 'Explorar carpeta…',
    browsePlanFolder: 'Explorar carpeta de planes',
    offline: 'Sin conexión',
    diff: 'Diff',
    options: 'Opciones',
    verifyCmdPlaceholder: 'Comando de verificación (ej. npm test)',
    dryRun: 'Simular',
    web: 'Web',
    autoApprove: 'Auto-aprobar',
    continueOnError: 'Continuar si falla',
    attach: 'Adjuntar',
    send: 'Enviar',
    modeRun: 'Ejecutar',
    modePlanDir: 'Plan Dir',
    modeTest: 'Pruebas',
    modeFix: 'Corregir log',
    emptyWelcomeSub: 'Crea una hoja de diálogo para ejecutar tareas locales o planes de N fases desde local-plans/.',
    emptySheetPrompt: 'Elige una carpeta o inicia una tarea abajo.',
    quickDryRun: 'Simular tarea',
    quickModels: 'Modelos',
    selectPlanTitle: 'Selecciona una carpeta de planes',
    selectPlanSub: 'Explora hasta tu repo, una carpeta local-plans/ o un plan específico.',
    newPlan: '+ Nuevo plan',
    planNamePlaceholder: 'Nombre completo del plan',
    create: 'Crear',
    pastePlanPlaceholder: 'O pega la ruta (ej. /home/.../local-plans/)',
    load: 'Cargar',
    fromPhase: 'Desde fase {n}',
    runPlan: 'Ejecutar Plan',
    sourceFilePlaceholder: 'Archivo fuente (ej. src/parser.mjs)',
    optionalOutputPlaceholder: 'Salida de pruebas (opcional)',
    overwrite: 'Sobrescribir',
    generateTests: 'Generar pruebas (14B)',
    logFilePlaceholder: '/ruta/al/error.log',
    diagnoseFix: 'Diagnosticar y corregir',
    explicitFilesPlaceholder: 'Archivos explícitos (separados por coma, opcional)',
    optionalSpecPlaceholder: 'Spec .md (opcional)',
    taskPlaceholder: 'Describe una tarea acotada (Ctrl/Cmd + Enter para ejecutar)...',
    run: 'Ejecutar',
    choosePlanFolder: 'Elegir carpeta de planes',
    chooseProjectFolder: 'Elegir carpeta del proyecto',
    up: '↑ Subir',
    go: 'Ir',
    select: 'Elegir',
    cancel: 'Cancelar',
    useThisFolder: 'Usar esta carpeta',
    loadingFolders: 'Cargando carpetas…',
    noSubfolders: 'No hay subcarpetas aquí.',
    openDirDirectly: 'Abrir {dir}/ directamente',
    plansFound: '{n} plan(es) encontrados',
    gitRepoReady: 'Repositorio Git listo',
    insideRepo: 'Dentro de repo: {repo}',
    proposedPlan: 'Plan propuesto (14B)',
    approveBranch: 'Aprobar y crear rama',
    result: 'Resultado',
    error: 'Error',
    working: 'Trabajando',
    awaitingApproval: 'Esperando aprobación',
    actionRequired: 'Requiere aprobación',
    approvalPrompt: 'Revisa el plan propuesto y aprueba para crear la rama y comenzar a editar.',
    cancelling: 'Cancelando',
    activeBadge: 'activo',
    phaseOf: 'Fase {cur}/{total}',
    executionProgress: 'Progreso de ejecución',
    phasesCompleted: '{done}/{total} fases',
    stepsCompleted: '{done}/{total} pasos',
    branch: 'Rama',
    repoMap: 'Mapa del repo',
    webResearch: 'Consulta web',
    contextExtract: 'Extracción de contexto',
    plan14b: 'Plan (14B)',
    finalReview: 'Revisión final del Arquitecto (14B)',
    detailedActivity: 'Actividad detallada ({n} eventos)',
    hideActivity: 'Ocultar actividad',
    statusPending: 'pendiente',
    statusRunning: 'en curso',
    statusCompleted: 'completado',
    statusFailed: 'fallido',
    statusRolledBack: 'revertido',
    statusSkipped: 'omitido',
    statusDone: 'listo',
    statusPartial: 'parcial',
    statusCancelled: 'cancelado',
    statusDryRun: 'simulado',
    attemptOf: 'intento {n}/3',
    escalated14b: 'escalado a 14B',
    editing: 'editando',
    applyingPatch: 'aplicando parche',
    verifying: 'verificando',
    committing: 'guardando commit',
    retrying: 'reintentando tras error',
    switchLangTitle: 'Cambiar idioma de la interfaz (English / Español)',
    toggleSidebarHide: 'Ocultar barra lateral de hojas',
    toggleSidebarShow: 'Mostrar barra lateral de hojas',
    guideTitle: 'Abrir guía paso a paso',
    modelsTitle: 'Configurar modelos locales de Ollama',
    diffTitle: 'Ver cambios acumulados en la rama local-coder/*',
    phaseLabel: 'Fase {n}',
  },
};

export function t(lang: UiLang, key: string, vars?: Record<string, string | number>): string {
  let text = STRINGS[lang]?.[key] ?? STRINGS.en[key] ?? key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v));
    }
  }
  return text;
}

export function formatDuration(ms: number): string {
  const safe = Math.max(0, Math.floor((ms || 0) / 1000));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function formatStageLabel(lang: UiLang, stage: string, detail: Record<string, any> = {}): string {
  const model = detail?.model ? String(detail.model) : '';
  const attempt = detail?.attempt ? ` (${t(lang, 'attemptOf', { n: detail.attempt })})` : '';
  const isEscalated = detail?.role === 'verify' && Number(detail?.attempt || 0) >= 3;
  const cmd = detail?.command ? String(detail.command) : '';
  const isEs = lang === 'es';

  switch (stage) {
    case 'job_started':
      return isEs ? 'Iniciando ejecución local…' : 'Starting local run…';
    case 'plan_dir_loaded':
      return isEs ? 'Plan cargado, preparando rama de trabajo…' : 'Plan loaded, preparing work branch…';
    case 'phase_start':
      return isEs
        ? `Iniciando fase ${detail.phaseIndex || ''}${detail.fileName ? `: ${detail.fileName}` : ''}…`
        : `Starting phase ${detail.phaseIndex || ''}${detail.fileName ? `: ${detail.fileName}` : ''}…`;
    case 'phase_done':
      return isEs
        ? `Fase completada (${detail.status || 'ok'}).`
        : `Phase finished (${detail.status || 'ok'}).`;
    case 'discover_start':
      return isEs ? 'Mapeando archivos del repositorio…' : 'Mapping repository files…';
    case 'discover_done':
      return isEs ? 'Mapa del repositorio listo.' : 'Repository map ready.';
    case 'web_research_start':
      return isEs ? 'Consultando referencias web…' : 'Running web research…';
    case 'web_research_done':
    case 'web_research_warning':
      return isEs ? 'Consulta web finalizada.' : 'Web research finished.';
    case 'extract_start':
      return isEs
        ? `Extrayendo contexto${model ? ` con ${model}` : ''}…`
        : `Extracting context${model ? ` with ${model}` : ''}…`;
    case 'extract_done':
    case 'extract_warning':
      return isEs ? 'Extracción de contexto lista.' : 'Context extraction complete.';
    case 'plan_start':
      return isEs
        ? `Diseñando plan${model ? ` con ${model}` : ''}…`
        : `Designing plan${model ? ` with ${model}` : ''}…`;
    case 'plan_done':
      return isEs ? 'Plan listo.' : 'Plan ready.';
    case 'awaiting_approval':
      return isEs ? 'Esperando tu aprobación para crear la rama y editar.' : 'Waiting for your approval to create the branch and edit.';
    case 'plan_approved':
      return isEs ? 'Plan aprobado. Preparando rama…' : 'Plan approved. Preparing branch…';
    case 'branch_ready':
      return isEs
        ? `Rama lista: ${detail.branch || ''}`
        : `Branch ready: ${detail.branch || ''}`;
    case 'step_attempt_start':
      if (isEscalated) {
        return isEs
          ? `Escalando a Arquitecto${model ? ` (${model})` : ''}${attempt}…`
          : `Escalating to Architect${model ? ` (${model})` : ''}${attempt}…`;
      }
      return isEs
        ? `Generando parche${model ? ` con ${model}` : ''}${attempt}…`
        : `Generating patch${model ? ` with ${model}` : ''}${attempt}…`;
    case 'patch_apply_start':
      return isEs ? 'Aplicando cambios de forma atómica…' : 'Applying patch atomically…';
    case 'verify_start':
      return isEs
        ? `Ejecutando verificación${cmd ? `: ${cmd}` : ''}…`
        : `Running verification${cmd ? `: ${cmd}` : ''}…`;
    case 'commit_start':
      return isEs ? 'Guardando commit de control…' : 'Creating checkpoint commit…';
    case 'step_committed':
      return isEs ? 'Paso guardado correctamente.' : 'Step committed successfully.';
    case 'step_dry_run_ok':
      return isEs ? 'Simulación de paso completada.' : 'Step dry run complete.';
    case 'step_attempt_failed':
      return isEs
        ? `Intento fallido${detail.error ? `: ${String(detail.error).slice(0, 90)}` : ''}`
        : `Attempt failed${detail.error ? `: ${String(detail.error).slice(0, 90)}` : ''}`;
    case 'step_rolled_back':
      return isEs ? 'Paso revertido para mantener el repo limpio.' : 'Step rolled back to keep repo clean.';
    case 'review_start':
      return isEs
        ? `Ejecutando revisión final${model ? ` con ${model}` : ''}…`
        : `Running final review${model ? ` with ${model}` : ''}…`;
    case 'review_done':
      return isEs ? `Revisión final lista (${detail.risk || 'ok'}).` : `Final review complete (${detail.risk || 'ok'}).`;
    case 'review_warning':
      return isEs ? 'Revisión final omitida con advertencia.' : 'Final review completed with warning.';
    case 'generate_tests_start':
      return isEs ? `Generando pruebas para ${detail.source || ''}…` : `Generating tests for ${detail.source || ''}…`;
    case 'summarize_log_start':
      return isEs ? 'Resumiendo archivo de log…' : 'Summarizing log file…';
    case 'cancel_requested':
      return isEs ? 'Cancelación solicitada…' : 'Cancellation requested…';
    case 'job_finished':
      return isEs ? `Finalizado (${detail.status || 'completed'}).` : `Finished (${detail.status || 'completed'}).`;
    default:
      return stage.replace(/_/g, ' ');
  }
}
