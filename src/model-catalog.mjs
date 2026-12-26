export const HARDWARE_TIERS = [
  {
    id: 'entry-4gb',
    label: '4 GB VRAM + 16–32 GB RAM',
    editor: 'qwen2.5-coder:7b (o deepseek-coder:6.7b)',
    architect: 'qwen2.5-coder:14b (con offload RAM)',
    embed: 'nomic-embed-text',
    numCtx: 8192,
    notes: 'Ideal para tareas de 1–3 archivos, tests y fixes guiados. Usa numCtx 4096–8192.',
  },
  {
    id: 'mid-8gb',
    label: '8 GB VRAM + 16–32 GB RAM',
    editor: 'qwen2.5-coder:7b',
    architect: 'qwen2.5-coder:14b',
    embed: 'nomic-embed-text',
    numCtx: 8192,
    notes: 'Buen equilibrio velocidad/calidad para planes de N fases.',
  },
  {
    id: 'high-12-16gb',
    label: '12–16 GB VRAM + 32 GB RAM',
    editor: 'qwen2.5-coder:14b (o codestral:22b)',
    architect: 'qwen2.5-coder:32b (o devstral:24b)',
    embed: 'nomic-embed-text / mxbai-embed-large',
    numCtx: 16384,
    notes: 'Soporta pasos más complejos y revisiones profundas más rápido.',
  },
  {
    id: 'pro-24gb',
    label: '24 GB+ VRAM / Apple Silicon 32–64 GB',
    editor: 'qwen2.5-coder:14b / devstral',
    architect: 'qwen2.5-coder:32b / qwen3-coder',
    embed: 'mxbai-embed-large / nomic-embed-text',
    numCtx: 16384,
    notes: 'Iteración local fluida incluso en refactors multi-archivo medianos.',
  },
];

function parseParamBillions(tag) {
  const lower = String(tag || '').toLowerCase();
  const match = lower.match(/(?:^|[:\-_])e?(\d+(?:\.\d+)?)b(?=$|[:\-_])/);
  if (!match) return null;
  const val = Number.parseFloat(match[1]);
  return Number.isFinite(val) ? val : null;
}

function isEmbedTag(lower) {
  return (
    lower.includes('nomic-embed') ||
    lower.includes('mxbai-embed') ||
    lower.includes('bge-') ||
    lower.includes('snowflake-arctic-embed') ||
    lower.includes('all-minilm') ||
    lower.includes('embed')
  );
}

function isVisionTag(lower) {
  return (
    lower.includes('llava') ||
    lower.includes('gemma4') ||
    lower.includes('qwen2.5vl') ||
    lower.includes('qwen2-vl') ||
    lower.includes('llama3.2-vision') ||
    lower.includes('minicpm-v') ||
    lower.includes('moondream') ||
    lower.includes('vision')
  );
}

function isCodeTag(lower) {
  return (
    lower.includes('coder') ||
    lower.includes('codestral') ||
    lower.includes('devstral') ||
    lower.includes('starcoder') ||
    lower.includes('codellama') ||
    lower.includes('deepseek-r1')
  );
}

/**
 * Heuristically classify any locally installed Ollama model tag into a Local Coder role.
 */
export function classifyModelTag(tag) {
  const clean = String(tag || '').trim();
  const lower = clean.toLowerCase();
  const paramsB = parseParamBillions(lower);

  if (isEmbedTag(lower)) {
    return {
      tag: clean,
      paramsB,
      role: 'embed',
      tier: 'light',
      roleLabel: 'Embeddings',
      recommendedFor: 'Búsqueda semántica local para encontrar archivos por concepto.',
    };
  }

  if (isCodeTag(lower)) {
    if (paramsB !== null && paramsB >= 12) {
      return {
        tag: clean,
        paramsB,
        role: 'architect',
        tier: 'heavy',
        roleLabel: 'Arquitecto / Revisor / Tests',
        recommendedFor: 'Planificación JSON, escalado ante errores, tests unitarios y revisión final.',
      };
    }
    return {
      tag: clean,
      paramsB,
      role: 'code',
      tier: paramsB !== null && paramsB <= 4 ? 'light' : 'medium',
      roleLabel: 'Editor rápido',
      recommendedFor: 'Extracción de código, parches SEARCH/REPLACE y reintentos rápidos.',
    };
  }

  if (isVisionTag(lower)) {
    return {
      tag: clean,
      paramsB,
      role: 'vision',
      tier: paramsB !== null && paramsB >= 12 ? 'heavy' : paramsB !== null && paramsB <= 4.5 ? 'light' : 'medium',
      roleLabel: 'Visión / General',
      recommendedFor: 'Auditorías de capturas UI, resúmenes generales y fallback conversacional.',
    };
  }

  const tier = paramsB !== null && paramsB >= 12 ? 'heavy' : paramsB !== null && paramsB <= 4 ? 'light' : 'medium';
  return {
    tag: clean,
    paramsB,
    role: 'general',
    tier,
    roleLabel: 'General',
    recommendedFor: 'Propósito general; usable como editor o arquitecto si no tienes un modelo coder.',
  };
}

function sortByParams(items, direction = 'desc') {
  return [...items].sort((a, b) => {
    const pa = a.paramsB ?? 0;
    const pb = b.paramsB ?? 0;
    return direction === 'asc' ? pa - pb : pb - pa;
  });
}

/**
 * Inspect installed Ollama models and propose the best role mapping for this machine.
 */
export function recommendModelsFromInstalled(installedModels = [], currentRoleModels = {}) {
  const uniqueTags = Array.from(
    new Set(
      (Array.isArray(installedModels) ? installedModels : [])
        .map((m) => (typeof m === 'string' ? m : m?.name || ''))
        .map((t) => t.trim())
        .filter(Boolean)
    )
  );

  const catalog = uniqueTags.map(classifyModelTag);
  const nonEmbed = catalog.filter((m) => m.role !== 'embed');
  const fastCode = sortByParams(
    catalog.filter((m) => m.role === 'code'),
    'desc'
  );
  const architects = sortByParams(
    catalog.filter((m) => m.role === 'architect'),
    'desc'
  );
  const embeds = catalog.filter((m) => m.role === 'embed');
  const visions = catalog.filter((m) => m.role === 'vision');

  const codeModel =
    fastCode[0]?.tag ||
    architects[architects.length - 1]?.tag ||
    (currentRoleModels?.code && uniqueTags.includes(currentRoleModels.code) ? currentRoleModels.code : '') ||
    sortByParams(nonEmbed, 'asc')[0]?.tag ||
    currentRoleModels?.code ||
    '';

  const verifyModel =
    architects[0]?.tag ||
    sortByParams(nonEmbed, 'desc')[0]?.tag ||
    (currentRoleModels?.verify && uniqueTags.includes(currentRoleModels.verify) ? currentRoleModels.verify : '') ||
    codeModel;

  const embedModel =
    embeds[0]?.tag ||
    (currentRoleModels?.embed && uniqueTags.includes(currentRoleModels.embed) ? currentRoleModels.embed : '');

  const visionModel =
    visions[0]?.tag ||
    (currentRoleModels?.vision && uniqueTags.includes(currentRoleModels.vision) ? currentRoleModels.vision : '');

  const missingTips = [];
  if (!embeds.length) {
    missingTips.push('No tienes modelo de embeddings: opcionalmente instala `ollama pull nomic-embed-text` (~274 MB) para búsqueda semántica.');
  }
  if (!architects.length && !fastCode.length) {
    missingTips.push('No se detectó un modelo especializado en código: puedes instalar `ollama pull qwen2.5-coder:7b` (o tu coder preferido).');
  }

  return {
    catalog,
    suggested: {
      codeModel,
      verifyModel,
      embedModel,
      visionModel,
    },
    missingTips,
    hardwareTiers: HARDWARE_TIERS,
  };
}
