# Models & Hardware Guide

`ollama-local-coder` is **model-agnostic**. It does **not** lock you into one specific model family or laptop size — it works with whatever models you already have installed in Ollama.

## How Roles Work

| Role | Purpose | Good Families |
|---|---|---|
| **Editor rápido (`codeModel`)** | Fast code extraction, surgical `SEARCH/REPLACE` edits, retry attempts | `qwen2.5-coder:7b`, `deepseek-coder:6.7b`, `starcoder2`, `codellama` |
| **Arquitecto / Revisor / Tests (`verifyModel`)** | Strict JSON planning, escalation after 2 failed retries, unit tests, final review | `qwen2.5-coder:14b`, `qwen2.5-coder:32b`, `codestral:22b`, `devstral:24b`, `deepseek-r1:14b+` |
| **Embeddings (`embedModel`)** | Optional semantic search to discover files by concept | `nomic-embed-text`, `mxbai-embed-large`, `bge-m3` |
| **Visión / General** | Optional UI screenshot audit & fallback general language | `gemma4:e4b`, `llava`, `qwen2.5vl`, `llama3.2-vision` |

*(If you only have **one** model installed, you can assign that same model to both Editor and Arquitecto.)*

## Reference Hardware Tiers

Use these tiers as a starting point, then tune `num_ctx` and run a quick `Dry Run` on your own machine:

| Hardware | Suggested Editor | Suggested Architect / Reviewer | Suggested `num_ctx` | Notes |
|---|---|---|---|---|
| **4 GB VRAM + 16–32 GB RAM** | `qwen2.5-coder:7b` | `qwen2.5-coder:14b` *(RAM offload)* | `4096–8192` | Best for 1–3 file tasks, tests, and log fixes |
| **8 GB VRAM + 16–32 GB RAM** | `qwen2.5-coder:7b` | `qwen2.5-coder:14b` | `8192` | Balanced speed/accuracy for N-phase plans |
| **12–16 GB VRAM + 32 GB RAM** | `qwen2.5-coder:14b` / `codestral:22b` | `qwen2.5-coder:32b` / `devstral:24b` | `16384` | Faster planning and deep reviews |
| **24 GB+ VRAM / Apple Silicon 32–64 GB** | `qwen2.5-coder:14b` / `devstral` | `qwen2.5-coder:32b` / `qwen3-coder` | `16384` | Comfortable local iteration on larger tasks |

## How Users Select Their Own Models

1. **In the UI (per dialogue sheet):** click **`⚙ Modelos`** in Local Coder. Every model installed in your Ollama appears with its auto-detected role badge, dropdown selectors for **Editor** and **Arquitecto / Revisor**, `num_ctx` (`4096` / `8192` / `16384`), and an **"Aplicar recomendados"** button.
2. **Globally via MCP environment variables:** set `OLLAMA_CODE_MODEL`, `OLLAMA_VERIFY_MODEL`, `OLLAMA_EMBED_MODEL`, and `OLLAMA_DEFAULT_NUM_CTX` in your `ollama-local-mcp` configuration.

## Quick Local Tuning Checklist

1. Run `ollama list` to check what models are already installed.
2. Open Local Coder → **`⚙ Modelos`** → click **Aplicar recomendados** (or pick your preferred models).
3. Start with a small **`Dry Run`** task on a clean test repo to measure latency on your machine.
4. If generation is slow or hits VRAM limits, drop `num_ctx` from `8192` to `4096` or use a lighter `7B` model for both roles.
5. Keep tasks small (1–3 files per phase) — smaller local models excel with focused micro-specs and a clear `Verify cmd`.

## Non-Ollama Local Models (LM Studio, llama.cpp, vLLM, GGUF)

Right now, `ollama-local-coder` talks through `ollama-local-mcp`, which uses the **native Ollama HTTP API** (`/api/generate`, `/api/tags`, `/api/embed`). OpenAI-compatible-only servers (`/v1/chat/completions` such as LM Studio, `llama-server`, or vLLM) do not connect directly yet.

If you already downloaded `.gguf` model files (for example in LM Studio or `llama.cpp`), you can **reuse them in Ollama without re-downloading**:

```bash
echo "FROM /path/to/your-model.gguf" > Modelfile
ollama create my-local-model -f Modelfile
```

Once imported, `my-local-model` shows up automatically inside **`⚙ Modelos`**. *(Supporting native OpenAI-compatible `/v1` endpoints is a planned option on the MCP server side if needed.)*

## Optional Visual Companion: Pixel Agents

If you want to watch animated pixel-art avatars for each local model working in real time (`🟢`) alongside your cloud agent (`🔵`):

- **Where to find it:** install the **Pixel Agents** extension (`pablodelucca.pixel-agents`) from the VS Code / Open VSX Marketplace — source: [github.com/pablodelucca/pixel-agents](https://github.com/pablodelucca/pixel-agents).
- **Is setup required?** Yes, 2 quick steps (avatars do not appear with zero config):
  1. Open the Pixel Agents panel and, in its settings, enable **Watch All Sessions** and disable **Ghost Headless Agents** so idle/local avatars stay clearly visible.
  2. Set `"OLLAMA_PIXEL_AGENTS": "true"` in your `ollama-local-mcp` `mcp_config.json` (and keep `hooks.json` enabled if you also want the cloud agent avatar `🔵`).
