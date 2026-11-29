# 09 — Prompt: In-App "Configure API Keys…" Dialog in Electron

- **Track**: Track B (Interactive Windows `.exe` Installer)
- **Estimated Context Budget**: ~11k input tokens (fits easily in 56k)
- **Files to Read (ONLY these)**:
  1. `electron/main.ts` (~649 lines)
  2. `electron/preload.ts`
  3. `electron/keyring.ts` (~133+ lines)
  4. `package.json` (lines 30–46 only, for `desktop:copy-assets`)
- **Files to Modify / Create**:
  - `electron/api-keys-dialog.html` (NEW)
  - `electron/api-keys-preload.ts` (NEW)
  - `electron/main.ts`
  - `package.json` (copy `api-keys-dialog.html` in `desktop:copy-assets`)

---

## Copy-Paste Prompt for Local LLM

```text
You are working on the Title IX Policy Tracker repository.
Read ONLY these files first:
- electron/main.ts
- electron/preload.ts
- electron/keyring.ts
- package.json (lines 30-46)

### Goal
Users who skip API key entry during the `.exe` installer — or need to rotate keys later — need a clean, secure way to manage their legislative ingest API keys inside the desktop app.

### Tasks
1. Create `electron/api-keys-dialog.html`:
   - Clean, self-contained HTML/CSS/JS modal UI (no external CDN links; strict CSP `default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'`).
   - Inputs (type="password" for keys, type="text" for session ID) for:
     - `CONGRESS_GOV_API_KEY`
     - `OPEN_STATES_API_KEY`
     - `LEGISCAN_API_KEY`
     - `LEGISCAN_SESSION_ID`
   - Shows a status indicator per key (`Configured` / `Not set`) without ever pre-filling or exposing existing secret values back to the renderer!
   - Buttons: **Save & Restart Local Server** and **Cancel**.
2. Create `electron/api-keys-preload.ts` (contextIsolated, sandboxed) exposing a minimal `window.apiKeysBridge` with:
   - `getStatus(): Promise<Record<IngestKeyName, boolean>>`
   - `saveKeys(updates: Partial<Record<IngestKeyName, string>>): Promise<{ ok: boolean; error?: string }>`
   - `close(): void`
3. In `electron/main.ts`:
   - Add a `File → Configure API Keys…` menu item (only enabled in local mode).
   - Register IPC handlers (`api-keys:status`, `api-keys:save`, `api-keys:close`) scoped to the settings modal window.
   - `api-keys:save` merges non-empty updates with existing `keyring.enc` (via `readEncryptedKeyringFallback` + `writeEncryptedKeyringFallback` using `safeStorage`), then restarts `localServer` cleanly (`await localServer.stop()`, re-read keyring env, `startManagedLocalServer(...)`) and reloads `mainWindow`.
4. Update `package.json` `desktop:copy-assets` so `electron/api-keys-dialog.html` is copied into `electron-dist/api-keys-dialog.html` alongside `offline.html`.

### Constraints
- NEVER send raw API key values from the main process to the renderer; only send booleans (`configured: true | false`).
- Keep `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true` on the settings `BrowserWindow`.
- Do NOT add any new npm dependencies.

### Verification
Run and confirm all pass:
1. `npm run desktop:typecheck`
2. `npm run desktop:compile`
3. `npm run desktop:copy-assets`
4. `npm test`

### Stop / Pause Rule
Once the verification commands above pass, summarize your changes and STOP — do not start the next prompt or make unrelated edits. If any check fails after two fix attempts or you hit a blocker, pause and report the exact error to the user.
```
