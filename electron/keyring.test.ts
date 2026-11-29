import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  importPendingDpapiKeys,
  readEncryptedKeyringFallback,
  readIngestKeysFromKeyring,
  writeEncryptedKeyringFallback,
} from "./keyring";
import {
  injectSessionCookieHeader,
  proxyCustomSchemeToSocket,
} from "./local-runtime";

// XDG paths, POSIX 0700 modes and Unix-domain sockets are Linux/macOS
// behaviour; the Windows build uses a named pipe instead. Gated, not removed:
// these still run on every non-Windows CI job.
const ON_WINDOWS = process.platform === "win32";

describe("readIngestKeysFromKeyring", () => {
  it("reads available ingest keys from OS keyring and falls back per-key", async () => {
    const store: Record<string, string> = {
      CONGRESS_GOV_API_KEY: "  cg_secret_123  ",
      LEGISCAN_API_KEY: "",
    };

    const env = await readIngestKeysFromKeyring({
      lookup: async (_service, key) => store[key] ?? null,
      fallback: {
        LEGISCAN_API_KEY: "ls_fallback_456",
        OPEN_STATES_API_KEY: "os_fallback_789",
      },
    });

    expect(env).toEqual({
      CONGRESS_GOV_API_KEY: "cg_secret_123",
      LEGISCAN_API_KEY: "ls_fallback_456",
      OPEN_STATES_API_KEY: "os_fallback_789",
    });
    expect(env.LEGISCAN_SESSION_ID).toBeUndefined();
  });
});

describe("proxyCustomSchemeToSocket", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it.skipIf(ON_WINDOWS)("forwards app://tracker requests over Unix socket, injects session cookie, and strips Set-Cookie", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "electron-uds-"));
    tempDirs.push(dir);
    const socketPath = path.join(dir, "app.sock");

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        res.setHeader("Set-Cookie", "authjs.session-token=leak; HttpOnly");
        res.end(
          JSON.stringify({
            method: req.method,
            url: req.url,
            cookie: req.headers.cookie,
            body: Buffer.concat(chunks).toString("utf8"),
          })
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    try {
      const request = new Request("app://tracker/api/cell-notes?id=abc", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Cookie: "authjs.session-token=spoofed; ui=compact",
        },
        body: JSON.stringify({ body: "Updated local note" }),
      });

      const response = await proxyCustomSchemeToSocket(
        request,
        socketPath,
        "trusted-desktop-token"
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("set-cookie")).toBeNull();
      const payload = (await response.json()) as Record<string, string>;
      expect(payload).toEqual({
        method: "PUT",
        url: "/api/cell-notes?id=abc",
        cookie: "authjs.session-token=trusted-desktop-token; ui=compact",
        body: '{"body":"Updated local note"}',
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("injectSessionCookieHeader preserves non-session cookies", () => {
    expect(injectSessionCookieHeader("a=1; b=2", "tok")).toBe(
      "authjs.session-token=tok; a=1; b=2"
    );
  });
});

describe("writeEncryptedKeyringFallback / readEncryptedKeyringFallback", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  // Identity encrypt/decrypt stand in for safeStorage in tests.
  const encrypt = (plain: string) => Buffer.from(plain, "utf8");
  const decrypt = (buf: Buffer) => buf.toString("utf8");

  it("round-trips known keys and ignores unknown or empty values", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "titleix-keyring-"));
    tempDirs.push(dir);

    expect(
      writeEncryptedKeyringFallback(
        dir,
        {
          CONGRESS_GOV_API_KEY: "  cg_secret_123  ",
          OPEN_STATES_API_KEY: "",
          LEGISCAN_API_KEY: "ls_fallback_456",
          LEGISCAN_SESSION_ID: "sess_789",
        },
        encrypt
      )
    ).toBe(true);

    expect(readEncryptedKeyringFallback(dir, decrypt)).toEqual({
      CONGRESS_GOV_API_KEY: "cg_secret_123",
      LEGISCAN_API_KEY: "ls_fallback_456",
      LEGISCAN_SESSION_ID: "sess_789",
    });
  });

  it("returns false when encrypt is null and writes nothing", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "titleix-keyring-"));
    tempDirs.push(dir);

    expect(
      writeEncryptedKeyringFallback(dir, { CONGRESS_GOV_API_KEY: "x" }, null)
    ).toBe(false);
    expect(fs.existsSync(path.join(dir, "keyring.enc"))).toBe(false);
  });
});

describe("importPendingDpapiKeys", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  const encrypt = (plain: string) => Buffer.from(plain, "utf8");
  const decrypt = (buf: Buffer) => buf.toString("utf8");
  const decodeBase64 = async (base64: string) =>
    Buffer.from(base64, "base64").toString("utf8");

  it("merges pending installer keys with existing fallback keys, pending wins", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "titleix-keyring-"));
    tempDirs.push(dir);

    writeEncryptedKeyringFallback(
      dir,
      { CONGRESS_GOV_API_KEY: "existing_cg" },
      encrypt
    );
    fs.writeFileSync(
      path.join(dir, "pending-keys.dpapi"),
      Buffer.from(
        JSON.stringify({
          CONGRESS_GOV_API_KEY: "pending_cg",
          OPEN_STATES_API_KEY: "pending_os",
        })
      ).toString("base64")
    );

    const ok = await importPendingDpapiKeys(dir, {
      decryptDpapi: decodeBase64,
      encryptSafeStorage: encrypt,
      decryptSafeStorage: decrypt,
    });

    expect(ok).toBe(true);
    expect(fs.existsSync(path.join(dir, "pending-keys.dpapi"))).toBe(false);
    expect(readEncryptedKeyringFallback(dir, decrypt)).toEqual({
      CONGRESS_GOV_API_KEY: "pending_cg",
      OPEN_STATES_API_KEY: "pending_os",
    });
  });

  it("ignores unknown keys from the pending file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "titleix-keyring-"));
    tempDirs.push(dir);

    fs.writeFileSync(
      path.join(dir, "pending-keys.dpapi"),
      Buffer.from(
        JSON.stringify({
          OPEN_STATES_API_KEY: "pending_os",
          UNKNOWN_KEY: "should_be_ignored",
        })
      ).toString("base64")
    );

    const ok = await importPendingDpapiKeys(dir, {
      decryptDpapi: decodeBase64,
      encryptSafeStorage: encrypt,
      decryptSafeStorage: decrypt,
    });

    expect(ok).toBe(true);
    expect(readEncryptedKeyringFallback(dir, decrypt)).toEqual({
      OPEN_STATES_API_KEY: "pending_os",
    });
  });

  it("deletes pending-keys.dpapi even on malformed JSON", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "titleix-keyring-"));
    tempDirs.push(dir);

    fs.writeFileSync(
      path.join(dir, "pending-keys.dpapi"),
      "not-valid-base64-json"
    );

    const ok = await importPendingDpapiKeys(dir, {
      decryptDpapi: decodeBase64,
      encryptSafeStorage: encrypt,
      decryptSafeStorage: decrypt,
    });

    expect(ok).toBe(false);
    expect(fs.existsSync(path.join(dir, "pending-keys.dpapi"))).toBe(false);
  });

  it("returns false when no pending file exists", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "titleix-keyring-"));
    tempDirs.push(dir);

    const ok = await importPendingDpapiKeys(dir, {
      decryptDpapi: decodeBase64,
      encryptSafeStorage: encrypt,
      decryptSafeStorage: decrypt,
    });

    expect(ok).toBe(false);
  });
});
