# Using Ollama Local Coder in Android Studio

Android Studio does not natively render Antigravity MCP Apps (`ui://` sidebars), so `ollama-local-coder` ships a **shared standalone UI (`local-coder ui`)** that serves the exact same `dist/app.html` interface and reads/writes the **exact same session history**:

```text
~/.local/share/ollama-local-coder/sessions/
```

Any dialogue sheet you start in Antigravity appears immediately when you open Local Coder UI from Android Studio (and vice versa).

## Quick Setup: External Tools

Open **Settings → Tools → External Tools** in Android Studio and add these 3 entries:

### 1. Local Coder: Open UI
- **Program:** `local-coder` *(or full path to `node` with `bin/local-coder.mjs` as first argument)*
- **Arguments:** `ui --repo "$ProjectFileDir$"`
- **Working directory:** `$ProjectFileDir$`

### 2. Local Coder: Generate Tests (14B)
- **Program:** `local-coder`
- **Arguments:** `test "$FilePathRelativeToProjectRoot$" --repo "$ProjectFileDir$" --verify "./gradlew test"`
- **Working directory:** `$ProjectFileDir$`

### 3. Local Coder: Run Plan Dir
- **Program:** `local-coder`
- **Arguments:** `plan-dir "$FilePath$" --repo "$ProjectFileDir$" --verify "./gradlew compileDebugKotlin"`
- **Working directory:** `$ProjectFileDir$`

Right-click any source file or plan folder under `local-plans/` → **External Tools** to launch it. *(Legacy `planes ollama local/` folders are also still auto-discovered.)*

## Optional Future Path: Native JetBrains ToolWindow

Because the UI is a single self-contained `dist/app.html` talking to a loopback HTTP + SSE backend, it can later be wrapped in a minimal IntelliJ/Android Studio JCEF `ToolWindow` plugin for JetBrains Marketplace without changing the core engine or session format.
