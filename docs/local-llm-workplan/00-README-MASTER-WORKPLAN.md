# Title IX Policy Tracker — Local LLM Workplan (56k Context Window)

This folder contains a complete, step-by-step workplan and a series of **self-contained prompts** engineered for a **local LLM with a 56k-token context window**.

## Objectives

1. **Track A — Codebase Hygiene (Prompts `02`–`06`)**:
   - Fix PGlite session table accumulation leak (`ensureLocalSession`).
   - Eliminate per-query Prisma `Proxy` allocation churn and duplicate wrappers (`src/lib/db.ts`).
   - Fix Electron main-process menu rebuild churn, persistent child-process startup listeners, and missing `AbortSignal`/timeout cleanup in the UDS proxy.
   - Eliminate the 260-line inline JS string template drift in `scripts/stage-local-bundle.ts` and consolidate duplicated path/cookie helpers.
   - Deduplicate React matrix/card rendering and API route validation/delete boilerplate.
   - *(Optional)* Prune the parallel Rust/Tauri shell (`src-tauri/`) if Electron is your sole desktop runtime.

2. **Track B — Interactive Windows `.exe` Installer (Prompts `07`–`10`)**:
   - Add Windows DPAPI handoff + `safeStorage` (`keyring.enc`) migration in `electron/keyring.ts`.
   - Add an interactive NSIS `nsDialogs` wizard page (`build/installer.nsh`) that checks/installs Windows runtime prerequisites (VC++ Redistributable, `%APPDATA%` directory) and prompts for legislative ingest API keys (`CONGRESS_GOV_API_KEY`, `OPEN_STATES_API_KEY`, `LEGISCAN_API_KEY`, optional `LEGISCAN_SESSION_ID`) with a skip option.
   - Add an in-app `File → Configure API Keys…` dialog so users can add or rotate keys after installation.
   - Verify `app.asar` secret isolation, build the Windows `.exe` installer, and run end-to-end smoke tests.

---

## How to Run With a 56k-Context Local LLM

- **One prompt = one fresh LLM session.** Never chain multiple prompts in the same conversation; clear context between prompts.
- **Only attach/read the files listed under `Files to Read`** in each prompt. Every prompt is budgeted to stay under **22k input tokens**, leaving **>34k tokens** for reasoning, diffs, and test output.
- **Run the verification commands** at the end of each prompt and commit (`git commit`) before moving to the next prompt.

---

## Execution Order & Token Budget

| File | Track | Scope | Est. Input Tokens | Required? |
|------|-------|-------|-------------------|-----------|
| `01-audit-summary-and-baseline.md` | Reference | Full audit findings & baseline commands | ~2k | Read first |
| `02-prompt-fix-pglite-session-leak-and-db-proxy.md` | Track A | `src/lib/db.ts`, `pglite-bootstrap.ts` + tests | ~8k | Yes |
| `03-prompt-fix-electron-memory-and-socket-leaks.md` | Track A | `electron/main.ts`, `electron/local-runtime.ts` | ~11k | Yes |
| `04-prompt-deduplicate-local-bundle-and-runtime-helpers.md` | Track A | `stage-local-bundle.ts`, `paths.ts`, `uds-http.ts`, `local-runtime.ts` | ~14k | Yes |
| `05-prompt-deduplicate-react-components-and-api-routes.md` | Track A | Matrix/Triage components & note API routes | ~15k | Yes |
| `06-prompt-optional-prune-unused-tauri-shell.md` | Track A | `src-tauri/`, `package.json`, Linux CI workflow | ~6k | **Optional** |
| `07-prompt-windows-keyring-and-dpapi-handoff.md` | Track B | `electron/keyring.ts`, `electron/main.ts` + tests | ~9k | Yes |
| `08-prompt-nsis-interactive-installer-wizard.md` | Track B | `electron-builder.yml`, `build/installer.nsh` | ~7k | Yes |
| `09-prompt-in-app-api-keys-settings-dialog.md` | Track B | `electron/main.ts`, `preload.ts`, `api-keys-dialog.html` | ~11k | Yes |
| `10a-prompt-update-pack-verification-audit.md` | Track B | `verify-desktop-pack.mjs` + unit tests (Part 1) | ~5k | Yes |
| `10b-prompt-final-build-and-smoke-audit.md` | Track B | Full Windows `.exe` build, pack gate & smoke handoff (Part 2) | ~2k | Yes |

---

## Global Verification Checklist (Run After Completing All Prompts)

```powershell
npm run typecheck
npm run desktop:typecheck
npm run lint
npm test
npm run desktop:dist:win
npm run desktop:verify-pack
```
