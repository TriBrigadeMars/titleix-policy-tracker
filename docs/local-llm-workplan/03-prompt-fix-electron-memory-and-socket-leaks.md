# 03 — Prompt: Fix Electron Memory & Socket Resource Leaks

- **Track**: Track A (Codebase Hygiene)
- **Estimated Context Budget**: ~11k input tokens (fits easily in 56k)
- **Files to Read (ONLY these)**:
  1. `electron/main.ts` (~649 lines)
  2. `electron/local-runtime.ts` (~320 lines)
- **Files to Modify**:
  - `electron/main.ts`
  - `electron/local-runtime.ts`

---

## Copy-Paste Prompt for Local LLM

```text
You are working on the Title IX Policy Tracker repository.
Read ONLY these two files first:
- electron/main.ts
- electron/local-runtime.ts

Fix these three resource/memory leaks in the Electron desktop shell:

### Task 1: Remove redundant Menu rebuild on every window focus (`electron/main.ts`)
Look near line 630 of `electron/main.ts`:
```ts
app.on("browser-window-focus", () => {
  Menu.setApplicationMenu(buildAppMenu());
});
```
`Menu.setApplicationMenu(buildAppMenu())` is already called inside `createMainWindow()`. Rebuilding the entire native application menu on every focus event causes unnecessary native object churn.
- Remove the `app.on("browser-window-focus", ...)` listener.

### Task 2: Detach startup stdout/stderr listeners after `READY ` (`electron/local-runtime.ts`)
Look at `startManagedLocalServer()` in `electron/local-runtime.ts` (around lines 251–289):
- Currently `child.stdout?.on("data", ...)` and `child.stderr?.on("data", ...)` remain attached for the entire lifetime of the child process, keeping the startup closure alive and repeatedly reallocating `stderrTail = (stderrTail + ...).slice(-2000)` on every stderr chunk.
- Refactor the startup `Promise` to define named `onStdout`, `onStderr`, and `onExit` handlers and a `cleanup()` helper that removes all three listeners (`off(...)`) and clears `timer` as soon as the promise settles (on `READY `, timeout, or early exit).
- After `READY ` resolves, call `child.stdout?.resume()` and `child.stderr?.resume()` so the child's stdio pipes are still drained without retaining buffers or closures in JS.

### Task 3: Add `AbortSignal` propagation & timeout to `proxyCustomSchemeToSocket` (`electron/local-runtime.ts`)
Look at `proxyCustomSchemeToSocket()` in `electron/local-runtime.ts` (around lines 108–187):
- If the renderer cancels a request (`req.signal`), the upstream `http.request` currently keeps running and buffering chunks.
- Add an optional `timeoutMs = 30_000` parameter (default 30s).
- Wire `upstream.setTimeout(timeoutMs, () => upstream.destroy(new Error("Upstream local server request timed out")))`.
- If `req.signal` is present:
  - If `req.signal.aborted`, immediately reject without opening a socket.
  - Otherwise attach an `abort` listener that calls `upstream.destroy(new Error("Request aborted"))`, and remove the `abort` listener in a `finally`/cleanup path when the response ends or errors so listeners never leak on `req.signal`.

### Constraints
- Do NOT change any exported function signatures in breaking ways (`timeoutMs` must be optional with a default).
- Do NOT touch `src-tauri/` or any Next.js files.

### Verification
Run and confirm all pass:
1. `npm run desktop:typecheck`
2. `npm run desktop:compile`
3. `npm test`

### Stop / Pause Rule
Once the verification commands above pass, summarize your changes and STOP — do not start the next prompt or make unrelated edits. If any check fails after two fix attempts or you hit a blocker, pause and report the exact error to the user.
```
