export const HARDWARE_TIERS = [
  {
    id: 'entry-4gb',
    label: '4 GB VRAM + 16–32 GB RAM',
    editor: 'qwen2.5-coder:7b (or deepseek-coder:6.7b)',
    architect: 'qwen2.5-coder:14b (with RAM offload)',
    embed: 'nomic-embed-text',
    numCtx: 8192,
    notes: 'Best for 1–3 file tasks, unit tests, and guided log fixes. Use numCtx 4096–8192.',
  },
  {
    id: 'mid-8gb',
    label: '8 GB VRAM + 16–32 GB RAM',
    editor: 'qwen2.5-coder:7b',
    architect: 'qwen2.5-coder:14b',
    embed: 'nomic-embed-text',
    numCtx: 8192,
    notes: 'Balanced speed and accuracy for N-phase plans.',
  },
  {
    id: 'high-12-16gb',
    label: '12–16 GB VRAM + 32 GB RAM',
    editor: 'qwen2.5-coder:14b (or codestral:22b)',
    architect: 'qwen2.5-coder:32b (or devstral:24b)',
    embed: 'nomic-embed-text / mxbai-embed-large',
    numCtx: 16384,
    notes: 'Handles complex steps and deep reviews faster.',
  },
  {
    id: 'pro-24gb',
    label: '24 GB+ VRAM / Apple Silicon 32–64 GB',
    editor: 'qwen2.5-coder:14b / devstral',
    architect: 'qwen2.5-coder:32b / qwen3-coder',
    embed: 'mxbai-embed-large / nomic-embed-text',
    numCtx: 16384,
    notes: 'Smooth local iteration even on medium multi-file refactors.',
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
      recommendedFor: 'Local semantic search to discover files by concept.',
    };
  }

  if (isCodeTag(lower)) {
    if (paramsB !== null && paramsB >= 12) {
      return {
        tag: clean,
        paramsB,
        role: 'architect',
        tier: 'heavy',
        roleLabel: 'Architect / Reviewer / Tests',
        recommendedFor: 'Strict JSON planning, retry escalation, unit tests, and final review.',
      };
    }
    return {
      tag: clean,
      paramsB,
      role: 'code',
      tier: paramsB !== null && paramsB <= 4 ? 'light' : 'medium',
      roleLabel: 'Fast Editor',
      recommendedFor: 'Code extraction, surgical SEARCH/REPLACE patches, and fast retries.',
    };
  }

  if (isVisionTag(lower)) {
    return {
      tag: clean,
      paramsB,
      role: 'vision',
      tier: paramsB !== null && paramsB >= 12 ? 'heavy' : paramsB !== null && paramsB <= 4.5 ? 'light' : 'medium',
      roleLabel: 'Vision / General',
      recommendedFor: 'UI screenshot audits, general summaries, and fallback reasoning.',
    };
  }

  const tier = paramsB !== null && paramsB >= 12 ? 'heavy' : paramsB !== null && paramsB <= 4 ? 'light' : 'medium';
  return {
    tag: clean,
    paramsB,
    role: 'general',
    tier,
    roleLabel: 'General',
    recommendedFor: 'General-purpose model; usable as editor or architect if no coder model is installed.',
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
    missingTips.push('No embedding model detected: optionally run `ollama pull nomic-embed-text` (~274 MB) for semantic file discovery.');
  }
  if (!architects.length && !fastCode.length) {
    missingTips.push('No dedicated coding model detected: consider running `ollama pull qwen2.5-coder:7b` (or your preferred coder model).');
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
