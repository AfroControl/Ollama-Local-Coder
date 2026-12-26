# ollama-local-coder

A zero-dependency Node.js ESM CLI that runs bounded coding tasks **100% locally** on top of `ollama-local-mcp` using a deterministic **14B → 7B** state machine, atomic `SEARCH/REPLACE` patching, and Git rollback safety.

## Architecture

Instead of duplicating the MCP server (~6,000 lines), `ollama-local-coder` connects to `ollama-local-mcp` over stdio JSON-RPC. It automatically inherits:

- `activity.jsonl` and `stats.json` token/latency tracking
- Pixel Agents visual updates (when enabled)
- `ollama_repo_map`, `ollama_semantic_search`, `ollama_extract` caches
- `ollama_run_and_triage` allowlisted verification runner
- `ollama_generate_tests`, `ollama_summarize_log`, and `ollama_review_changes`

### Execution Pipeline (`14B → 7B`)

1. **Discover (0 LLM tokens + optional embeddings):** resolves target files via `ollama_repo_map`, exact/basename/fuzzy matching, and `ollama_semantic_search` — preventing hallucinated paths (`ENOENT`).
2. **Extract (`qwen2.5-coder:7b`):** extracts concise signatures and line ranges via `ollama_extract`.
3. **Plan (`qwen2.5-coder:14b`):** produces a strict JSON execution plan and requests `[y/N]` confirmation (unless `--yes` or `--dry-run`).
4. **GitGuard:** checks for a clean working tree (unless `--allow-dirty`) and creates a temporary `local-coder/<slug>-<timestamp>` branch. Never commits to `main`/`master` and never pushes.
5. **Implement & Verify loop:** per step, `7B` generates atomic `SEARCH/REPLACE` edits (max 2 attempts), escalating once to `14B` if needed. Failed verification rolls back the step before retrying; exhausting retries rolls back safely and reports the blocker.
6. **Final Review (`qwen2.5-coder:14b`):** runs `ollama_review_changes` against the base commit and outputs a compact terminal or Markdown/JSON report.

## Requirements

- Node.js `>= 20.0.0` (zero npm dependencies)
- Running Ollama daemon with recommended role models:
  - Code / Editor: `qwen2.5-coder:7b`
  - Architect / Reviewer / Tests: `qwen2.5-coder:14b`
  - Embeddings (optional): `nomic-embed-text`
- `ollama-local-mcp` available locally

### MCP Server Auto-Discovery

`src/mcp-client.mjs` locates `ollama-local-mcp/server/index.mjs` in this order:

1. `OLLAMA_MCP_SERVER_PATH` environment variable (or `--mcp-server <path>`)
2. `~/.gemini/config/plugins/ollama-local/server/index.mjs`
3. `../ollama-local-mcp/server/index.mjs`
4. `../../Ollama Local MCP/ollama-local-mcp/server/index.mjs`

## Usage

```bash
# Optional global link
npm link

# 1. Implement a bounded task or Markdown spec
local-coder run "Add timeout validation to HTTP client" \
  --repo /path/to/repo \
  --spec plan.md \
  --verify "./gradlew test" \
  [--dry-run] [--yes] [--max-steps 5] [--max-minutes 15]

# 2. Generate and verify unit tests (uses 14B by default)
local-coder test src/myModule.mjs --repo /path/to/repo --verify "node --test"

# 3. Fix a bug from a crash or build log
local-coder fix --log build.log --repo /path/to/repo --verify "./gradlew compileDebugKotlin"

# 4. Scaffold a multi-phase plan folder (for Gemini/Claude micro-specs)
local-coder init-plan "My Feature Name" --dir "planes ollama local" --phases 3

# 5. Execute every phase .md sequentially on ONE shared branch + final 14B review
local-coder plan-dir "planes ollama local/My Feature Name" --repo /path/to/repo --verify "npm test" [--from-phase 2] [--phase 02-fase-2]

# 6. Open the shared local UI (same dist/app.html & session history as Antigravity MCP App)
local-coder ui --repo /path/to/repo --port 4317

# 7. Run a background queue of small tasks ($0 cloud cost)
local-coder queue tasks.json --max-minutes 30 --report queue-report.md
```

### Antigravity MCP App & Plugin (`SEP-1865`)

This repository is also a full **Antigravity Plugin** with a built-in **MCP App** (`ui://ollama-local-coder/app.html`) providing:

- Full-page sidebar tab (`Local Coder`) and side pane (`aux_pane`, without floating composer overlap)
- Persistent local dialogue sheets saved under `~/.local/share/ollama-local-coder/sessions/` (shared with `local-coder ui`)
- Async background jobs (`app_start_job` / `app_poll_job`) that survive closing/reloading the view
- Interactive plan approval cards (**Approve & branch** / **Cancel**) and diff viewer
- Handoff tool `coder_export_plan_folder` for Gemini/Claude to export **N-phase** plans straight into `planes ollama local/`
- Zero cloud tokens for UI interactions (`visibility: ["app"]`)

Build and install locally as an Antigravity plugin:

```bash
npm install
npm run build:ui
npm run install:plugin
```

For Android Studio External Tools sharing the same history, see [`docs/ANDROID_STUDIO.md`](docs/ANDROID_STUDIO.md).

### Using Your Own Models & In-App Guide

`ollama-local-coder` is **model-agnostic** — it works with any models installed in your local Ollama instance:

- Click **`? Guía`** inside the UI for the interactive 4-tab tutorial (Getting Started, 4 Modes, Gemini/Claude handoff, and Models & Hardware).
- Click **`⚙ Modelos`** inside the UI to inspect your installed models with auto-detected role badges (`Editor rápido`, `Arquitecto / Revisor`, `Visión / General`, `Embeddings`), choose per-sheet overrides, adjust `num_ctx`, or click **Aplicar recomendados**.
- Full role catalog and hardware tier table: [`docs/MODELS_AND_HARDWARE.md`](docs/MODELS_AND_HARDWARE.md).
- **Optional Pixel Agents visualization:** install **Pixel Agents** ([github.com/pablodelucca/pixel-agents](https://github.com/pablodelucca/pixel-agents)) and set `"OLLAMA_PIXEL_AGENTS": "true"` in your `ollama-local-mcp` config (see [`docs/MODELS_AND_HARDWARE.md`](docs/MODELS_AND_HARDWARE.md) for settings).
- **Non-Ollama `.gguf` models:** LM Studio / `llama.cpp` / vLLM `/v1` servers are not connected directly yet, but existing `.gguf` files can be imported into Ollama without re-downloading (`Modelfile` + `ollama create`).

### Multi-Phase Plan Folders (`planes ollama local/`)

Keep plans written by Gemini or Claude inside `planes ollama local/<Full Plan Name>/` with one short `.md` file per phase (`01-...md`, `02-...md`, ...). See [`docs/MICRO_SPEC_TEMPLATE.md`](docs/MICRO_SPEC_TEMPLATE.md) for the exact format and a ready-to-copy prompt for cloud planners.

### Opt-in Web Research (`--web`)

Web search is **disabled by default**. When enabled with `--web`, `src/web-research.mjs` fetches compact snippets from **Tavily API** or **Brave Search API**, strips HTML noise, compresses them locally with `7B` into a structured JSON summary (~400 tokens), and injects them as an **UNTRUSTED READ-ONLY WEB REFERENCE**:

```bash
# Configure either key (Tavily is preferred when both are set; override with --web-provider brave)
export TAVILY_API_KEY="tvly-..."
# or
export BRAVE_API_KEY="BSA..."

local-coder fix --log build.log --repo /path/to/repo --web --verify "./gradlew compileDebugKotlin"
```

If no API key is configured, `--web` skips gracefully without aborting the run.

### Example `tasks.json`

```json
[
  {
    "id": "tests-parser",
    "mode": "test",
    "repo": "/path/to/repo",
    "target": "src/parser.mjs",
    "verify": "node --test"
  },
  {
    "id": "fix-build-log",
    "mode": "fix",
    "repo": "/path/to/repo",
    "log": "/path/to/error.log",
    "verify": "./gradlew compileDebugKotlin"
  }
]
```

## Safety Guarantees

- **No silent file corruption:** edits use unique `SEARCH/REPLACE` blocks validated in memory before any write occurs.
- **No path traversal:** paths are strictly confined inside `--repo`, including symlink checks.
- **No branch pollution:** refuses dirty trees unless `--allow-dirty`, always works on `local-coder/*`, never touches `main`/`master`, and never runs `git push`.
- **No runaway loops:** strict per-step retries (`7B ×2 → 14B ×1`) and `--max-steps` / `--max-minutes` budgets.

## Reference Hardware Performance

Measured locally on **Intel i7 (11th gen), 32 GB RAM, RTX 3050 (4 GB VRAM), Linux**:

| Model | Role | Typical Latency (p50) | Best Fit |
|---|---|---:|---|
| `qwen2.5-coder:7b` | Extract, edit, triage | ~35 s | Fast surgical edits & retries |
| `qwen2.5-coder:14b` | Plan, escalate, tests, review | ~80 s | Planning, unit tests, final review |
| `nomic-embed-text` | Semantic code index | ~48 s *(first index)* | File discovery by concept |

Best suited for **1–3 file scoped tasks**, unit test generation, and log-driven bug fixes. Leave large coupled refactors (> 5–8 files) to cloud planning models.

## Running Tests

```bash
npm test
```

## License

MIT

## Follow & Contribute

- Star, follow updates, report issues, or open pull requests: [github.com/AfroControl/Ollama-Local-Coder](https://github.com/AfroControl/Ollama-Local-Coder)
- Companion MCP server: [github.com/AfroControl/ollama-local-mcp](https://github.com/AfroControl/ollama-local-mcp)
