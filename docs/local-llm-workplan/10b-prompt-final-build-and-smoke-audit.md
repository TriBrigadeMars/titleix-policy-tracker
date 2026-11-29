# 10b — Prompt: Final Windows `.exe` Build, Pack Audit & Smoke Test Handoff

- **Track**: Track B (Interactive Windows `.exe` Installer — Final Audit Part 2 of 2)
- **Target Model Note**: Sized specifically for reasoning-heavy models (e.g., Qwen 3.8 27B in 56k context) — build & verification execution only; no upfront file reads required unless a command fails.
- **Estimated Context Budget**: ~2k input tokens (leaves ~54k tokens for build logs, reasoning & fixes)
- **Files to Read**: None upfront (only inspect a file if a build/verification command reports an error in it).

---

## Copy-Paste Prompt for Local LLM

```text
You are running the final build and verification audit for the Title IX Policy Tracker Windows `.exe` installer.

### Tasks
1. Run the full verification and Windows packaging pipeline in order:
   ```powershell
   npm run typecheck
   npm run desktop:typecheck
   npm run lint
   npm test
   npm run desktop:dist:win
   npm run desktop:verify-pack
   ```
2. If any command fails, inspect ONLY the specific file(s) named in the error, fix the issue minimally, and re-run the failing step.
3. Confirm `dist-desktop/TitleIX-Policy-Tracker-1.0.0-win-x64.exe` exists and report its file size.

### Manual Windows `.exe` Smoke Test Checklist (Hand Off to User)
1. Run `dist-desktop/TitleIX-Policy-Tracker-1.0.0-win-x64.exe`; verify the VC++ prerequisite check runs cleanly.
2. On the **API Keys** wizard page, enter a test `CONGRESS_GOV_API_KEY` (or click Next to skip) and finish installation.
3. Confirm `%APPDATA%\titleix-policy-tracker\pending-keys.dpapi` is created during install (when a key was entered).
4. Launch **Title IX Policy Tracker** from the Start Menu / Desktop shortcut:
   - Confirm the app opens the Comparison Matrix with seeded data and zero TCP ports listening.
   - Confirm `pending-keys.dpapi` was automatically migrated into `keyring.enc` and deleted.
5. Open **File → Configure API Keys…**, verify the key shows `Configured` (without revealing the secret), update/save, and confirm the local server restarts cleanly.

### Stop / Pause Rule
Once all automated checks pass and you have reported the `.exe` output path and size, STOP and hand off the manual Windows `.exe` smoke test checklist above to the user. If any check fails after two fix attempts or you hit a blocker, pause and report the exact error to the user.
```
