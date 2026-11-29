# 07 — Prompt: Windows Keyring & DPAPI Handoff (`electron/keyring.ts`)

- **Track**: Track B (Interactive Windows `.exe` Installer)
- **Estimated Context Budget**: ~9k input tokens (fits easily in 56k)
- **Files to Read (ONLY these)**:
  1. `electron/keyring.ts` (~133 lines)
  2. `electron/keyring.test.ts`
  3. `electron/main.ts` (lines 570–620 only)
  4. `electron/local-runtime.ts` (lines 58–74 only)
- **Files to Modify**:
  - `electron/keyring.ts`
  - `electron/keyring.test.ts`
  - `electron/main.ts`

---

## Copy-Paste Prompt for Local LLM

```text
You are working on the Title IX Policy Tracker repository.
Read ONLY these files first:
- electron/keyring.ts
- electron/keyring.test.ts
- electron/main.ts (around lines 570-620)

### Context
The Windows NSIS `.exe` installer (built in Prompt 08) will prompt the user for optional legislative ingest API keys (`CONGRESS_GOV_API_KEY`, `OPEN_STATES_API_KEY`, `LEGISCAN_API_KEY`, `LEGISCAN_SESSION_ID`) and encrypt them with Windows DPAPI (`CurrentUser` scope) into:
`%APPDATA%\titleix-policy-tracker\pending-keys.dpapi` (base64-encoded DPAPI blob of a UTF-8 JSON object).

Currently, `electron/keyring.ts` has `readEncryptedKeyringFallback(configDir, decrypt)` which reads `keyring.enc` (encrypted with Electron's `safeStorage`), but nothing writes `keyring.enc` or imports `pending-keys.dpapi` on Windows.

### Tasks
1. In `electron/keyring.ts`, add two pure/testable functions:
   - `writeEncryptedKeyringFallback(configDir: string, keys: Partial<Record<IngestKeyName, string>>, encrypt: ((plain: string) => Buffer) | null): boolean`
     - Filters to allowed `INGEST_KEYRING_KEYS` with non-empty trimmed string values.
     - Creates `configDir` (`recursive: true`) if missing.
     - Writes `encrypt(JSON.stringify(filtered))` to `path.join(configDir, "keyring.enc")` (with mode `0o600` on POSIX).
     - Returns `true` if written, `false` if `encrypt` is null.
   - `importPendingDpapiKeys(configDir: string, options: { decryptDpapi: (base64: string) => Promise<string | null>; encryptSafeStorage: ((plain: string) => Buffer) | null; decryptSafeStorage: ((buf: Buffer) => string) | null }): Promise<boolean>`
     - Checks if `path.join(configDir, "pending-keys.dpapi")` exists. If not, returns `false`.
     - Reads the base64 file, calls `decryptDpapi`, parses JSON, merges with any existing keys from `readEncryptedKeyringFallback(configDir, decryptSafeStorage)` (pending installer keys take precedence for non-empty values), writes the merged result via `writeEncryptedKeyringFallback`, and **deletes** `pending-keys.dpapi` (`fs.unlinkSync`) in a `finally` block so the handoff file is never left behind.
     - Never logs secret values.
2. Add a Windows PowerShell DPAPI helper `decryptWindowsDpapiBase64(base64: string): Promise<string | null>` in `electron/keyring.ts` using `execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ...])` that calls `[System.Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($env:TITLEIX_DPAPI_BLOB), $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)` (passing the blob via child `env`, NEVER on the command line so it does not appear in process lists). Return `null` on non-`win32` or error.
3. In `electron/main.ts` (inside `app.whenReady()`, right before `readEncryptedKeyringFallback`), if `process.platform === "win32"` and `safeStorage.isEncryptionAvailable()`, await `importPendingDpapiKeys(resolveShellConfigDir(), ...)`.
4. Add unit tests in `electron/keyring.test.ts` covering:
   - `writeEncryptedKeyringFallback` + `readEncryptedKeyringFallback` round-trip.
   - `importPendingDpapiKeys` merging new keys, ignoring unknown keys, and deleting `pending-keys.dpapi` even on malformed JSON.

### Constraints
- Never log API key values or plaintext JSON.
- Do NOT break existing Linux (`secret-tool`) or macOS (`security`) keyring behavior.

### Verification
Run and confirm all pass:
1. `npm run desktop:typecheck`
2. `npm run desktop:compile`
3. `npx vitest run electron/keyring.test.ts`

### Stop / Pause Rule
Once the verification commands above pass, summarize your changes and STOP — do not start the next prompt or make unrelated edits. If any check fails after two fix attempts or you hit a blocker, pause and report the exact error to the user.
```
