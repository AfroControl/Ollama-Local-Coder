# Micro-Spec Template (`planes ollama local/`)

To keep local `7B / 14B` models accurate inside an `8192`-token context window, split any plan written by Gemini or Claude into **one short `.md` file per phase** (ideally <= 120 lines each):

```text
planes ollama local/
└── <Nombre Completo del Plan>/
    ├── 01-fase-uno.md
    ├── 02-fase-dos.md
    ├── ...
    └── NN-fase-n.md
```

*(Un plan puede tener **N fases** — tantas como necesite el objetivo real, no un número fijo. Los archivos se ejecutan en orden numérico natural: `01`, `02`, ..., `10`, ..., `NN`.)*

Run `local-coder init-plan "<Nombre Completo del Plan>" --phases <N>` (por ejemplo `--phases 5`) to scaffold the folder, or run all phases sequentially on a single `local-coder/*` branch with:

```bash
local-coder plan-dir "planes ollama local/<Nombre Completo del Plan>" --repo /path/to/repo --verify "npm test"
```

---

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

# Fase 1 — Validación de entrada en el parser

## 1. Objetivo único
Agregar validación estricta de entrada vacía o malformada en `parsePayload()` sin cambiar su salida para entradas válidas.

## 2. Archivos exactos (1–3 archivos)
- `src/parser.mjs` *(editar)*
- `tests/parser.test.mjs` *(editar o crear)*

## 3. Contrato y reglas exactas
- Firma: `export function parsePayload(raw)`
- Si `raw` es `null`, `undefined` o string vacío, lanzar `new Error('Empty payload')`.
- No cambiar el formato de retorno para payloads JSON válidos.
- Casos borde: espacios en blanco (`"   "`), JSON truncado.

## 4. Qué NO tocar
- No modificar otros módulos ni cambiar dependencias.
- No renombrar funciones existentes.

## 5. Verificación
- Comando: `node --test tests/parser.test.mjs`
```

---

## Prompt listo para pegar en Gemini o Claude

Cuando un agente en la nube ya diseñó la arquitectura, pídele exportar el plan así:

```text
Exporta este plan a la carpeta `planes ollama local/<Nombre Completo del Plan>/`,
creando N archivos `.md` numerados (uno por cada fase que realmente necesite el plan: `01-<slug>.md`, `02-<slug>.md`, ..., `NN-<slug>.md`, sin limitarse a un número fijo de fases).

Reglas estrictas para cada archivo (compatible con mi agente local ollama-local-coder):
- Máximo 120 líneas por archivo.
- Incluir frontmatter YAML con: `task`, `files` (1 a 3 rutas relativas exactas), `verify` (comando exacto), `web` (`true` solo si requiere buscar APIs recientes), `web_query` y `max_steps` (1..5).
- Incluir exactamente estas 5 secciones:
  1. Objetivo único (1–2 frases)
  2. Archivos exactos (rutas relativas)
  3. Contrato y reglas exactas (firmas, campos, casos borde)
  4. Qué NO tocar
  5. Verificación
- No incluyas explicaciones largas ni código repetitivo fuera del contrato.
```
