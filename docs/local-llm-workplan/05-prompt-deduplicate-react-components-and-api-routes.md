# 05 — Prompt: Deduplicate React Components & API Route Helpers

- **Track**: Track A (Codebase Hygiene)
- **Estimated Context Budget**: ~15k input tokens (fits easily in 56k)
- **Files to Read (ONLY these)**:
  1. `src/components/comparison-matrix.tsx` (~266 lines)
  2. `src/components/matrix-cell.tsx` (~128 lines)
  3. `src/components/triage-dashboard.tsx` (~373 lines)
  4. `src/app/api/cell-notes/route.ts` (~96 lines)
  5. `src/app/api/instrument-notes/route.ts` (~84 lines)
- **Files to Modify / Create**:
  - `src/components/instrument-card.tsx` (NEW)
  - `src/components/comparison-matrix.tsx`
  - `src/components/matrix-cell.tsx`
  - `src/components/triage-dashboard.tsx`
  - `src/lib/api-helpers.ts` (NEW)
  - `src/app/api/cell-notes/route.ts`
  - `src/app/api/instrument-notes/route.ts`

---

## Copy-Paste Prompt for Local LLM

```text
You are working on the Title IX Policy Tracker repository.
Read ONLY these files first:
- src/components/comparison-matrix.tsx
- src/components/matrix-cell.tsx
- src/components/triage-dashboard.tsx
- src/app/api/cell-notes/route.ts
- src/app/api/instrument-notes/route.ts

Complete these three targeted deduplication refactors:

### Task 1: Extract `<InstrumentCard />` & collapse 4 `useMemo` passes into 1
1. Create `src/components/instrument-card.tsx` for the compact instrument card JSX currently duplicated in `comparison-matrix.tsx` (lines 212–238) and `matrix-cell.tsx` (lines 63–84). Accept `{ instrument: Instrument; className?: string }`.
2. Use `<InstrumentCard />` in both `comparison-matrix.tsx` and `matrix-cell.tsx`.
3. In `src/components/comparison-matrix.tsx`, combine the 4 separate `useMemo` loops over `instruments` (`instrumentsByCell`, `untaggedInstrumentsByJurisdiction`, `hasUntagged`, `jurisdictionHasRelevantInstrument`) into a single `useMemo` pass returning all four values.

### Task 2: Eliminate repeated `findIndex` in `src/components/triage-dashboard.tsx`
Look at lines 362–366 of `src/components/triage-dashboard.tsx`:
- Currently `instruments.findIndex((i) => i.id === editingInstrument.id)` is called twice inline on every render.
- Compute `const editingIndex = editingInstrument ? instruments.findIndex((i) => i.id === editingInstrument.id) : -1;` once before the return (or memoized) and pass `hasNext={editingIndex >= 0 && editingIndex < instruments.length - 1}`.

### Task 3: Extract shared API route helpers (`src/lib/api-helpers.ts`)
Look at `src/app/api/cell-notes/route.ts` and `src/app/api/instrument-notes/route.ts`:
- Both repeat:
  1. Parsing JSON body with 400 `"Invalid JSON body"` fallback.
  2. Validating with a Zod schema and returning 400 `{ error: "Invalid request body", issues: formatIssues(parsed.error) }`.
  3. Parsing `DELETE ?id=...` with 400 `"Missing id"`, `deleteMany`, and 404 `"Not found"` / 204 response.
  4. Checking `Prisma.PrismaClientKnownRequestError && error.code === "P2003"`.
- Create `src/lib/api-helpers.ts` with small, well-typed helpers (`parseValidatedJson`, `isForeignKeyError`, `extractRequiredId`) and refactor both `cell-notes/route.ts` and `instrument-notes/route.ts` to use them.

### Constraints
- Preserve exact HTTP status codes, JSON error payloads, and UI rendering so all existing unit & integration tests pass unchanged.
- Do NOT touch `electron/` or `src-tauri/`.

### Verification
Run and confirm all pass:
1. `npm run typecheck`
2. `npm run lint`
3. `npm test`

### Stop / Pause Rule
Once the verification commands above pass, summarize your changes and STOP — do not start the next prompt or make unrelated edits. If any check fails after two fix attempts or you hit a blocker, pause and report the exact error to the user.
```
