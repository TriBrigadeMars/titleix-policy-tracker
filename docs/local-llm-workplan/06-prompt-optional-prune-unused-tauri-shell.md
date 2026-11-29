# 06 — Prompt (OPTIONAL): Prune Unused Rust/Tauri Shell (`src-tauri/`)

> **OPTIONAL**: Only run this prompt if you have decided to standardize on **Electron** as the single desktop shell (recommended if Windows `.exe` is your primary target, since `src-tauri/src/uds_proxy.rs` currently only supports Unix). Skip this prompt if you want to keep the Linux Tauri shell intact.

- **Track**: Track A (Codebase Hygiene — Optional)
- **Estimated Context Budget**: ~6k input tokens (fits easily in 56k)
- **Files to Read (ONLY these)**:
  1. `package.json` (~100 lines)
  2. `.gitignore` (~14 lines)
  3. `.github/workflows/desktop-linux.yml`
  4. `electron-builder.yml` (lines 40–47)
- **Files to Modify / Delete**:
  - Delete `src-tauri/` directory
  - Update `package.json`, `.gitignore`, `electron-builder.yml`, `.github/workflows/desktop-linux.yml`

---

## Copy-Paste Prompt for Local LLM

```text
You are working on the Title IX Policy Tracker repository.
Read ONLY these files first:
- package.json
- .gitignore
- .github/workflows/desktop-linux.yml
- electron-builder.yml

The maintainer has chosen Electron as the single desktop shell and wants to remove the parallel Rust/Tauri shell (`src-tauri/`) to eliminate duplicated desktop maintenance.

### Tasks
1. Delete the `src-tauri/` directory.
2. In `package.json`, remove the `tauri:dev` and `tauri:build` scripts.
3. In `.gitignore`, remove `src-tauri/target/`.
4. In `electron-builder.yml`, remove the `!src-tauri/**/*` exclusion line.
5. In `.github/workflows/desktop-linux.yml`, remove any Tauri / `cargo test` job while keeping the Electron Linux build job intact.

### Constraints
- Do NOT delete `electron/` or `scripts/stage-local-bundle.ts`.
- Do NOT break `npm test`, `npm run typecheck`, or `npm run desktop:typecheck`.

### Verification
Run and confirm all pass:
1. `npm run typecheck`
2. `npm run desktop:typecheck`
3. `npm test`

### Stop / Pause Rule
Once the verification commands above pass, summarize your changes and STOP — do not start the next prompt or make unrelated edits. If any check fails after two fix attempts or you hit a blocker, pause and report the exact error to the user.
```
