import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import {
  FsBlobStore,
  S3BlobStore,
  assertS3Endpoint,
  assertSha256,
  gcUnreferencedBlobs,
  getBlobStore,
  sha256Hex,
  signS3Request,
} from "./blob-store";
import {
  bootstrapLocalPGlite,
  type LocalDatabaseHandle,
} from "@/lib/local-runtime/pglite-bootstrap";

let tmpRoot: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vault-blob-test-"));
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("FsBlobStore", () => {
  it("stores content-addressed objects under objects/<sha[0..2]>/<sha>", async () => {
    const store = new FsBlobStore(tmpRoot);
    const data = Buffer.from("Title IX final rule text");
    const res = await store.put(data);
    const expected = crypto.createHash("sha256").update(data).digest("hex");
    expect(res).toEqual({
      sha256: expected,
      sizeBytes: data.byteLength,
      storageKey: `objects/${expected.slice(0, 2)}/${expected}`,
      storageKind: "FS",
    });
    const onDisk = path.join(tmpRoot, "objects", expected.slice(0, 2), expected);
    expect(fs.readFileSync(onDisk).equals(data)).toBe(true);
    expect(await store.has(expected)).toBe(true);
    expect((await store.get(expected))?.equals(data)).toBe(true);
    // No temp files left behind.
    expect(fs.readdirSync(path.join(tmpRoot, "tmp"))).toEqual([]);
  });

  it("deduplicates identical content and accepts Uint8Array views", async () => {
    const store = new FsBlobStore(tmpRoot);
    const backing = new Uint8Array([9, 9, 1, 2, 3, 9]);
    const view = backing.subarray(2, 5);
    const a = await store.put(view);
    const b = await store.put(Buffer.from([1, 2, 3]));
    expect(a.sha256).toBe(b.sha256);
    expect(a.sizeBytes).toBe(3);
    const dir = path.join(tmpRoot, "objects", a.sha256.slice(0, 2));
    expect(fs.readdirSync(dir)).toEqual([a.sha256]);
  });

  it("handles concurrent writers of the same content", async () => {
    const store = new FsBlobStore(tmpRoot);
    const data = crypto.randomBytes(64 * 1024);
    const results = await Promise.all(Array.from({ length: 8 }, () => store.put(data)));
    expect(new Set(results.map((r) => r.sha256)).size).toBe(1);
    expect((await store.get(results[0].sha256))?.equals(data)).toBe(true);
    expect(fs.readdirSync(path.join(tmpRoot, "tmp"))).toEqual([]);
  });

  it("repairs a corrupt object on re-put and refuses to serve corrupt bytes", async () => {
    const store = new FsBlobStore(tmpRoot);
    const data = Buffer.from("authentic");
    const { sha256 } = await store.put(data);
    fs.writeFileSync(store.objectPath(sha256), "tampered");
    await expect(store.get(sha256)).rejects.toThrow(/integrity/);
    await store.put(data);
    expect((await store.get(sha256))?.equals(data)).toBe(true);
  });

  it("stores and round-trips a zero-byte blob", async () => {
    const store = new FsBlobStore(tmpRoot);
    const res = await store.put(Buffer.alloc(0));
    expect(res.sha256).toBe(sha256Hex(Buffer.alloc(0)));
    expect(res.sizeBytes).toBe(0);
    expect(await store.has(res.sha256)).toBe(true);
    expect(await store.get(res.sha256)).toEqual(Buffer.alloc(0));
    // Re-put deduplicates against the empty object already on disk.
    const again = await store.put(new Uint8Array(0));
    expect(again.sha256).toBe(res.sha256);
    expect(fs.readdirSync(path.join(tmpRoot, "tmp"))).toEqual([]);
    expect(await store.delete(res.sha256)).toBe(true);
  });

  it("returns null/false for missing blobs and deletes idempotently", async () => {
    const store = new FsBlobStore(tmpRoot);
    const missing = "a".repeat(64);
    expect(await store.get(missing)).toBeNull();
    expect(await store.has(missing)).toBe(false);
    expect(await store.delete(missing)).toBe(false);
    const { sha256 } = await store.put(Buffer.from("x"));
    expect(await store.delete(sha256)).toBe(true);
    expect(await store.delete(sha256)).toBe(false);
    expect(await store.has(sha256)).toBe(false);
  });

  it("rejects path traversal and malformed digests", async () => {
    const store = new FsBlobStore(tmpRoot);
    const bad = [
      "../../etc/passwd",
      "..\\..\\windows\\win.ini",
      "A".repeat(64),
      "a".repeat(63),
      "a".repeat(65),
      `${"a".repeat(62)}/.`,
      ` ${"a".repeat(64)}`,
      `${"a".repeat(64)}\n`,
      "",
    ];
    for (const sha of bad) {
      await expect(store.get(sha)).rejects.toThrow(/Invalid blob digest/);
      await expect(store.has(sha)).rejects.toThrow(/Invalid blob digest/);
      await expect(store.delete(sha)).rejects.toThrow(/Invalid blob digest/);
    }
    expect(() => assertSha256(42)).toThrow();
    expect(() => assertSha256(`${"a".repeat(64)}\0`)).toThrow(/Invalid blob digest/);
    expect(() => assertSha256(`aa\0${"b".repeat(61)}`)).toThrow(/Invalid blob digest/);
  });

  it("deletes the temp file if write or fsync fails", async () => {
    const store = new FsBlobStore(tmpRoot);
    const realOpen = fs.promises.open.bind(fs.promises);
    const openSpy = vi.spyOn(fs.promises, "open").mockImplementation(async (...args: Parameters<typeof fs.promises.open>) => {
      const fh = await realOpen(...args);
      if (String(args[0]).endsWith(".tmp")) {
        vi.spyOn(fh, "writeFile").mockRejectedValue(
          Object.assign(new Error("disk full"), { code: "ENOSPC" })
        );
      }
      return fh;
    });
    await expect(store.put(Buffer.from("will-fail"))).rejects.toThrow(/disk full/);
    openSpy.mockRestore();
    expect(fs.readdirSync(path.join(tmpRoot, "tmp"))).toEqual([]);
  });
});

describe("signS3Request", () => {
  it("matches the AWS SigV4 S3 GetObject example", () => {
    const headers = signS3Request({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
      headers: { Range: "bytes=0-9" },
      payloadSha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      region: "us-east-1",
      date: new Date("2013-05-24T00:00:00Z"),
    });
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request," +
        "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date," +
        "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
    );
  });
});

describe("S3BlobStore", () => {
  function fakeS3() {
    const objects = new Map<string, Buffer>();
    const calls: Array<{ method: string; url: string; headers: Record<string, string> }> = [];
    const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = init?.headers as Record<string, string>;
      calls.push({ method, url, headers });
      if (!headers.authorization?.startsWith("AWS4-HMAC-SHA256 ")) {
        return new Response(null, { status: 403 });
      }
      const key = new URL(url).pathname;
      if (method === "PUT") {
        const body = Buffer.from(init!.body as Uint8Array);
        expect(headers["x-amz-content-sha256"]).toBe(sha256Hex(body));
        objects.set(key, body);
        return new Response(null, { status: 200 });
      }
      const obj = objects.get(key);
      if (method === "DELETE") {
        objects.delete(key);
        return new Response(null, { status: 204 });
      }
      if (!obj) return new Response(null, { status: 404 });
      return new Response(method === "HEAD" ? null : new Uint8Array(obj), { status: 200 });
    }) as typeof fetch;
    return { objects, calls, fetchImpl };
  }

  it("round-trips through a signed path-style S3 API", async () => {
    const s3 = fakeS3();
    const store = new S3BlobStore(
      {
        endpoint: "https://acct.r2.cloudflarestorage.com/",
        bucket: "vault",
        accessKeyId: "AK",
        secretAccessKey: "SK",
        region: "auto",
      },
      s3.fetchImpl
    );
    const data = Buffer.from("remote bytes");
    const res = await store.put(data);
    expect(res.storageKind).toBe("S3");
    expect(s3.objects.has(`/vault/${res.storageKey}`)).toBe(true);
    expect(s3.calls.some((c) => c.headers.authorization.includes("/auto/s3/aws4_request"))).toBe(true);
    expect((await store.get(res.sha256))?.equals(data)).toBe(true);
    expect(await store.has(res.sha256)).toBe(true);
    // Second put of the same content does not upload again.
    const puts = s3.calls.filter((c) => c.method === "PUT").length;
    await store.put(data);
    expect(s3.calls.filter((c) => c.method === "PUT").length).toBe(puts);
    expect(await store.delete(res.sha256)).toBe(true);
    expect(await store.delete(res.sha256)).toBe(false);
    expect(await store.get(res.sha256)).toBeNull();
    await expect(store.get("../x")).rejects.toThrow(/Invalid blob digest/);
  });

  it("maps HEAD 404 to false, throws on 5xx, and round-trips zero-byte blobs", async () => {
    const s3 = fakeS3();
    const store = new S3BlobStore(
      {
        endpoint: "https://acct.r2.cloudflarestorage.com",
        bucket: "vault",
        accessKeyId: "AK",
        secretAccessKey: "SK",
        region: "auto",
      },
      s3.fetchImpl
    );
    const empty = await store.put(Buffer.alloc(0));
    expect(empty.sizeBytes).toBe(0);
    expect(await store.has(empty.sha256)).toBe(true);
    expect(await store.get(empty.sha256)).toEqual(Buffer.alloc(0));
    expect(await store.has("b".repeat(64))).toBe(false);

    // A 5xx on HEAD must throw from has() and delete(), not read as
    // "absent": silently dropping blobs on a server hiccup loses data.
    let status = 500;
    const failing = new S3BlobStore(
      {
        endpoint: "https://acct.r2.cloudflarestorage.com",
        bucket: "vault",
        accessKeyId: "AK",
        secretAccessKey: "SK",
        region: "auto",
      },
      (async () => new Response(null, { status })) as typeof fetch
    );
    await expect(failing.has("c".repeat(64))).rejects.toThrow(/HTTP 500/);
    await expect(failing.delete("c".repeat(64))).rejects.toThrow(/HTTP 500/);
    status = 404;
    expect(await failing.has("c".repeat(64))).toBe(false);
    expect(await failing.delete("c".repeat(64))).toBe(false);
  });

  it("rejects remote http endpoints but allows localhost and never leaks secrets", async () => {
    const cfg = {
      bucket: "vault",
      accessKeyId: "AKIA_SECRET_ID",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      region: "us-east-1",
    };
    expect(() => new S3BlobStore({ ...cfg, endpoint: "http://evil.example.com" })).toThrow(/https/);
    expect(() => new S3BlobStore({ ...cfg, endpoint: "ftp://127.0.0.1" })).toThrow(/http\(s\)/);
    expect(() => assertS3Endpoint("http://attacker.test")).toThrow(/https/);
    const local = new S3BlobStore({ ...cfg, endpoint: "http://localhost:9000/prefix/" }, async () => {
      throw new Error(`connect failed AKIA_SECRET_ID ${cfg.secretAccessKey}`);
    });
    await expect(local.get("a".repeat(64))).rejects.toSatisfy(
      (err: unknown) => err instanceof Error && err.message === "S3 GET failed"
    );

    const calls: string[] = [];
    const encoded = new S3BlobStore(
      { ...cfg, endpoint: "https://s3.example.com", bucket: "vault name" },
      (async (input: URL | RequestInfo) => {
        calls.push(String(input));
        return new Response(null, { status: 404 });
      }) as typeof fetch
    );
    expect(await encoded.get("ab".repeat(32))).toBeNull();
    expect(calls[0]).toContain("/vault%20name/objects/ab/");
    expect(calls[0]).not.toContain(" ");
  });
});

describe("getBlobStore", () => {
  it("selects S3 only when mode is s3 and fully configured", () => {
    const s3Env = {
      VAULT_STORAGE_MODE: "s3",
      VAULT_S3_ENDPOINT: "https://s3.example.com",
      VAULT_S3_BUCKET: "b",
      VAULT_S3_ACCESS_KEY_ID: "k",
      VAULT_S3_SECRET_ACCESS_KEY: "s",
      TITLEIX_VAULT_DIR: tmpRoot,
    };
    expect(getBlobStore(s3Env).kind).toBe("S3");
    expect(getBlobStore({ ...s3Env, VAULT_S3_BUCKET: "" }).kind).toBe("FS");
    expect(getBlobStore({ TITLEIX_VAULT_DIR: tmpRoot }).kind).toBe("FS");
  });
});

describe("gcUnreferencedBlobs (PGlite)", () => {
  let handle: LocalDatabaseHandle;
  let db: PrismaClient;

  beforeAll(async () => {
    handle = await bootstrapLocalPGlite({ inMemory: true, seedOnFirstRun: false });
    db = handle.prisma;
  }, 120_000);

  afterAll(async () => {
    await handle?.close();
  });

  it("sweeps only unreferenced blobs older than the grace period", async () => {
    const store = new FsBlobStore(tmpRoot);
    const old = new Date(Date.now() - 48 * 3600_000);
    const put = async (text: string, lastReferencedAt: Date) => {
      const r = await store.put(Buffer.from(text));
      await db.storedBlob.create({
        data: {
          sha256: r.sha256,
          sizeBytes: r.sizeBytes,
          mimeType: "text/plain",
          storageKind: "FS",
          storageKey: r.storageKey,
          lastReferencedAt,
        },
      });
      return r.sha256;
    };
    const orphanOld = await put("orphan old", old);
    const orphanFresh = await put("orphan fresh", new Date());
    const referenced = await put("referenced", old);

    const doc = await db.archivedDocument.create({
      data: { title: "Doc", kind: "GUIDANCE" },
    });
    await db.documentVersion.create({
      data: { documentId: doc.id, versionNumber: 1, blobSha256: referenced, sniffedMime: "text/plain" },
    });

    const dry = await gcUnreferencedBlobs({ prisma: db, store, dryRun: true });
    expect(dry).toEqual({ scanned: 1, deleted: 0 });
    expect(await store.has(orphanOld)).toBe(true);

    const res = await gcUnreferencedBlobs({ prisma: db, store });
    expect(res).toEqual({ scanned: 1, deleted: 1 });
    expect(await store.has(orphanOld)).toBe(false);
    expect(await db.storedBlob.findUnique({ where: { sha256: orphanOld } })).toBeNull();
    expect(await store.has(orphanFresh)).toBe(true);
    expect(await store.has(referenced)).toBe(true);

    // With a zero grace period the fresh orphan goes too; referenced stays.
    const res2 = await gcUnreferencedBlobs({ prisma: db, store, graceMs: 0 });
    expect(res2).toEqual({ scanned: 1, deleted: 1 });
    expect(await store.has(orphanFresh)).toBe(false);
    expect(await store.has(referenced)).toBe(true);
    expect(await db.storedBlob.count()).toBe(1);
  });

  it("keeps sweeping when a concurrent version insert trips FK RESTRICT", async () => {
    const store = new FsBlobStore(tmpRoot);
    const old = new Date(Date.now() - 48 * 3600_000);
    const put = async (text: string) => {
      const r = await store.put(Buffer.from(text));
      await db.storedBlob.create({
        data: {
          sha256: r.sha256,
          sizeBytes: r.sizeBytes,
          mimeType: "text/plain",
          storageKind: "FS",
          storageKey: r.storageKey,
          lastReferencedAt: old,
        },
      });
      return r.sha256;
    };
    const first = await put("gc-race-a");
    const second = await put("gc-race-b");
    const realDeleteMany = db.storedBlob.deleteMany.bind(db.storedBlob);
    let threw = false;
    const spy = vi.spyOn(db.storedBlob, "deleteMany").mockImplementation(((args) => {
      if (!threw) {
        threw = true;
        return Promise.reject(Object.assign(new Error("Foreign key constraint violated"), { code: "P2003" }));
      }
      return realDeleteMany(args);
    }) as typeof realDeleteMany);
    const res = await gcUnreferencedBlobs({ prisma: db, store, graceMs: 0 });
    spy.mockRestore();
    expect(res.scanned).toBeGreaterThanOrEqual(2);
    expect(res.deleted).toBeGreaterThanOrEqual(1);
    const leftover =
      Number(await store.has(first)) + Number(await store.has(second));
    expect(leftover).toBe(1);
  });

  it("skips blobs on raw PGlite driver FK errors (SQLSTATE 23503)", async () => {
    const store = new FsBlobStore(tmpRoot);
    const old = new Date(Date.now() - 48 * 3600_000);
    const put = async (text: string) => {
      const r = await store.put(Buffer.from(text));
      await db.storedBlob.create({
        data: {
          sha256: r.sha256,
          sizeBytes: r.sizeBytes,
          mimeType: "text/plain",
          storageKind: "FS",
          storageKey: r.storageKey,
          lastReferencedAt: old,
        },
      });
      return r.sha256;
    };
    const a = await put("gc-pglite-a");
    const b = await put("gc-pglite-b");
    const realDeleteMany = db.storedBlob.deleteMany.bind(db.storedBlob);
    let threw = false;
    const spy = vi.spyOn(db.storedBlob, "deleteMany").mockImplementation(((args) => {
      if (!threw) {
        threw = true;
        // Raw driver error shape, not wrapped in a Prisma P2003.
        return Promise.reject(
          Object.assign(
            new Error(
              'update or delete on table "stored_blobs" violates foreign key ' +
                'constraint "document_versions_blob_sha256_stored_blobs_sha256_fkey" ' +
                'on table "document_versions"'
            ),
            { code: "23503" }
          )
        );
      }
      return realDeleteMany(args);
    }) as typeof realDeleteMany);
    const res = await gcUnreferencedBlobs({ prisma: db, store, graceMs: 0 });
    spy.mockRestore();
    expect(res.scanned).toBeGreaterThanOrEqual(2);
    expect(res.deleted).toBeGreaterThanOrEqual(1);
    // The FK-protected blob's bytes must still be on disk.
    expect(Number(await store.has(a)) + Number(await store.has(b))).toBeGreaterThanOrEqual(1);
    // Leave the database tidy: sweep whatever the race left behind.
    await gcUnreferencedBlobs({ prisma: db, store, graceMs: 0 });
  });

  it("rethrows non-FK database errors instead of swallowing them", async () => {
    const store = new FsBlobStore(tmpRoot);
    const old = new Date(Date.now() - 48 * 3600_000);
    const r = await store.put(Buffer.from("gc-conn-fail"));
    await db.storedBlob.create({
      data: {
        sha256: r.sha256,
        sizeBytes: r.sizeBytes,
        mimeType: "text/plain",
        storageKind: "FS",
        storageKey: r.storageKey,
        lastReferencedAt: old,
      },
    });
    const spy = vi
      .spyOn(db.storedBlob, "deleteMany")
      .mockRejectedValue(Object.assign(new Error("connection refused"), { code: "P1001" }));
    await expect(gcUnreferencedBlobs({ prisma: db, store, graceMs: 0 })).rejects.toThrow(
      /connection refused/
    );
    spy.mockRestore();
    // Nothing was deleted: the blob row and its bytes survive.
    expect(await db.storedBlob.findUnique({ where: { sha256: r.sha256 } })).not.toBeNull();
    expect(await store.has(r.sha256)).toBe(true);
    // Clean up so later assertions on the table are not affected.
    await db.storedBlob.delete({ where: { sha256: r.sha256 } });
  });
});
