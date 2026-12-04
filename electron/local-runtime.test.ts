import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_PROXY_TIMEOUT_MS,
  STREAMING_PROXY_TIMEOUT_MS,
  blobUrlOrigin,
  isPermittedDownload,
  isStreamingRoute,
  proxyCustomSchemeToSocket,
  resolveProxyTimeoutMs,
  sanitizeDownloadFilename,
} from "./local-runtime";

// The shell talks to the local server over a Windows named pipe on win32 and a
// Unix domain socket elsewhere; `http.request({ socketPath })` and
// `server.listen(path)` accept either, so the tests run on both.
const ON_WINDOWS = process.platform === "win32";
const tempDirs: string[] = [];
const servers: http.Server[] = [];

function makeSocketPath(): string {
  const id = crypto.randomBytes(6).toString("hex");
  if (ON_WINDOWS) {
    return `\\\\.\\pipe\\titleix-proxy-test-${id}`;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "titleix-proxy-"));
  tempDirs.push(dir);
  return path.join(dir, "app.sock");
}

async function startServer(handler: http.RequestListener): Promise<string> {
  const socketPath = makeSocketPath();
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return socketPath;
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const TOKEN = "trusted-desktop-token";

describe("proxyCustomSchemeToSocket streaming", () => {
  it("streams the response body chunk by chunk without waiting for the end", async () => {
    const releaseSecond = deferred();
    const socketPath = await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.write(Buffer.alloc(64 * 1024, 1));
      void releaseSecond.promise.then(() => {
        res.end(Buffer.alloc(64 * 1024, 2));
      });
    });

    // Resolves while the upstream response is still open: a buffering proxy
    // would hang here until `releaseSecond` fired.
    const response = await proxyCustomSchemeToSocket(
      new Request("app://tracker/api/policies/1/content"),
      socketPath,
      TOKEN
    );
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();

    let received = 0;
    while (received < 64 * 1024) {
      const { value, done } = await reader.read();
      expect(done).toBe(false);
      expect(value!.every((b) => b === 1)).toBe(true);
      received += value!.byteLength;
    }
    expect(received).toBe(64 * 1024);

    releaseSecond.resolve();
    let tail = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      expect(value!.every((b) => b === 2)).toBe(true);
      tail += value!.byteLength;
    }
    expect(tail).toBe(64 * 1024);
  });

  it("streams the request body to the upstream before the upload finishes", async () => {
    const firstChunkSeen = deferred<string>();
    const socketPath = await startServer((req, res) => {
      const parts: string[] = [];
      req.on("data", (c: Buffer) => {
        parts.push(c.toString("utf8"));
        if (parts.length === 1) firstChunkSeen.resolve(parts[0]);
      });
      req.on("end", () => {
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            body: parts.join(""),
            transferEncoding: req.headers["transfer-encoding"] ?? null,
            contentLength: req.headers["content-length"] ?? null,
          })
        );
      });
    });

    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    const enc = new TextEncoder();
    const request = new Request("app://tracker/api/imports", {
      method: "POST",
      body,
      duplex: "half",
    } as RequestInit & { duplex: "half" });

    const responsePromise = proxyCustomSchemeToSocket(request, socketPath, TOKEN);
    controller.enqueue(enc.encode("part-one;"));
    // The upstream sees chunk one while the client stream is still open.
    expect(await firstChunkSeen.promise).toBe("part-one;");
    controller.enqueue(enc.encode("part-two"));
    controller.close();

    const response = await responsePromise;
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      body: "part-one;part-two",
      transferEncoding: "chunked",
      contentLength: null,
    });
  });

  it("preserves an explicit content-length on fixed-size uploads", async () => {
    const socketPath = await startServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        res.end(
          JSON.stringify({
            body: Buffer.concat(chunks).toString("utf8"),
            contentLength: req.headers["content-length"] ?? null,
            transferEncoding: req.headers["transfer-encoding"] ?? null,
          })
        );
      });
    });

    const response = await proxyCustomSchemeToSocket(
      new Request("app://tracker/api/cell-notes?id=abc", {
        method: "PUT",
        headers: { "Content-Length": "5" },
        body: "hello",
      }),
      socketPath,
      TOKEN
    );
    expect(await response.json()).toEqual({
      body: "hello",
      contentLength: "5",
      transferEncoding: null,
    });
  });

  it("destroys the upstream response when the consumer cancels the body", async () => {
    const upstreamClosed = deferred();
    const socketPath = await startServer((_req, res) => {
      res.writeHead(200);
      res.write("first");
      // Never ends on its own; only a client-side teardown closes it.
      res.on("close", () => upstreamClosed.resolve());
    });

    const response = await proxyCustomSchemeToSocket(
      new Request("app://tracker/api/export/all"),
      socketPath,
      TOKEN
    );
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();
    await upstreamClosed.promise;
  });

  it("tears down an in-flight body when the request signal aborts", async () => {
    const upstreamClosed = deferred();
    const socketPath = await startServer((_req, res) => {
      res.writeHead(200);
      res.write("first");
      res.on("close", () => upstreamClosed.resolve());
    });

    const ac = new AbortController();
    const response = await proxyCustomSchemeToSocket(
      new Request("app://tracker/api/geo/export", { signal: ac.signal }),
      socketPath,
      TOKEN
    );
    const reader = response.body!.getReader();
    await reader.read();
    ac.abort();
    await upstreamClosed.promise;
    await expect(
      (async () => {
        for (;;) {
          const { done } = await reader.read();
          if (done) return;
        }
      })()
    ).rejects.toBeTruthy();
  });
});

describe("proxyCustomSchemeToSocket null-body statuses", () => {
  it.each([204, 304])("returns a null-body %i response without throwing", async (status) => {
    const socketPath = await startServer((_req, res) => {
      res.writeHead(status, { ETag: '"abc"' });
      res.end();
    });
    const response = await proxyCustomSchemeToSocket(
      new Request("app://tracker/api/cell-notes"),
      socketPath,
      TOKEN
    );
    expect(response.status).toBe(status);
    expect(response.body).toBeNull();
    expect(response.headers.get("etag")).toBe('"abc"');
  });

  it("returns a null-body 205 response without throwing", async () => {
    const socketPath = await startServer((_req, res) => {
      res.writeHead(205);
      res.end();
    });
    const response = await proxyCustomSchemeToSocket(
      new Request("app://tracker/api/cell-notes"),
      socketPath,
      TOKEN
    );
    expect(response.status).toBe(205);
    expect(response.body).toBeNull();
  });

  it("returns a null body for HEAD requests", async () => {
    const socketPath = await startServer((_req, res) => {
      res.writeHead(200, { "Content-Length": "10" });
      res.end();
    });
    const response = await proxyCustomSchemeToSocket(
      new Request("app://tracker/api/export/file.csv", { method: "HEAD" }),
      socketPath,
      TOKEN
    );
    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
    expect(response.headers.get("content-length")).toBe("10");
  });
});

describe("proxyCustomSchemeToSocket headers", () => {
  it("strips host/connection/cookie, injects the session cookie, forwards Range, and hides Set-Cookie", async () => {
    const socketPath = await startServer((req, res) => {
      res.writeHead(206, {
        "Content-Type": "application/json",
        "Set-Cookie": "authjs.session-token=leak; HttpOnly",
        "Content-Range": "bytes 0-99/1000",
      });
      res.end(
        JSON.stringify({
          host: req.headers.host,
          connection: req.headers.connection ?? null,
          cookie: req.headers.cookie,
          range: req.headers.range ?? null,
          url: req.url,
        })
      );
    });

    const response = await proxyCustomSchemeToSocket(
      new Request("app://tracker/api/policies/7/content?v=2", {
        headers: {
          Host: "evil.example",
          Connection: "upgrade",
          Cookie: "authjs.session-token=spoofed; ui=compact",
          Range: "bytes=0-99",
        },
      }),
      socketPath,
      TOKEN
    );

    expect(response.status).toBe(206);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("content-range")).toBe("bytes 0-99/1000");
    const payload = (await response.json()) as Record<string, string | null>;
    expect(payload.host).toBe("tracker");
    expect(payload.connection).not.toBe("upgrade");
    expect(payload.cookie).toBe(`authjs.session-token=${TOKEN}; ui=compact`);
    expect(payload.range).toBe("bytes=0-99");
    expect(payload.url).toBe("/api/policies/7/content?v=2");
  });
  it("drops request headers named in a Connection header (RFC 9110 hop-by-hop)", async () => {
    const socketPath = await startServer((req, res) => {
      res.end(
        JSON.stringify({
          xConnDrop: req.headers["x-conn-drop"] ?? null,
          xKeep: req.headers["x-keep"] ?? null,
        })
      );
    });

    const response = await proxyCustomSchemeToSocket(
      new Request("app://tracker/api/cell-notes", {
        headers: {
          Connection: "x-conn-drop, close",
          "X-Conn-Drop": "secret",
          "X-Keep": "kept",
        },
      }),
      socketPath,
      TOKEN
    );
    const payload = (await response.json()) as Record<string, string | null>;
    expect(payload.xConnDrop).toBeNull();
    expect(payload.xKeep).toBe("kept");
  });

  it("drops response headers named in the upstream Connection header", async () => {
    const socketPath = await startServer((_req, res) => {
      res.writeHead(200, {
        Connection: "x-upstream-conn",
        "X-Upstream-Conn": "leak",
        "X-Keep": "kept",
      });
      res.end("{}");
    });

    const response = await proxyCustomSchemeToSocket(
      new Request("app://tracker/api/cell-notes"),
      socketPath,
      TOKEN
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-upstream-conn")).toBeNull();
    expect(response.headers.get("x-keep")).toBe("kept");
  });
});

describe("proxyCustomSchemeToSocket request body failures", () => {
  it("rejects cleanly when the request body errors before the response", async () => {
    const socketPath = await startServer((req, _res) => {
      // Never respond; the client-side teardown must surface as a rejection,
      // and the destroyed upload must not crash the server.
      req.on("error", () => undefined);
    });

    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("part-one;"));
        c.error(new Error("renderer stream failed"));
      },
    });
    const request = new Request("app://tracker/api/upload", {
      method: "POST",
      body,
      duplex: "half",
    } as RequestInit & { duplex: "half" });

    await expect(
      proxyCustomSchemeToSocket(request, socketPath, TOKEN)
    ).rejects.toThrow(/renderer stream failed/);
  });
});

describe("route-aware timeouts", () => {
  it.each([
    "/api/policies/1/content",
    "/api/export",
    "/api/export/csv",
    "/api/upload",
    "/api/imports/123",
    "/api/geo/export",
  ])("%s uses the streaming timeout", (p) => {
    expect(isStreamingRoute(p)).toBe(true);
    expect(resolveProxyTimeoutMs(p)).toBe(STREAMING_PROXY_TIMEOUT_MS);
  });

  it.each(["/", "/heatmap", "/api/cell-notes", "/api/contents-index", "/exporter"])(
    "%s keeps the default timeout",
    (p) => {
      expect(isStreamingRoute(p)).toBe(false);
      expect(resolveProxyTimeoutMs(p)).toBe(DEFAULT_PROXY_TIMEOUT_MS);
    }
  );

  it("uses 30 s by default and 5 min for streaming routes", () => {
    expect(DEFAULT_PROXY_TIMEOUT_MS).toBe(30_000);
    expect(STREAMING_PROXY_TIMEOUT_MS).toBe(300_000);
  });

  it("honours configured overrides", () => {
    const opts = { defaultTimeoutMs: 1_000, streamingTimeoutMs: 9_000 };
    expect(resolveProxyTimeoutMs("/api/export", opts)).toBe(9_000);
    expect(resolveProxyTimeoutMs("/api/cell-notes", opts)).toBe(1_000);
  });

  it("times out a stalled standard route but lets a streaming route wait longer", async () => {
    const socketPath = await startServer((_req, res) => {
      setTimeout(() => {
        if (!res.destroyed) res.end("late");
      }, 300);
    });
    const opts = { defaultTimeoutMs: 100, streamingTimeoutMs: 5_000 };

    await expect(
      proxyCustomSchemeToSocket(
        new Request("app://tracker/api/cell-notes"),
        socketPath,
        TOKEN,
        opts
      )
    ).rejects.toThrow(/timed out/);

    const response = await proxyCustomSchemeToSocket(
      new Request("app://tracker/api/export"),
      socketPath,
      TOKEN,
      opts
    );
    expect(await response.text()).toBe("late");
  });

  it("cleans up socket timeout state when an exchange completes", async () => {
    const socketPath = await startServer((req, res) => {
      if (req.url === "/stall") {
        // Receive the request, then never answer: the socket goes quiet and
        // only the inactivity timeout can end the exchange.
        req.on("error", () => undefined);
        req.resume();
        return;
      }
      res.writeHead(200);
      res.end("ok");
    });
    const opts = { defaultTimeoutMs: 300, streamingTimeoutMs: 5_000 };

    // First exchange completes quickly; the agent pools its socket.
    const first = await proxyCustomSchemeToSocket(
      new Request("app://tracker/api/cell-notes"),
      socketPath,
      TOKEN,
      opts
    );
    expect(await first.text()).toBe("ok");

    // A later request that stalls (on the pooled socket if the agent kept
    // it) must fail with its own inactivity timeout — never with a bare
    // socket error from the earlier exchange's stale timeout state.
    await new Promise((r) => setTimeout(r, 50));
    await expect(
      proxyCustomSchemeToSocket(
        new Request("app://tracker/stall"),
        socketPath,
        TOKEN,
        opts
      )
    ).rejects.toThrow(/timed out/);
  });
});

describe("proxyCustomSchemeToSocket early upstream errors", () => {
  it("returns a live 413 Payload Too Large body while the upload is still in flight", async () => {
    const payload = "Payload Too Large";
    const socketPath = await startServer((_req, res) => {
      // Intentionally do not consume the request body: the server answers
      // and closes before the client finishes uploading.
      res.writeHead(413, {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Length": Buffer.byteLength(payload),
      });
      res.end(payload);
    });

    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    const request = new Request("app://tracker/api/upload", {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body,
      duplex: "half",
    } as RequestInit & { duplex: "half" });

    const responsePromise = proxyCustomSchemeToSocket(
      request,
      socketPath,
      TOKEN
    );
    const chunk = new Uint8Array(64 * 1024).fill(7);
    controller.enqueue(chunk);
    controller.enqueue(chunk);

    try {
      const response = await responsePromise;
      expect(response.status).toBe(413);
      expect(await response.text()).toBe(payload);
    } finally {
      try {
        controller.close();
      } catch {
        // Stream may already be cancelled after the early response.
      }
    }
  });

  it("returns a live 401 body when the upstream rejects before the upload ends", async () => {
    const socketPath = await startServer((_req, res) => {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
    });

    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    const request = new Request("app://tracker/api/upload", {
      method: "POST",
      body,
      duplex: "half",
    } as RequestInit & { duplex: "half" });

    const responsePromise = proxyCustomSchemeToSocket(
      request,
      socketPath,
      TOKEN
    );
    controller.enqueue(new TextEncoder().encode("still-uploading"));

    try {
      const response = await responsePromise;
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "Unauthorized" });
    } finally {
      try {
        controller.close();
      } catch {
        /* cancelled */
      }
    }
  });
});

describe("proxyCustomSchemeToSocket upstream failures", () => {
  it("rejects when nothing is listening on the socket", async () => {
    await expect(
      proxyCustomSchemeToSocket(
        new Request("app://tracker/"),
        makeSocketPath(),
        TOKEN
      )
    ).rejects.toThrow();
  });

  it("rejects when the upstream drops the connection before responding", async () => {
    const socketPath = await startServer((req) => {
      req.socket.destroy();
    });
    await expect(
      proxyCustomSchemeToSocket(new Request("app://tracker/"), socketPath, TOKEN)
    ).rejects.toThrow();
  });

  it("errors the body stream when the upstream dies mid-response", async () => {
    const socketPath = await startServer((req, res) => {
      res.writeHead(200, { "Content-Length": "1000" });
      res.write("partial");
      setTimeout(() => req.socket.destroy(), 20);
    });
    const response = await proxyCustomSchemeToSocket(
      new Request("app://tracker/api/export"),
      socketPath,
      TOKEN
    );
    await expect(response.arrayBuffer()).rejects.toBeTruthy();
  });

  it("rejects immediately for an already-aborted request", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(
      proxyCustomSchemeToSocket(
        new Request("app://tracker/", { signal: ac.signal }),
        makeSocketPath(),
        TOKEN
      )
    ).rejects.toThrow(/aborted/);
  });
});

describe("isPermittedDownload", () => {
  const local = "app://tracker";
  const hosted = "https://titleix.example.org";

  it.each([
    ["app://tracker/api/export/policies.csv", local, null],
    ["blob:app://tracker/7d1c0f7e-0000-4000-8000-000000000000", local, null],
    ["data:text/csv,a,b", local, "app://tracker/heatmap"],
    ["https://titleix.example.org/api/export", hosted, null],
    ["blob:https://titleix.example.org/uuid", hosted, null],
  ])("allows %s for origin %s", (url, origin, initiator) => {
    expect(isPermittedDownload(url, origin, initiator)).toBe(true);
  });

  it.each([
    ["https://evil.example/malware.exe", local, "app://tracker/"],
    ["app://other/file", local, null],
    ["app://tracker:8080/file", local, null],
    ["blob:https://evil.example/uuid", local, null],
    ["data:text/plain,hi", local, "https://evil.example/"],
    ["data:text/plain,hi", local, null],
    ["data:text/html,<script>alert(1)</script>", local, "app://tracker/"],
    ["data:image/svg+xml,<svg></svg>", local, "app://tracker/heatmap"],
    ["blob:null/7d1c0f7e-0000-4000-8000-000000000000", local, "app://tracker/"],
    ["blob:https://evil.example/uuid", hosted, "https://titleix.example.org/"],
    ["file:///etc/passwd", local, "app://tracker/"],
    ["http://titleix.example.org/api/export", hosted, null],
    ["not a url", local, null],
    ["app://tracker/file", null, null],
  ])("cancels %s for origin %s", (url, origin, initiator) => {
    expect(isPermittedDownload(url, origin, initiator)).toBe(false);
  });

  it.each([
    ["data:TEXT/HTML,<script>alert(1)</script>"],
    ["data:text/html;charset=utf-8;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=="],
    ["data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9ImFsb25lIj48L3N2Zz4="],
    ["data:IMAGE/SVG+XML,<svg onload=alert(1)></svg>"],
    ["data:text/javascript;alert(1)"],
    ["data:application/xhtml+xml,<html xmlns='http://www.w3.org/1999/xhtml'/>"],
    ["data: text/html ,<script>alert(1)</script>"],
    ["data:text/xml,<x/>"],
    ["data:application/xml,<x/>"],
  ])("cancels the data download %s from an app-origin page", (url) => {
    expect(isPermittedDownload(url, local, "app://tracker/heatmap")).toBe(false);
  });

  it.each([
    ["data:,policy%20data"],
    ["data:;charset=utf-8,policy%20data"],
    ["data:text/plain;charset=US-ASCII,policy%20data"],
    ["data:text/csv,region,state\nCO,1"],
    ["data:text/plain;base64,cG9saWN5IGRhdGE="],
  ])("allows the inert data download %s from an app-origin page", (url) => {
    expect(isPermittedDownload(url, local, "app://tracker/heatmap")).toBe(true);
  });

  it("ignores empty and duplicate entries in the redirect chain", () => {
    expect(
      isPermittedDownload("app://tracker/api/export/policies.csv", local, null, [
        "",
        "app://tracker/api/export/policies.csv",
      ])
    ).toBe(true);
    expect(
      isPermittedDownload("app://tracker/api/export/policies.csv", local, null, [
        "",
        "https://evil.example/malware.exe",
      ])
    ).toBe(false);
  });

  it("rejects an app-origin download that redirects off-origin", () => {
    expect(
      isPermittedDownload(
        "app://tracker/api/export/policies.csv",
        local,
        "app://tracker/heatmap",
        [
          "app://tracker/api/export/policies.csv",
          "https://evil.example/malware.exe",
        ]
      )
    ).toBe(false);
  });

  it("rejects an external URL that redirects onto the app origin", () => {
    expect(
      isPermittedDownload(
        "https://evil.example/start",
        hosted,
        "https://titleix.example.org/heatmap",
        ["https://evil.example/start", "https://titleix.example.org/api/export"]
      )
    ).toBe(false);
  });

  it("allows a same-origin redirect chain", () => {
    expect(
      isPermittedDownload(
        "https://titleix.example.org/api/export",
        hosted,
        "https://titleix.example.org/heatmap",
        [
          "https://titleix.example.org/api/export",
          "https://titleix.example.org/api/export/policies.csv",
        ]
      )
    ).toBe(true);
  });
});

describe("blobUrlOrigin", () => {
  it("reads the minting origin from a custom-scheme blob URL", () => {
    expect(
      blobUrlOrigin("blob:app://tracker/7d1c0f7e-0000-4000-8000-000000000000")
    ).toBe("app://tracker");
  });

  it("reads the minting origin from an https blob URL", () => {
    expect(blobUrlOrigin("blob:https://titleix.example.org/uuid")).toBe(
      "https://titleix.example.org"
    );
  });

  it("rejects opaque and foreign blob URLs", () => {
    expect(blobUrlOrigin("blob:null/uuid")).toBeNull();
    expect(blobUrlOrigin("blob:https://evil.example/uuid")).toBe(
      "https://evil.example"
    );
  });
});

describe("sanitizeDownloadFilename", () => {
  it.each([
    ["policies.csv", "policies.csv"],
    ["../../etc/passwd", "passwd"],
    ["..\\..\\Windows\\evil.bat", "evil.bat"],
    ['a<b>c:"d|e?f*.txt', "a_b_c__d_e_f_.txt"],
    ["CON.txt", "_CON.txt"],
    ["CON", "_CON"],
    ["NUL", "_NUL"],
    ["nul.txt", "_nul.txt"],
    ["COM1", "_COM1"],
    ["LPT9.dat", "_LPT9.dat"],
    ["  .hidden. ", "hidden"],
    ["foo.", "foo"],
    ["foo ", "foo"],
    ["...", "download"],
    ["", "download"],
    [null, "download"],
  ])("%s -> %s", (input, expected) => {
    expect(sanitizeDownloadFilename(input)).toBe(expected);
  });
});
