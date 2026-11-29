# 08 — Prompt: Interactive Windows NSIS `.exe` Installer Wizard (`build/installer.nsh`)

- **Track**: Track B (Interactive Windows `.exe` Installer)
- **Estimated Context Budget**: ~7k input tokens (fits easily in 56k)
- **Files to Read (ONLY these)**:
  1. `electron-builder.yml` (~148 lines)
  2. `package.json` (lines 1–50 only)
- **Files to Modify / Create**:
  - `build/installer.nsh` (NEW)
  - `electron-builder.yml`

---

## Copy-Paste Prompt for Local LLM

```text
You are working on the Title IX Policy Tracker repository.
Read ONLY these files first:
- electron-builder.yml
- package.json (lines 1-50)

### Goal
Extend the existing Electron NSIS Windows `.exe` installer (`electron-builder.yml`) with an interactive NSIS wizard (`build/installer.nsh`) that:
1. Checks requisite Windows runtime dependencies (Visual C++ 2015–2022 x64 Redistributable registry check, with an interactive prompt to download/install if missing; note that Node.js, Next.js, Prisma, and PGlite WASM are already bundled inside the Electron app via `ELECTRON_RUN_AS_NODE=1`).
2. Shows a custom `nsDialogs` wizard page during installation prompting the user for their Policy Tracker legislative ingest API keys:
   - **Congress.gov API Key** (`CONGRESS_GOV_API_KEY`) — primary, masked password input
   - **OpenStates API Key** (`OPEN_STATES_API_KEY`) — optional, masked password input
   - **LegiScan API Key** (`LEGISCAN_API_KEY`) — optional, masked password input
   - **LegiScan Session ID** (`LEGISCAN_SESSION_ID`) — optional, plain text input
   - Clear note on the page: *"All keys are optional during setup and can be added or changed later inside the app under File → Configure API Keys…"*
3. On install completion (`customInstall` macro):
   - Ensures `$APPDATA\titleix-policy-tracker` exists.
   - If the user entered at least one non-empty key, invokes `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass` (hidden window via `nsExec::ExecToStack`) passing the values via environment variables (NEVER as CLI arguments) to encrypt a JSON object `{ CONGRESS_GOV_API_KEY, OPEN_STATES_API_KEY, LEGISCAN_API_KEY, LEGISCAN_SESSION_ID }` using Windows DPAPI (`[System.Security.Cryptography.ProtectedData]::Protect(..., CurrentUser)`) and write the base64 output to `$APPDATA\titleix-policy-tracker\pending-keys.dpapi`.
   - Zeroes/clears the NSIS variables immediately afterward.

### Tasks
1. Create `build/installer.nsh` implementing:
   - `!include "nsDialogs.nsh"` and `!include "LogicLib.nsh"`
   - Prerequisite check in `customInit` (checks `HKLM\SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64` `Installed == 1`; if missing, shows a `MessageBox MB_YESNO` offering to open the official Microsoft VC++ x64 Redistributable download URL or continue).
   - Custom `nsDialogs` page `ApiKeysPageCreate` / `ApiKeysPageLeave` wired via `Page custom ApiKeysPageCreate ApiKeysPageLeave` (or electron-builder's `customPageAfterChangeDir` macro).
   - `customInstall` macro that creates `$APPDATA\titleix-policy-tracker` and writes `pending-keys.dpapi` via DPAPI when any key was provided.
2. Update `electron-builder.yml` under `nsis:` to add:
   ```yaml
   include: build/installer.nsh
   ```
   Keep `oneClick: false`, `allowToChangeInstallationDirectory: true`, `createDesktopShortcut: true`, and `createStartMenuShortcut: true` intact.

### Constraints
- NEVER write plaintext API keys to disk, registry, or installer logs.
- NEVER pass API keys on the PowerShell command line; use environment variables or stdin.
- Keep `electron-builder.yml` `files` allowlist and `extraResources` unchanged so `npm run desktop:verify-pack` continues to pass.

### Verification
1. Validate YAML syntax of `electron-builder.yml`.
2. Run `npm run desktop:typecheck && npm run desktop:compile`.
3. (On Windows with `electron-builder` installed) run `npm run desktop:dist:win` and confirm `dist-desktop/TitleIX-Policy-Tracker-1.0.0-win-x64.exe` is produced cleanly without NSIS compiler errors.

### Stop / Pause Rule
Once the verification steps above pass, summarize your changes and STOP — do not start the next prompt or make unrelated edits. If any check fails after two fix attempts or you hit a blocker, pause and report the exact error to the user.
```
