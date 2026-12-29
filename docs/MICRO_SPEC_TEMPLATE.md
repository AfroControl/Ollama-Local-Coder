# Micro-Spec Template (`local-plans/`)

To keep local models accurate inside an `8192`-token context window, split any plan written by Gemini or Claude into **one short `.md` file per phase** (ideally <= 120 lines each):

```text
local-plans/
└── <Full Plan Name>/
    ├── 01-phase-one.md
    ├── 02-phase-two.md
    ├── ...
    └── NN-phase-n.md
```

*(A plan can have **N phases** — as many as the real goal requires, not a fixed number. Files run in natural numeric order: `01`, `02`, ..., `10`, ..., `NN`. Legacy `planes ollama local/` folders are still auto-discovered for backwards compatibility.)*

Run `local-coder init-plan "<Full Plan Name>" --phases <N>` (for example `--phases 5`) to scaffold the folder, or run all phases sequentially on a single `local-coder/*` branch with:

```bash
local-coder plan-dir "local-plans/<Full Plan Name>" --repo /path/to/repo --verify "npm test"
```

---

> **Sizing for Local 7B/14B Models:** Aim for **1–2 files per phase** (max 3 if brand-new or `< 300` lines). **Never combine two `> 500`-line files in the same phase**, separate creating new classes/DAOs from wiring into large existing files, and keep `web: false` unless researching an external library/API.

## Phase `.md` Template

Copy this structure into each phase file (`01-...md`, `02-...md`, etc.). Files named `README.md`, `REPORT.md`, or starting with `_` / `.` are ignored automatically.

```markdown
---
task: Implement input validation helper and wire it into parser
files:
  - src/parser.mjs
  - tests/parser.test.mjs
verify: node --test tests/parser.test.mjs
web: false
web_query: ""
max_steps: 3
---

# Phase 1 — Input Validation in Parser

## 1. Single Goal
Add strict validation for empty or malformed input in `parsePayload()` without changing its return shape for valid inputs.

## 2. Exact Files (1–3 files)
- `src/parser.mjs` *(edit)*
- `tests/parser.test.mjs` *(edit or create)*

## 3. Contract & Edge Cases
- Signature: `export function parsePayload(raw)`
- If `raw` is `null`, `undefined`, or an empty string, throw `new Error('Empty payload')`.
- Keep return format unchanged for valid JSON payloads.
- Edge cases: whitespace-only strings (`"   "`), truncated JSON.

## 4. Out of Scope (Do Not Touch)
- Do not modify other modules or change dependencies.
- Do not rename existing exported functions.

## 5. Verification
- Command: `node --test tests/parser.test.mjs`
```

---

## Ready-to-Paste Prompt for Gemini or Claude

Once a cloud model finishes designing your architecture, paste this prompt:

```text
Export this plan to `local-plans/<Full Plan Name>/`, creating N numbered `.md` files
(one for each phase the plan genuinely needs: `01-<slug>.md`, `02-<slug>.md`, ..., `NN-<slug>.md`,
without restricting yourself to a fixed number of phases).

Strict rules for each file (for ollama-local-coder):
- Maximum 120 lines per file.
- Include YAML frontmatter with: `task`, `files` (1–3 exact relative paths), `verify` (exact command),
  `web` (`true` only if recent external API lookup is needed), `web_query`, and `max_steps` (1..5).
- Include exactly these 5 sections:
  1. Single Goal (1–2 sentences)
  2. Exact Files (relative paths)
  3. Contract & Edge Cases (exact signatures, fields, edge cases)
  4. Out of Scope (Do Not Touch)
  5. Verification
- Avoid long prose or unrelated code outside the contract.
```
