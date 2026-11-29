# 01 — Codebase Audit Summary & Baseline

Run the baseline checks below before starting Prompt `02` so you know the repo starts green:

```powershell
npm run typecheck
npm run desktop:typecheck
npm test
```

---

## Track A Findings (Redundant Code, Memory Leaks & Code Bloat)

### 1. PGlite Session Table Leak (High)
- **Files**: `src/lib/local-runtime/pglite-bootstrap.ts` (lines 91–120), `scripts/stage-local-bundle.ts` (lines 201–213)
- **Issue**: Every desktop launch generates a fresh 256-bit `sessionToken` and upserts a `Session` row with a 10-year expiry (`TEN_YEARS_MS`) for `local@titleix.local`, but never removes prior `Session` rows for that user. Over time, orphaned sessions accumulate indefinitely in PGlite.
- **Prompt**: `02-prompt-fix-pglite-session-leak-and-db-proxy.md`

### 2. Prisma Proxy Allocation Churn & Duplication (High)
- **File**: `src/lib/db.ts` (lines 84–185)
- **Issue**: `createPostgresPrisma()` and `createEmbeddedPrisma()` duplicate ~100 lines of Proxy boilerplate. Worse, every `prisma.<model>.<method>()` access allocates a brand-new `new Proxy({}, ...)` and async closure on every single query.
- **Prompt**: `02-prompt-fix-pglite-session-leak-and-db-proxy.md`

### 3. Electron Main-Process & UDS Proxy Resource Leaks (High)
- **Files**: `electron/main.ts` (lines 630–632), `electron/local-runtime.ts` (lines 108–187, 266–277)
- **Issues**:
  1. `app.on("browser-window-focus", () => Menu.setApplicationMenu(buildAppMenu()))` rebuilds the entire native `Menu` on every window focus event.
  2. `child.stdout` and `child.stderr` startup listeners stay attached forever after `READY `, retaining the startup closure and reallocating `stderrTail.slice(-2000)` on every stderr chunk.
  3. `proxyCustomSchemeToSocket` ignores `req.signal` (aborted renderer requests leave upstream `http.request` connections open) and has no socket timeout.
- **Prompt**: `03-prompt-fix-electron-memory-and-socket-leaks.md`

### 4. Triple-Duplicated Local Runtime & 260-Line Inline JS Template (High)
- **Files**: `scripts/stage-local-bundle.ts` (lines 29–291), `electron/local-runtime.ts` (lines 12–102), `src/lib/local-runtime/paths.ts`, `src/lib/local-runtime/uds-http.ts`
- **Issue**: `stage-local-bundle.ts` embeds a 260-line stringified JS script (`buildStandaloneEntryScript()`) duplicating migrations, seeding, socket probing, and server startup — and has already drifted from `pglite-bootstrap.ts`. Meanwhile, `electron/local-runtime.ts` copies path and cookie helpers from `src/lib/local-runtime/`.
- **Prompt**: `04-prompt-deduplicate-local-bundle-and-runtime-helpers.md`

### 5. React Component & API Route Redundancy (Medium)
- **Files**: `src/components/comparison-matrix.tsx`, `src/components/matrix-cell.tsx`, `src/components/triage-dashboard.tsx`, `src/app/api/cell-notes/route.ts`, `src/app/api/instrument-notes/route.ts`
- **Issues**:
  1. `ComparisonMatrix` runs 4 separate `useMemo` passes over `instruments` and duplicates the instrument card JSX from `MatrixCell`.
  2. `TriageDashboard` calls `instruments.findIndex(...)` twice per render.
  3. Note API routes duplicate JSON parsing, Zod error formatting, `DELETE ?id=` handling, and Prisma `P2003` translation.
- **Prompt**: `05-prompt-deduplicate-react-components-and-api-routes.md`

### 6. Dual Desktop Shell Bloat (Optional)
- **Files**: `electron/` vs `src-tauri/`
- **Issue**: Both Electron and Rust/Tauri shells duplicate `constants`, `security`, `window_state`, `keyring`, `local_server`, and `uds_proxy`, while `src-tauri/src/uds_proxy.rs` does not support Windows (`#[cfg(not(unix))]` returns an error).
- **Prompt**: `06-prompt-optional-prune-unused-tauri-shell.md`

---

## Track B Findings (Interactive Windows `.exe` Installer)

- `electron-builder.yml` already builds an interactive NSIS `.exe` (`oneClick: false`) and bundles Node (`ELECTRON_RUN_AS_NODE=1`), Next.js standalone, Prisma, and PGlite WASM.
- **Gap 1**: `electron/keyring.ts` (`lookupSystemKeyringSecret`) only implements `linux` and `darwin`; on `win32` it returns `null`, and nothing writes `%APPDATA%\titleix-policy-tracker\keyring.enc`.
- **Gap 2**: No NSIS `nsDialogs` wizard page (`build/installer.nsh`) exists to check Windows runtime prerequisites or prompt interactively for legislative ingest API keys (`CONGRESS_GOV_API_KEY`, `OPEN_STATES_API_KEY`, `LEGISCAN_API_KEY`, optional `LEGISCAN_SESSION_ID`).
- **Gap 3**: No in-app Electron menu dialog exists to add or rotate API keys after installation.
- **Prompts**: `07` through `10`.
