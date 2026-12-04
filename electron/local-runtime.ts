import { spawn, type ChildProcess } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

import { urlOrigin } from "./constants";

const APP_SLUG = "titleix-policy-tracker";
const AUTH_SESSION_COOKIE = "authjs.session-token";
const SECURE_AUTH_SESSION_COOKIE = "__Secure-authjs.session-token";

export function resolveShellRuntimeDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  uid: number = typeof process.getuid === "function" ? process.getuid() : 1000
): string {
  if (platform !== "win32" && env.XDG_RUNTIME_DIR?.trim()) {
    return path.join(env.XDG_RUNTIME_DIR.trim(), APP_SLUG);
  }
  return path.join(os.tmpdir(), `${APP_SLUG}-${uid}`);
}

export function resolveShellSocketPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  uid: number = typeof process.getuid === "function" ? process.getuid() : 1000
): string {
  if (env.TITLEIX_SOCKET_PATH?.trim()) {
    return env.TITLEIX_SOCKET_PATH.trim();
  }
  if (platform === "win32") {
    const user = (env.USERNAME || "local").replace(/[^a-zA-Z0-9_-]/g, "_");
    return `\\\\.\\pipe\\${APP_SLUG}-${user}`;
  }
  return path.join(resolveShellRuntimeDir(env, platform, uid), "app.sock");
}

export function resolveShellDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homedir: string = os.homedir()
): string {
  if (env.TITLEIX_DATA_DIR?.trim()) {
    return env.TITLEIX_DATA_DIR.trim();
  }
  if (platform === "win32") {
    const base = env.APPDATA?.trim() || path.join(homedir, "AppData", "Roaming");
    return path.join(base, APP_SLUG);
  }
  if (platform === "darwin") {
    return path.join(homedir, "Library", "Application Support", APP_SLUG);
  }
  const xdgData =
    env.XDG_DATA_HOME?.trim() || path.join(homedir, ".local", "share");
  return path.join(xdgData, APP_SLUG);
}

export function resolveShellConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homedir: string = os.homedir()
): string {
  if (platform === "win32") {
    const base = env.APPDATA?.trim() || path.join(homedir, "AppData", "Roaming");
    return path.join(base, APP_SLUG);
  }
  if (platform === "darwin") {
    return path.join(homedir, "Library", "Application Support", APP_SLUG);
  }
  const xdgConfig =
    env.XDG_CONFIG_HOME?.trim() || path.join(homedir, ".config");
  return path.join(xdgConfig, APP_SLUG);
}

export function ensureShellPrivateDir(
  dirPath: string,
  platform: NodeJS.Platform = process.platform
): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (platform !== "win32") {
    fs.chmodSync(dirPath, 0o700);
  }
}

export function injectSessionCookieHeader(
  existingCookie: string | null | undefined,
  sessionToken: string
): string {
  const kept = (existingCookie ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => {
      if (!part) return false;
      const eq = part.indexOf("=");
      const name = eq === -1 ? part : part.slice(0, eq).trim();
      return (
        name !== AUTH_SESSION_COOKIE && name !== SECURE_AUTH_SESSION_COOKIE
      );
    });
  kept.unshift(`${AUTH_SESSION_COOKIE}=${sessionToken}`);
  return kept.join("; ");
}

/** Socket inactivity timeout for ordinary page/API routes. */
export const DEFAULT_PROXY_TIMEOUT_MS = 30_000;
/** Socket inactivity timeout for long-lived streaming routes (uploads, exports, content). */
export const STREAMING_PROXY_TIMEOUT_MS = 300_000;

/**
 * Path segments whose routes stream large bodies (document content, exports,
 * uploads, bulk imports, `/api/geo/export`). Matched on whole path segments so
 * `/contents-index` or `/exporter` keep the default timeout.
 */
const STREAMING_ROUTE_SEGMENT = /(?:^|\/)(?:content|export|upload|imports)(?:\/|$)/i;

export interface ProxyTimeoutOptions {
  /** Inactivity timeout for standard routes. Default {@link DEFAULT_PROXY_TIMEOUT_MS}. */
  defaultTimeoutMs?: number;
  /** Inactivity timeout for streaming routes. Default {@link STREAMING_PROXY_TIMEOUT_MS}. */
  streamingTimeoutMs?: number;
}

export function isStreamingRoute(pathname: string): boolean {
  return STREAMING_ROUTE_SEGMENT.test(pathname);
}

/** Pick the upstream socket inactivity timeout for a request path. */
export function resolveProxyTimeoutMs(
  pathname: string,
  options: ProxyTimeoutOptions = {}
): number {
  return isStreamingRoute(pathname)
    ? options.streamingTimeoutMs ?? STREAMING_PROXY_TIMEOUT_MS
    : options.defaultTimeoutMs ?? DEFAULT_PROXY_TIMEOUT_MS;
}

/** Statuses for which the Fetch `Response` constructor forbids a body. */
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

/** Headers that are hop-by-hop in either direction (RFC 9110 §7.6.1). */
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);

/**
 * Header names a sender declared hop-by-hop via `Connection: <name>, ...`
 * (RFC 9110 §7.6.1). Those are per-connection headers too and must never be
 * forwarded by a proxy, on top of the fixed {@link HOP_BY_HOP_HEADERS} set.
 */
export function connectionListedHeaderNames(
  connectionValue: string | null | undefined
): Set<string> {
  const names = new Set<string>();
  if (!connectionValue) return names;
  for (const token of connectionValue.split(",")) {
    const name = token.trim().toLowerCase();
    if (name) names.add(name);
  }
  return names;
}

/**
 * MIME types that become an executable/navigable document if the user opens
 * the saved file. `data:` downloads of these are refused even from an
 * app-origin page (XSS would otherwise get a one-click "Save As" of HTML/SVG).
 */
const ACTIVE_DATA_MIME = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "text/xml",
  "application/xml",
  "text/javascript",
  "application/javascript",
  "application/x-javascript",
]);

function dataUrlMimeType(dataUrl: string): string {
  const comma = dataUrl.indexOf(",");
  const header = (
    comma === -1 ? dataUrl.slice(5) : dataUrl.slice(5, comma)
  ).trim();
  const mime = header.split(";", 1)[0]!.trim().toLowerCase();
  return mime || "text/plain";
}

/**
 * Origin that minted a `blob:` URL (`blob:<origin>/<uuid>`).
 * `blob:null/<uuid>` and unparseable inners are not an app origin.
 */
export function blobUrlOrigin(blobUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(blobUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "blob:") return null;
  const inner = parsed.pathname || blobUrl.slice("blob:".length);
  if (!inner || inner === "null" || inner.startsWith("null/")) return null;
  const slash = inner.lastIndexOf("/");
  const originCandidate = slash === -1 ? inner : inner.slice(0, slash);
  return urlOrigin(originCandidate) ?? urlOrigin(inner);
}

function isSingleDownloadUrlPermitted(
  downloadUrl: string,
  appOrigin: string,
  initiatorUrl?: string | null
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(downloadUrl);
  } catch {
    return false;
  }
  if (parsed.protocol === "blob:") {
    return blobUrlOrigin(downloadUrl) === appOrigin;
  }
  if (parsed.protocol === "data:") {
    if (initiatorUrl == null || urlOrigin(initiatorUrl) !== appOrigin) {
      return false;
    }
    return !ACTIVE_DATA_MIME.has(dataUrlMimeType(downloadUrl));
  }
  return urlOrigin(downloadUrl) === appOrigin;
}

/**
 * Decide whether a download started inside the app may proceed.
 *
 * Allowed: URLs on the app origin (`app://tracker` locally, the hosted https
 * origin remotely), `blob:` URLs minted by an app-origin page, and `data:`
 * URLs only when the initiating page is itself on the app origin and the
 * payload is not an executable document type. Everything else (external
 * origins, `file:`, unknown schemes, no configured origin) is cancelled.
 *
 * When Chromium reports a redirect chain (`DownloadItem.getURLChain()`),
 * **every** URL in the chain must be permitted so an app-origin request that
 * redirects off-origin (or the reverse) cannot smuggle a file in.
 */
export function isPermittedDownload(
  downloadUrl: string,
  appOrigin: string | null,
  initiatorUrl?: string | null,
  urlChain?: readonly string[] | null
): boolean {
  if (!appOrigin) return false;
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const url of [downloadUrl, ...(urlChain ?? [])]) {
    if (!url || seen.has(url)) continue;
    seen.add(url);
    urls.push(url);
  }
  if (urls.length === 0) return false;
  return urls.every((url) =>
    isSingleDownloadUrlPermitted(url, appOrigin, initiatorUrl)
  );
}

/**
 * Reduce a server/renderer-suggested download name to a single safe file name
 * (no directories, control characters, or Windows-reserved characters/names).
 */
export function sanitizeDownloadFilename(name: string | null | undefined): string {
  const base = (name ?? "").split(/[\\/]/).pop() ?? "";
  let cleaned = base
    .replace(/[\u0000-\u001f\u007f<>:"|?*\u202a-\u202e\u2066-\u2069]/g, "_")
    .replace(/^[\s.]+|[\s.]+$/g, "")
    .slice(0, 200)
    .replace(/[\s.]+$/g, "");
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }
  return cleaned || "download";
}

/**
 * Forward an Electron custom-scheme `Request` (`app://tracker/...`) over the
 * local Unix domain socket / Windows named pipe, injecting the local session
 * cookie on every request.
 *
 * Request and response bodies are streamed end to end (never buffered in the
 * main process). The timeout is a socket *inactivity* timeout that stays armed
 * for the whole exchange, including while the response body streams; routes
 * matching {@link isStreamingRoute} get the longer streaming timeout. A number
 * is accepted for backwards compatibility and applies to every route.
 */
export async function proxyCustomSchemeToSocket(
  req: Request,
  socketPath: string,
  sessionToken: string,
  timeout: number | ProxyTimeoutOptions = {}
): Promise<Response> {
  const parsed = new URL(req.url);
  const targetPath = `${parsed.pathname || "/"}${parsed.search}`;
  const timeoutMs =
    typeof timeout === "number"
      ? timeout
      : resolveProxyTimeoutMs(parsed.pathname || "/", timeout);

  const outHeaders: Record<string, string> = {};
  let incomingCookie: string | null = null;
  const requestConnectionListed = connectionListedHeaderNames(
    req.headers.get("connection")
  );
  req.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === "cookie") {
      incomingCookie = value;
      return;
    }
    if (HOP_BY_HOP_HEADERS.has(lower) || requestConnectionListed.has(lower)) {
      return;
    }
    outHeaders[lower] = value;
  });

  outHeaders["host"] = "tracker";
  outHeaders["cookie"] = injectSessionCookieHeader(
    incomingCookie,
    sessionToken
  );

  const method = (req.method || "GET").toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD" && req.body !== null;
  if (!hasBody) {
    // No body will be written; drop framing headers so the upstream does not
    // wait for bytes that never arrive.
    delete outHeaders["content-length"];
    delete outHeaders["transfer-encoding"];
  } else if (outHeaders["content-length"] !== undefined) {
    // A known length wins; never send both framings.
    delete outHeaders["transfer-encoding"];
  }
  // Otherwise Node frames the streamed body with chunked transfer encoding.

  if (req.signal?.aborted) {
    throw new Error("Request aborted");
  }

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    let requestBody: Readable | null = null;

    const stopRequestBody = () => {
      const stream = requestBody;
      requestBody = null;
      if (!stream || stream.destroyed) return;
      stream.unpipe(upstream);
      stream.destroy();
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      detachAbort();
      stopRequestBody();
      reject(err);
    };

    const upstream = http.request({
      socketPath,
      method,
      path: targetPath,
      headers: outHeaders,
    });

    const onAbort = () => {
      upstream.destroy(new Error("Request aborted"));
    };
    const detachAbort = () => {
      req.signal?.removeEventListener("abort", onAbort);
    };
    req.signal?.addEventListener("abort", onAbort);

    const onSocketTimeout = () => {
      upstream.destroy(new Error("Upstream local server request timed out"));
    };
    upstream.on("socket", (socket) => {
      socket.setTimeout(timeoutMs, onSocketTimeout);
    });

    upstream.on("response", (res) => {
      if (settled) {
        res.destroy();
        return;
      }
      settled = true;
      // Upstream already answered (413/401/etc). Stop the upload without
      // destroying `upstream` / `res`, which would hide the real HTTP error.
      stopRequestBody();

      const responseConnectionListed = connectionListedHeaderNames(
        Array.isArray(res.headers.connection)
          ? res.headers.connection.join(",")
          : res.headers.connection
      );
      const responseHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue;
        const lower = k.toLowerCase();
        // Never expose internal session Set-Cookie back to renderer JS.
        if (lower === "set-cookie") continue;
        if (HOP_BY_HOP_HEADERS.has(lower) || responseConnectionListed.has(lower))
          continue;
        if (Array.isArray(v)) {
          for (const item of v) responseHeaders.append(k, item);
        } else {
          responseHeaders.set(k, v);
        }
      }

      let status = res.statusCode ?? 502;
      if (status < 200 || status > 599) status = 502;
      const init: ResponseInit = {
        status,
        statusText: res.statusMessage ?? "",
        headers: responseHeaders,
      };

      // Keep the abort listener until the upstream exchange is fully over so
      // a cancelled navigation still tears down the socket mid-body.
      res.once("close", () => {
        detachAbort();
        // Hygiene for the keep-alive agent pool: disarm the inactivity alarm
        // and drop our `timeout` listener once the exchange is over, so an
        // idle pooled socket stops re-firing alarms into a finished request
        // and never carries a stale listener into a later exchange.
        const socket = res.socket;
        if (socket) {
          socket.setTimeout(0);
          socket.removeListener("timeout", onSocketTimeout);
        }
      });
      // Swallow late errors here; they surface to the consumer via the web
      // stream (Readable.toWeb propagates destroy/error).
      res.on("error", () => undefined);

      if (NULL_BODY_STATUSES.has(status) || method === "HEAD") {
        res.resume();
        resolve(new Response(null, init));
        return;
      }

      // Readable.toWeb: cancelling the web stream (renderer aborted the
      // download / navigation) destroys `res`, which destroys the socket.
      const body = Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>;
      resolve(new Response(body, init));
    });

    upstream.on("error", (err) => {
      // After headers, EPIPE from a closed upload must not fail the Response.
      if (settled) {
        stopRequestBody();
        return;
      }
      fail(err);
    });

    if (hasBody && req.body) {
      requestBody = Readable.fromWeb(
        req.body as unknown as NodeReadableStream<Uint8Array>
      );
      requestBody.on("error", (err) => {
        if (settled) return;
        upstream.destroy(err instanceof Error ? err : new Error(String(err)));
      });
      // Do not use stream.pipeline: on early upstream errors it destroys
      // `upstream` (and the IncomingMessage) so the client never sees 413/401.
      requestBody.pipe(upstream);
    } else {
      upstream.end();
    }
  });
}

export interface ManagedLocalServer {
  readonly socketPath: string;
  readonly sessionToken: string;
  stop(): Promise<void>;
}

/**
 * Spawn the local Node Next.js + PGlite server bound exclusively to `socketPath`
 * (`$XDG_RUNTIME_DIR/titleix-policy-tracker/app.sock`) with keyring API keys
 * passed via child `env` at spawn.
 *
 * When packaged, runs via `ELECTRON_RUN_AS_NODE=1 process.execPath` so the
 * AppImage requires no system-installed Node.js runtime.
 */
export async function startManagedLocalServer(options: {
  isPackaged: boolean;
  resourcesPath: string;
  keyringEnv: Record<string, string>;
  startupTimeoutMs?: number;
}): Promise<ManagedLocalServer> {
  const socketPath = resolveShellSocketPath();
  const dataDir = resolveShellDataDir();
  if (process.platform !== "win32") {
    ensureShellPrivateDir(path.dirname(socketPath));
  }
  ensureShellPrivateDir(dataDir);

  const sessionToken = crypto.randomBytes(32).toString("hex");
  const appDir = options.isPackaged
    ? path.join(options.resourcesPath, "local-bundle")
    : process.cwd();

  const serverScript = options.isPackaged
    ? path.join(appDir, "local-server-entry.cjs")
    : path.join(appDir, "node_modules", "tsx", "dist", "cli.mjs");

  const args = options.isPackaged
    ? [serverScript]
    : [serverScript, path.join(appDir, "scripts", "local-server.ts")];

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...options.keyringEnv,
    NODE_ENV: "production",
    ELECTRON_RUN_AS_NODE: "1",
    TITLEIX_LOCAL_MODE: "1",
    TITLEIX_APP_DIR: appDir,
    TITLEIX_DATA_DIR: dataDir,
    TITLEIX_SOCKET_PATH: socketPath,
    TITLEIX_SESSION_TOKEN: sessionToken,
    AUTH_SECRET: crypto.randomBytes(32).toString("hex"),
  };
  delete childEnv.DATABASE_URL;

  const child: ChildProcess = spawn(process.execPath, args, {
    cwd: appDir,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const timeoutMs = options.startupTimeoutMs ?? 30_000;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let stderrTail = "";

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      child.kill("SIGKILL");
      reject(
        new Error(
          `Timed out after ${timeoutMs}ms waiting for local server on ${socketPath}. ${stderrTail}`
        )
      );
    }, timeoutMs);

    const onStdout = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (!settled && text.includes("READY ")) {
        settled = true;
        cleanup();
        resolve();
      }
    };

    const onStderr = (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new Error(
          `Local server exited prematurely (code=${code}, signal=${signal}): ${stderrTail}`
        )
      );
    };

    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      child.off("exit", onExit);
      // Keep draining the child's stdio pipes without retaining buffers or
      // closures in JS.
      child.stdout?.resume();
      child.stderr?.resume();
    };

    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    child.once("exit", onExit);
  });

  let stopped = false;
  return {
    socketPath,
    sessionToken,
    async stop() {
      if (stopped) return;
      stopped = true;
      if (child.exitCode === null && !child.killed) {
        await new Promise<void>((resolve) => {
          const forceTimer = setTimeout(() => {
            child.kill("SIGKILL");
            resolve();
          }, 3000);
          child.once("exit", () => {
            clearTimeout(forceTimer);
            resolve();
          });
          child.kill("SIGTERM");
        });
      }
      if (process.platform !== "win32" && fs.existsSync(socketPath)) {
        try {
          fs.unlinkSync(socketPath);
        } catch {
          // Already unlinked by child
        }
      }
    },
  };
}
