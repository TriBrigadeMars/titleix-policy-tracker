# 02 — Prompt: Fix PGlite Session Leak & Unify/Cache Prisma Proxies

- **Track**: Track A (Codebase Hygiene)
- **Estimated Context Budget**: ~8k input tokens (fits easily in 56k)
- **Files to Read (ONLY these)**:
  1. `src/lib/db.ts` (~210 lines)
  2. `src/lib/db.test.ts`
  3. `src/lib/db.transaction.test.ts`
  4. `src/lib/local-runtime/pglite-bootstrap.ts` (~171 lines)
  5. `src/lib/local-runtime/local-runtime.test.ts`
- **Files to Modify**:
  - `src/lib/db.ts`
  - `src/lib/local-runtime/pglite-bootstrap.ts`
  - `src/lib/db.test.ts` (add delegate caching test)
  - `src/lib/local-runtime/local-runtime.test.ts` (add stale session cleanup test)

---

## Copy-Paste Prompt for Local LLM

```text
You are working on the Title IX Policy Tracker repository.
Read ONLY these files first:
- src/lib/db.ts
- src/lib/db.test.ts
- src/lib/db.transaction.test.ts
- src/lib/local-runtime/pglite-bootstrap.ts
- src/lib/local-runtime/local-runtime.test.ts

Complete these two focused fixes:

### Task 1: Unify & cache Prisma Proxy delegates in `src/lib/db.ts`
Currently `createPostgresPrisma()` and `createEmbeddedPrisma()` duplicate ~100 lines of Proxy logic AND allocate a brand-new `new Proxy({}, ...)` + async closure on every single `prisma.<model>.<method>()` access.
1. Replace both functions with a single helper `createGuardedPrisma(getClient: () => Promise<PrismaClient> | PrismaClient): PrismaClient`.
2. Inside `createGuardedPrisma`, maintain a `const delegateCache = new Map<PropertyKey, unknown>()` so:
   - `prop === "then"` returns `undefined`.
   - `prop === "$transaction"` returns a cached wrapper that calls `rejectBatchTransaction(arg)` and forwards to `(await getClient()).$transaction(arg, options)`.
   - `prop === "$queryRaw" || prop === "$executeRaw" || prop === "$connect" || prop === "$disconnect"` returns a cached async wrapper forwarding to the resolved client.
   - Any model delegate property (e.g., `prisma.instrument`) caches its nested `Proxy` in `delegateCache`, and that nested `Proxy` caches each method wrapper (`findMany`, `upsert`, etc.) in a `Map<PropertyKey, unknown>` so repeated calls allocate zero new proxies or closures.
3. Keep `createUnconfiguredPrisma()`, `resolveDatabaseMode()`, `getDatabaseMode`, `createPrismaClient()`, and `export const prisma` behavior 100% compatible with existing tests.
4. Add a unit test in `src/lib/db.test.ts` verifying that accessing `client.instrument` twice returns the exact same cached proxy reference (`===`), and accessing `client.instrument.findMany` twice returns the exact same cached function reference.

### Task 2: Fix PGlite Session row leak in `src/lib/local-runtime/pglite-bootstrap.ts`
Currently `ensureLocalSession(prisma, sessionToken)` upserts a new 10-year `Session` row on every launch (since each launch generates a new random 256-bit token) without deleting old sessions for `local@titleix.local`.
1. In `ensureLocalSession()`, after upserting the local admin `user`, delete any previous sessions belonging to that user whose `sessionToken` is not `trimmed`:
   ```ts
   await prisma.session.deleteMany({
     where: { userId: user.id, sessionToken: { not: trimmed } },
   });
   ```
   Then upsert the new session row as before.
2. Add a test in `src/lib/local-runtime/local-runtime.test.ts` that calls `ensureLocalSession` twice with two different tokens (`"token-1"`, `"token-2"`) and asserts that only 1 session row exists in the database and its `sessionToken` is `"token-2"`.

### Constraints
- Do NOT modify any other files.
- Preserve all existing exports and TypeScript strictness.

### Verification
Run and confirm all pass:
1. `npm run typecheck`
2. `npx vitest run src/lib/db.test.ts src/lib/db.transaction.test.ts src/lib/local-runtime/local-runtime.test.ts`

### Stop / Pause Rule
Once the verification commands above pass, summarize your changes and STOP — do not start the next prompt or make unrelated edits. If any check fails after two fix attempts or you hit a blocker, pause and report the exact error to the user.
```
