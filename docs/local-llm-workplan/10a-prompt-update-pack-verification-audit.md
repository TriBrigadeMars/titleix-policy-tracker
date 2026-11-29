# 10a — Prompt: Update Desktop Pack Verification & Secret-Free Audit

- **Track**: Track B (Interactive Windows `.exe` Installer — Final Audit Part 1 of 2)
- **Target Model Note**: Sized specifically for reasoning-heavy models (e.g., Qwen 3.8 27B in 56k context) — code/test edits only; full Windows `.exe` build runs in Prompt `10b`.
- **Estimated Context Budget**: ~5k input tokens (leaves ~51k tokens for reasoning & output)
- **Files to Read (ONLY these)**:
  1. `scripts/verify-desktop-pack.mjs` (~240 lines)
  2. `scripts/verify-desktop-pack.test.ts`
- **Files to Modify**:
  - `scripts/verify-desktop-pack.mjs`
  - `scripts/verify-desktop-pack.test.ts`

---

## Copy-Paste Prompt for Local LLM

```text
You are working on the Title IX Policy Tracker repository.
Read ONLY these two files first:
- scripts/verify-desktop-pack.mjs
- scripts/verify-desktop-pack.test.ts

### Goal
Update the automated desktop package verifier so it covers the new interactive API-key UI and staged catalog files while preserving all secret-free security guarantees.

### Tasks
1. Update `scripts/verify-desktop-pack.mjs` to assert:
   - `electron-dist/api-keys-dialog.html` and `electron-dist/api-keys-preload.js` are present in `app.asar`.
   - `resources/local-bundle/local-server-entry.cjs` and `resources/local-bundle/seed-catalog.json` exist.
   - Zero `.env*` files, zero `pending-keys.dpapi` files, and zero `keyring.enc` files exist anywhere in `app.asar` or `resources/local-bundle`.
2. Update `scripts/verify-desktop-pack.test.ts` with unit test cases covering the new assertions above.

### Constraints
- Do NOT run `npm run desktop:dist:win` in this session (that happens in Prompt 10b).
- Do NOT modify `electron-builder.yml` or application source files.

### Verification
Run and confirm pass:
1. `npx vitest run scripts/verify-desktop-pack.test.ts`

### Stop / Pause Rule
Once `scripts/verify-desktop-pack.test.ts` passes, summarize your changes and STOP — do not start Prompt 10b or run the full Windows build in this session. If any check fails after two fix attempts or you hit a blocker, pause and report the exact error to the user.
```
