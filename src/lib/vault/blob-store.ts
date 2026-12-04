import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { prisma as defaultPrisma } from "@/lib/db";
import type { PrismaClient } from "@prisma/client";
import { ensurePrivateDir, resolveVaultDir } from "@/lib/local-runtime/paths";

/**
 * Content-addressed storage for vault document bytes. Every blob is keyed by
 * the lowercase hex SHA-256 of its content, so identical documents fetched
 * twice are stored once and a stored object can always be re-verified.
 */

export interface BlobWriteResult {
  sha256: string;
  sizeBytes: number;
  storageKey: string;
  storageKind: "FS" | "S3";
}

export interface BlobStore {
  readonly kind: "FS" | "S3";
  put(data: Uint8Array | Buffer): Promise<BlobWriteResult>;
  get(sha256: string): Promise<Buffer | null>;
  has(sha256: string): Promise<boolean>;
  delete(sha256: string): Promise<boolean>;
}

const SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * Throws unless `sha256` is exactly 64 lowercase hex characters. This is the
 * only thing standing between a caller-supplied hash and a filesystem path /
 * object key, so it is deliberately strict (no uppercase, no trimming).
 */
export function assertSha256(sha256: unknown): asserts sha256 is string {
  if (typeof sha256 !== "string" || !SHA256_RE.test(sha256)) {
    throw new Error("Invalid blob digest: expected 64 lowercase hex characters");
  }
}

export function sha256Hex(data: Uint8Array): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/** Relative object key shared by both backends: `objects/ab/<sha>`. */
export function blobStorageKey(sha256: string): string {
  assertSha256(sha256);
  return `objects/${sha256.slice(0, 2)}/${sha256}`;
}

function toBuffer(data: Uint8Array | Buffer): Buffer {
  return Buffer.isBuffer(data)
    ? data
    : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

function isErrno(err: unknown, ...codes: string[]): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    codes.includes((err as NodeJS.ErrnoException).code ?? "")
  );
}

// ---------------------------------------------------------------------------
// Filesystem backend
// ---------------------------------------------------------------------------

export class FsBlobStore implements BlobStore {
  readonly kind = "FS" as const;
  readonly rootDir: string;
  private prepared = false;

  constructor(rootDir: string = resolveVaultDir()) {
    this.rootDir = path.resolve(rootDir);
  }

  private prepare(): void {
    if (this.prepared) return;
    ensurePrivateDir(this.rootDir);
    fs.mkdirSync(path.join(this.rootDir, "objects"), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(this.rootDir, "tmp"), { recursive: true, mode: 0o700 });
    this.prepared = true;
  }

  /** Absolute path of an object. Validates the digest first. */
  objectPath(sha256: string): string {
    const key = blobStorageKey(sha256);
    const full = path.resolve(this.rootDir, ...key.split("/"));
    // Defence in depth: the regex already rules out traversal.
    if (!full.startsWith(path.join(this.rootDir, "objects") + path.sep)) {
      throw new Error("Blob path escaped the vault directory");
    }
    return full;
  }

  async put(data: Uint8Array | Buffer): Promise<BlobWriteResult> {
    const buf = toBuffer(data);
    const sha256 = sha256Hex(buf);
    const storageKey = blobStorageKey(sha256);
    const result: BlobWriteResult = {
      sha256,
      sizeBytes: buf.byteLength,
      storageKey,
      storageKind: "FS",
    };
    this.prepare();
    const finalPath = this.objectPath(sha256);

    // Already stored: content addressing makes the existing file identical.
    if (await this.verifyExisting(finalPath, sha256)) return result;

    const tmpPath = path.join(
      this.rootDir,
      "tmp",
      `${sha256}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`
    );
    // Always unlink the temp object — including when write/fsync fails —
    // so a full disk cannot leave orphan `.tmp` files behind.
    try {
      const fh = await fs.promises.open(tmpPath, "wx", 0o600);
      try {
        await fh.writeFile(buf);
        await fh.sync();
      } finally {
        await fh.close();
      }

      await fs.promises.mkdir(path.dirname(finalPath), { recursive: true, mode: 0o700 });
      try {
        await fs.promises.rename(tmpPath, finalPath);
      } catch (err) {
        // Windows refuses to replace a file another process has open; if a
        // concurrent writer already landed identical bytes that is success.
        if (isErrno(err, "EPERM", "EACCES", "EEXIST", "EBUSY") &&
            (await this.verifyExisting(finalPath, sha256))) {
          return result;
        }
        throw err;
      }
      await fsyncDir(path.dirname(finalPath));
      return result;
    } finally {
      await fs.promises.rm(tmpPath, { force: true });
    }
  }

  private async verifyExisting(finalPath: string, sha256: string): Promise<boolean> {
    try {
      const existing = await fs.promises.readFile(finalPath);
      if (sha256Hex(existing) === sha256) return true;
      // Corrupt object (e.g. torn write from an older build): replace it.
      return false;
    } catch (err) {
      if (isErrno(err, "ENOENT")) return false;
      throw err;
    }
  }

  async get(sha256: string): Promise<Buffer | null> {
    const p = this.objectPath(sha256);
    let data: Buffer;
    try {
      data = await fs.promises.readFile(p);
    } catch (err) {
      if (isErrno(err, "ENOENT")) return null;
      throw err;
    }
    if (sha256Hex(data) !== sha256) {
      throw new Error(`Blob ${sha256} failed integrity verification`);
    }
    return data;
  }

  async has(sha256: string): Promise<boolean> {
    const p = this.objectPath(sha256);
    try {
      return (await fs.promises.stat(p)).isFile();
    } catch (err) {
      if (isErrno(err, "ENOENT")) return false;
      throw err;
    }
  }

  async delete(sha256: string): Promise<boolean> {
    const p = this.objectPath(sha256);
    try {
      await fs.promises.unlink(p);
      return true;
    } catch (err) {
      if (isErrno(err, "ENOENT")) return false;
      throw err;
    }
  }
}

/** Persist the rename itself (POSIX). Directories cannot be fsync'd on Windows. */
async function fsyncDir(dir: string): Promise<void> {
  if (process.platform === "win32") return;
  let fh: fs.promises.FileHandle | undefined;
  try {
    fh = await fs.promises.open(dir, "r");
    await fh.sync();
  } catch {
    // Best effort: some filesystems reject fsync on directories.
  } finally {
    await fh?.close();
  }
}

// ---------------------------------------------------------------------------
// S3 / R2 backend (AWS Signature V4, no SDK)
// ---------------------------------------------------------------------------

export interface S3Config {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
}

export interface SignS3RequestInput {
  method: string;
  url: URL;
  /** Headers to sign (names are lowercased). `host` is added automatically. */
  headers: Record<string, string>;
  payloadSha256: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  /** Request time; defaults to now. */
  date?: Date;
  service?: string;
}

function hmac(key: crypto.BinaryLike, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}

/** RFC 3986 encoding as required by SigV4 (S3 does not double-encode paths). */
function uriEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/** Decode a URI segment without throwing on malformed `%` sequences. */
function decodeUriComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isLocalS3Host(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

export function assertS3Endpoint(endpoint: string | URL): URL {
  let url: URL;
  try {
    url = typeof endpoint === "string" ? new URL(endpoint) : endpoint;
  } catch {
    throw new Error("VAULT_S3_ENDPOINT must be an http(s) URL");
  }
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && isLocalS3Host(url.hostname)) return url;
  if (url.protocol === "http:") {
    throw new Error("VAULT_S3_ENDPOINT must use https (http is only allowed for localhost)");
  }
  throw new Error("VAULT_S3_ENDPOINT must be an http(s) URL");
}

function redactS3Error(method: string): Error {
  return new Error(`S3 ${method} failed`);
}

function amzDate(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/**
 * Compute SigV4 headers for an S3 request. Returns the full header set to
 * send (including `authorization`, `x-amz-date`, `x-amz-content-sha256`).
 */
export function signS3Request(input: SignS3RequestInput): Record<string, string> {
  const service = input.service ?? "s3";
  const date = input.date ?? new Date();
  const stamp = amzDate(date);
  const day = stamp.slice(0, 8);

  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers)) {
    headers[k.toLowerCase()] = v.trim().replace(/\s+/g, " ");
  }
  headers.host = input.url.host;
  headers["x-amz-date"] = stamp;
  headers["x-amz-content-sha256"] = input.payloadSha256;

  const signedNames = Object.keys(headers).sort();
  const canonicalHeaders = signedNames.map((n) => `${n}:${headers[n]}\n`).join("");
  const signedHeaders = signedNames.join(";");

  const canonicalPath =
    input.url.pathname
      .split("/")
      .map((seg) => uriEncode(decodeUriComponentSafe(seg)))
      .join("/") || "/";
  const query = [...input.url.searchParams.entries()]
    .map(([k, v]) => [uriEncode(k), uriEncode(v)] as const)
    .sort(([a, av], [b, bv]) => (a === b ? (av < bv ? -1 : 1) : a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");

  const canonicalRequest = [
    input.method.toUpperCase(),
    canonicalPath,
    query,
    canonicalHeaders,
    signedHeaders,
    input.payloadSha256,
  ].join("\n");

  const scope = `${day}/${input.region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    stamp,
    scope,
    crypto.createHash("sha256").update(canonicalRequest, "utf8").digest("hex"),
  ].join("\n");

  const kDate = hmac(`AWS4${input.secretAccessKey}`, day);
  const kRegion = hmac(kDate, input.region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, "aws4_request");
  const signature = crypto
    .createHmac("sha256", kSigning)
    .update(stringToSign, "utf8")
    .digest("hex");

  headers.authorization =
    `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope},` +
    `SignedHeaders=${signedHeaders},Signature=${signature}`;
  return headers;
}

const EMPTY_SHA256 = sha256Hex(new Uint8Array(0));

export function readS3ConfigFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env
): S3Config | null {
  const endpoint = env.VAULT_S3_ENDPOINT?.trim();
  const bucket = env.VAULT_S3_BUCKET?.trim();
  const accessKeyId = env.VAULT_S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.VAULT_S3_SECRET_ACCESS_KEY?.trim();
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  // R2 accepts "auto"; AWS needs the bucket's real region.
  const region = env.VAULT_S3_REGION?.trim() || "us-east-1";
  return { endpoint, bucket, accessKeyId, secretAccessKey, region };
}

/** Path-style S3/R2-compatible store: `<endpoint>/<bucket>/objects/ab/<sha>`. */
export class S3BlobStore implements BlobStore {
  readonly kind = "S3" as const;
  private readonly config: S3Config;
  private readonly fetchImpl: typeof fetch;

  constructor(config: S3Config, fetchImpl: typeof fetch = globalThis.fetch) {
    const endpoint = assertS3Endpoint(config.endpoint);
    this.config = { ...config, endpoint: endpoint.origin + endpoint.pathname.replace(/\/+$/, "") };
    this.fetchImpl = fetchImpl;
  }

  private objectUrl(sha256: string): URL {
    return new URL(
      `${this.config.endpoint}/${uriEncode(this.config.bucket)}/${blobStorageKey(sha256)}`
    );
  }

  private async send(
    method: string,
    sha256: string,
    body?: Buffer
  ): Promise<Response> {
    const url = this.objectUrl(sha256);
    const payloadSha256 = body ? sha256Hex(body) : EMPTY_SHA256;
    const extra: Record<string, string> = {};
    if (body) {
      extra["content-type"] = "application/octet-stream";
      extra["content-length"] = String(body.byteLength);
    }
    const headers = signS3Request({
      method,
      url,
      headers: extra,
      payloadSha256,
      accessKeyId: this.config.accessKeyId,
      secretAccessKey: this.config.secretAccessKey,
      region: this.config.region,
    });
    // `host` is set by fetch itself and may not be overridden.
    delete headers.host;
    try {
      return await this.fetchImpl(url, {
        method,
        headers,
        body: body ? new Uint8Array(body) : undefined,
      });
    } catch {
      throw redactS3Error(method);
    }
  }

  async put(data: Uint8Array | Buffer): Promise<BlobWriteResult> {
    const buf = toBuffer(data);
    const sha256 = sha256Hex(buf);
    const result: BlobWriteResult = {
      sha256,
      sizeBytes: buf.byteLength,
      storageKey: blobStorageKey(sha256),
      storageKind: "S3",
    };
    if (await this.has(sha256)) return result;
    const res = await this.send("PUT", sha256, buf);
    if (!res.ok) {
      throw new Error(`S3 PUT failed with HTTP ${res.status}`);
    }
    return result;
  }

  async get(sha256: string): Promise<Buffer | null> {
    assertSha256(sha256);
    const res = await this.send("GET", sha256);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`S3 GET failed with HTTP ${res.status}`);
    const data = Buffer.from(await res.arrayBuffer());
    if (sha256Hex(data) !== sha256) {
      throw new Error(`Blob ${sha256} failed integrity verification`);
    }
    return data;
  }

  async has(sha256: string): Promise<boolean> {
    assertSha256(sha256);
    const res = await this.send("HEAD", sha256);
    if (res.status === 404) return false;
    if (!res.ok) throw new Error(`S3 HEAD failed with HTTP ${res.status}`);
    return true;
  }

  async delete(sha256: string): Promise<boolean> {
    // S3 DELETE is idempotent (204 either way), so probe first to report
    // whether something was actually removed.
    if (!(await this.has(sha256))) return false;
    const res = await this.send("DELETE", sha256);
    if (!res.ok && res.status !== 404) {
      throw new Error(`S3 DELETE failed with HTTP ${res.status}`);
    }
    return true;
  }
}

// ---------------------------------------------------------------------------
// Selection + garbage collection
// ---------------------------------------------------------------------------

export function getBlobStore(
  env: Readonly<Record<string, string | undefined>> = process.env
): BlobStore {
  if (env.VAULT_STORAGE_MODE?.trim().toLowerCase() === "s3") {
    const config = readS3ConfigFromEnv(env);
    if (config) return new S3BlobStore(config);
  }
  return new FsBlobStore();
}

const DEFAULT_GC_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * A row delete can race a version insert. Prisma surfaces that FK RESTRICT
 * as `P2003`; the PGlite/Postgres driver can also pass the raw SQLSTATE
 * `23503` or a constraint-message error through, including wrapped in a
 * `cause` chain.
 */
function isForeignKeyError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; typeof current === "object" && current !== null && depth < 5; depth++) {
    const e = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (e.code === "P2003" || e.code === "23503") return true;
    if (typeof e.message === "string" && /foreign key/i.test(e.message)) return true;
    current = e.cause;
  }
  return false;
}

/**
 * Mark-and-sweep GC: deletes `StoredBlob` rows (and their bytes) that no
 * `DocumentVersion` references and that have not been referenced for at
 * least `graceMs`. Only rows whose `storageKind` matches the store are swept.
 *
 * The row is deleted before the bytes; the `document_versions` FK is
 * `ON DELETE RESTRICT`, so a version inserted concurrently makes the row
 * delete fail and the blob is kept. Writers must upsert the `StoredBlob` row
 * (refreshing `lastReferencedAt`) in the same transaction as the version
 * that references it, which keeps freshly written blobs inside the grace
 * window.
 */
export async function gcUnreferencedBlobs(options?: {
  graceMs?: number;
  dryRun?: boolean;
  store?: BlobStore;
  /** Injected client (tests); defaults to the app's Prisma client. */
  prisma?: PrismaClient;
}): Promise<{ scanned: number; deleted: number }> {
  const db = options?.prisma ?? defaultPrisma;
  const store = options?.store ?? getBlobStore();
  const graceMs = Math.max(0, options?.graceMs ?? DEFAULT_GC_GRACE_MS);
  const cutoff = new Date(Date.now() - graceMs);

  const candidates = await db.storedBlob.findMany({
    where: {
      storageKind: store.kind,
      lastReferencedAt: { lte: cutoff },
      versions: { none: {} },
    },
    select: { sha256: true },
  });

  if (options?.dryRun) return { scanned: candidates.length, deleted: 0 };

  let deleted = 0;
  for (const { sha256 } of candidates) {
    if (!SHA256_RE.test(sha256)) continue; // never touch storage with a bad key
    let removed: number;
    try {
      const res = await db.storedBlob.deleteMany({
        where: {
          sha256,
          lastReferencedAt: { lte: cutoff },
          versions: { none: {} },
        },
      });
      removed = res.count;
    } catch (err) {
      // FK RESTRICT: a version started referencing this blob mid-sweep. Skip
      // it and keep sweeping; any other database error is a real failure.
      if (isForeignKeyError(err)) continue;
      throw err;
    }
    if (removed === 0) continue;
    await store.delete(sha256);
    deleted += 1;
  }
  return { scanned: candidates.length, deleted };
}
