# 04 — Prompt: Deduplicate Local Bundle Entry & Runtime Helpers

- **Track**: Track A (Codebase Hygiene)
- **Estimated Context Budget**: ~14k input tokens (fits easily in 56k)
- **Files to Read (ONLY these)**:
  1. `scripts/stage-local-bundle.ts` (~350 lines)
  2. `scripts/local-server.ts` (~85 lines)
  3. `src/lib/local-runtime/paths.ts` (~120 lines)
  4. `src/lib/local-runtime/uds-http.ts` (~165 lines)
  5. `scripts/verify-desktop-pack.mjs` (~240 lines)
- **Files to Modify / Create**:
  - `scripts/stage-local-bundle.ts`
  - `scripts/local-server-entry.cjs` (or keep generated output at `local-bundle/local-server-entry.cjs`)

---

## Copy-Paste Prompt for Local LLM

```text
You are working on the Title IX Policy Tracker repository.
Read ONLY these files first:
- scripts/stage-local-bundle.ts
- scripts/local-server.ts
- src/lib/local-runtime/paths.ts
- src/lib/local-runtime/uds-http.ts
- scripts/verify-desktop-pack.mjs

### Problem
`scripts/stage-local-bundle.ts` currently embeds a 260-line hand-maintained JavaScript string template (`buildStandaloneEntryScript()`) that duplicates migrations, seeding, socket probing, and session creation from `src/lib/local-runtime/pglite-bootstrap.ts` and `uds-http.ts`. Because it is a raw string template:
1. It has no TypeScript checking or syntax highlighting.
2. It has already drifted from `pglite-bootstrap.ts` (for example, it does not clean up stale local `Session` rows for `local@titleix.local`, and its `seedFirstRun` does not match `seedCatalogAndCorpus`).

### Task
1. Extract the standalone server entry logic out of the giant template string in `scripts/stage-local-bundle.ts` into a real, maintainable source file `scripts/local-server-entry.cjs` (or `.js` copied to `local-bundle/local-server-entry.cjs` during `stageLocalBundle()`).
2. Instead of interpolating `JURISDICTIONS_CATALOG` and `ISSUE_TAGS_CATALOG` via `JSON.stringify(...)` inside a JS string template, have `stageLocalBundle()` write a small JSON asset `local-bundle/seed-catalog.json` containing `{ jurisdictions: JURISDICTIONS_CATALOG, issueTags: ISSUE_TAGS_CATALOG }` and have `local-server-entry.cjs` read `seed-catalog.json` at runtime.
3. In `local-server-entry.cjs`, fix the drift with `pglite-bootstrap.ts`:
   - Delete stale `Session` rows for `local@titleix.local` (`sessionToken: { not: sessionToken }`) before upserting the new session token.
   - Use `skipDuplicates: true` (or safe upsert) when creating `instrumentIssueTag` links during first-run seed.
4. Keep `scripts/stage-local-bundle.ts` short, clean, and focused purely on copying `.next/standalone`, `.next/static`, `public`, `prisma/migrations`, `prisma/fixtures`, required PGlite packages, `seed-catalog.json`, and `local-server-entry.cjs` — while still stripping any `.env*` files.

### Constraints
- `local-bundle/local-server-entry.cjs` MUST remain a plain CommonJS file runnable directly by `node` / `ELECTRON_RUN_AS_NODE=1` without `tsx` or TypeScript at runtime.
- Do NOT break any assertion in `scripts/verify-desktop-pack.mjs`.
- Do NOT copy `.env*` files into `local-bundle/`.

### Verification
Run and confirm all pass:
1. `npm run typecheck`
2. `npm run build && npm run desktop:stage-local`
3. Verify `local-bundle/local-server-entry.cjs` and `local-bundle/seed-catalog.json` exist and `node --check local-bundle/local-server-entry.cjs` exits 0.
4. `npm test`

### Stop / Pause Rule
Once the verification commands above pass, summarize your changes and STOP — do not start the next prompt or make unrelated edits. If any check fails after two fix attempts or you hit a blocker, pause and report the exact error to the user.
```
