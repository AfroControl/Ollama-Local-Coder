# ollama-local-coder

A local coding studio **MCP App, Antigravity Plugin, and zero-runtime-dependency Node.js CLI** powered by [Ollama](https://ollama.com) and [`ollama-local-mcp`](https://github.com/AfroControl/ollama-local-mcp) — featuring persistent dialogue sheets, a deterministic **Architect → Editor** state machine, atomic `SEARCH/REPLACE` patching, and automatic Git rollback safety.

![Ollama Local Coder studio UI preview](assets/preview-studio.svg)

![View Diff and Local Models catalog preview](assets/preview-diff-models.svg)

*(Both previews mirror the real `dist/app.html` single-file UI built into the plugin and `local-coder ui`.)*

---

## 2-Minute Quickstart

Clone both companion repos side-by-side (auto-discovery finds `ollama-local-mcp` automatically with **zero manual path config**):

```bash
# 1. Pull your preferred local models in Ollama (or reuse any coding model you already have)
ollama pull qwen2.5-coder:7b
ollama pull qwen2.5-coder:14b
ollama pull nomic-embed-text

# 2. Clone both repos side-by-side
git clone https://github.com/AfroControl/ollama-local-mcp.git
git clone https://github.com/AfroControl/Ollama-Local-Coder.git

# 3. Build the self-contained UI bundle (~275 KB, zero external assets)
cd Ollama-Local-Coder/ollama-local-coder
npm install
npm run build:ui

# 4a. Install as an Antigravity Plugin (sidebar tab + side pane MCP App)
npm run install:plugin

# 4b. Or launch the standalone UI directly (works in Android Studio & any browser)
node bin/local-coder.mjs ui --repo /path/to/your/repo
```

> **Tip:** Open **`? Guide`** inside the UI for the interactive 4-tab tutorial, or **`⚙ Models`** to inspect and assign your own installed Ollama models per dialogue sheet.

---

## Why Use It?

- **Zero cloud tokens for local loops:** run scoped tasks, N-phase plans, unit tests, and log-driven bug fixes on your own machine while keeping clean, persistent dialogue sheets (`~/.local/share/ollama-local-coder/sessions/`) separate from cloud chats.
- **Deterministic state machine, not runaway ReAct loops:**
  1. **Discover** (0 LLM tokens + optional embeddings via `ollama_repo_map` & `ollama_semantic_search`)
  2. **Extract** (Fast Editor reads exact signatures and line ranges)
  3. **Plan** (Architect produces a strict JSON plan and pauses for **Approve & Create Branch**)
  4. **Implement & Verify** (Fast Editor ×2 attempts → Architect escalation ×1 → automatic step rollback on failure)
  5. **Final Review** (Architect audits the branch diff and reports risk level)
- **Cloud-to-Local Handoff:** plan architecture in Gemini or Claude, export **N phase files** straight into `local-plans/<Plan Name>/01-...md .. NN-...md` with `coder_export_plan_folder`, and execute them locally in one shared `local-coder/*` branch.
- **Model-agnostic:** works with `qwen2.5-coder`, `qwen3-coder`, `deepseek-coder`, `codestral`, `devstral`, `gemma4`, and any other Ollama model you already have installed.

---

## CLI Usage

```bash
# Optional global link
npm link

# 1. Implement a scoped task or Markdown micro-spec
local-coder run "Add timeout validation to HTTP client" \
  --repo /path/to/repo \
  --spec plan.md \
  --verify "node --test" \
  [--dry-run] [--yes] [--max-steps 5] [--max-minutes 15]

# 2. Scaffold an N-phase plan folder (for Gemini/Claude micro-specs)
local-coder init-plan "My Feature Name" --dir "local-plans" --phases 3

# 3. Execute phases sequentially on ONE shared branch + single final Architect review
local-coder plan-dir "local-plans/My Feature Name" --repo /path/to/repo --verify "npm test" [--from-phase 2] [--phase 02-phase-2]

# 4. Generate and verify unit tests (uses Architect model by default)
local-coder test src/myModule.mjs --repo /path/to/repo --verify "node --test"

# 5. Fix a bug from a crash or build log
local-coder fix --log build.log --repo /path/to/repo --verify "./gradlew compileDebugKotlin"

# 6. Open the shared local UI (same dist/app.html & history as the Antigravity MCP App)
local-coder ui --repo /path/to/repo --port 4317

# 7. Run a background queue of small tasks
local-coder queue tasks.json --max-minutes 30 --report queue-report.md
```

### Multi-Phase Plan Folders (`local-plans/`)

Store plans exported by Gemini or Claude under `local-plans/<Full Plan Name>/` with one short `.md` file per phase (`01-...md`, `02-...md`, ..., `NN-...md`). Existing `planes ollama local/` folders are still auto-discovered for backwards compatibility.

See [`docs/MICRO_SPEC_TEMPLATE.md`](docs/MICRO_SPEC_TEMPLATE.md) for the exact format and a ready-to-paste prompt for cloud planners.

---

## Opt-in Web Research (`--web`)

Web search is **disabled by default**. When enabled with `--web`, `src/web-research.mjs` fetches compact snippets from **Tavily API** or **Brave Search API**, strips HTML noise, compresses them locally into structured JSON (~400 tokens), and injects them as an **UNTRUSTED READ-ONLY WEB REFERENCE**:

```bash
export TAVILY_API_KEY="tvly-..."   # preferred if both are set; override with --web-provider brave
# or
export BRAVE_API_KEY="BSA..."

local-coder fix --log build.log --repo /path/to/repo --web --verify "./gradlew compileDebugKotlin"
```

If no API key is configured, `--web` skips gracefully without aborting the run.

---

## Models, Hardware & Companions

- **In-app Model Picker (`⚙ Models`):** auto-classifies your installed Ollama models (`Fast Editor`, `Architect / Reviewer / Tests`, `Vision / General`, `Embeddings`) and lets you override roles and `num_ctx` per sheet. Full guide: [`docs/MODELS_AND_HARDWARE.md`](docs/MODELS_AND_HARDWARE.md).
- **Non-Ollama `.gguf` models:** LM Studio / `llama.cpp` / vLLM `/v1` servers are not connected directly yet, but existing `.gguf` files can be imported into Ollama without re-downloading (`Modelfile` + `ollama create`).
- **Android Studio:** run the exact same UI and shared session history via External Tools — see [`docs/ANDROID_STUDIO.md`](docs/ANDROID_STUDIO.md).
- **Optional Pixel Agents visualization:** install [Pixel Agents](https://github.com/pablodelucca/pixel-agents) and set `"OLLAMA_PIXEL_AGENTS": "true"` in your `ollama-local-mcp` config (see [`docs/MODELS_AND_HARDWARE.md`](docs/MODELS_AND_HARDWARE.md)).

### MCP Server Auto-Discovery

`src/mcp-client.mjs` locates `ollama-local-mcp/server/index.mjs` in this order:

1. `OLLAMA_MCP_SERVER_PATH` environment variable (or `--mcp-server <path>`)
2. `~/.gemini/config/plugins/ollama-local/server/index.mjs`
3. `../ollama-local-mcp/server/index.mjs`
4. `../../Ollama Local MCP/ollama-local-mcp/server/index.mjs`

---

## Safety Guarantees

- **No silent file corruption:** edits use unique `SEARCH/REPLACE` blocks validated in memory before touching disk.
- **No path traversal:** paths are strictly confined inside `--repo`, including symlink checks.
- **No branch pollution:** refuses dirty trees unless `--allow-dirty`, always works on `local-coder/*`, never touches `main`/`master`, and never runs `git push`.
- **No runaway loops:** strict per-step retries (`Editor ×2 → Architect ×1`) and `--max-steps` / `--max-minutes` budgets.
- **Zero runtime dependencies:** `@modelcontextprotocol/ext-apps` and `esbuild` are `devDependencies` used only to bundle `dist/app.html`.

---

## Running Tests

```bash
npm run test:all
```

---

## Follow & Contribute

- Star, follow updates, report issues, or open pull requests: [github.com/AfroControl/Ollama-Local-Coder](https://github.com/AfroControl/Ollama-Local-Coder)
- Companion MCP server: [github.com/AfroControl/ollama-local-mcp](https://github.com/AfroControl/ollama-local-mcp)

## License

MIT
