---
name: ollama-local-coder
description: Hand off N-phase implementation plans from cloud models (Gemini/Claude) to the local Ollama Local Coder studio MCP App and CLI (`local-plans/`).
---

# Ollama Local Coder

Use the `ollama-local-coder` plugin (`coder` MCP server) to:

1. **Open the local studio UI** with `open_local_coder` (available full-page in the left sidebar as **Local Coder** and in the side pane `+` menu).
2. **Export N-phase plans for local execution** using `coder_export_plan_folder`:
   - Pass `plan_name` (full readable name), optional `repo_dir`, and `phases` (**N phases** — as many as the plan actually needs, each <= 120 lines, 1–3 exact relative file paths, explicit `verify` command, and `web: true` only when external API lookup is needed).
   - Files are written under `local-plans/<Plan Name>/01-...md .. NN-...md` and appear automatically in Local Coder's **Plan Dir** view (legacy `planes ollama local/` folders are also still auto-discovered).
3. **Check local status** with `coder_status` (Ollama reachability, role models, session store path, active jobs).

When exporting a plan, keep each phase focused on a single testable goal with exact relative paths, function signatures/contracts, what NOT to touch, and the exact verification command (`node --test`, `./gradlew test`, etc.).
