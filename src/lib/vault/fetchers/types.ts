/**
 * Shared types and helpers for upstream document fetchers.
 *
 * Every network call goes through an injected `FetchFn` (production default:
 * `safeFetchWithPolicy`), so tests never touch the network and no fetcher can
 * bypass the host policy / SSRF guards.
 */
import { createHash } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

import {
  SafeFetchError,
  isSafeFetchError,
  readSafeFetchBuffer,
  sniffContentType,
  type SafeFetchResult,
} from "@/lib/net/safe-fetch";
import { safeFetchWithPolicy, type SafeFetchWithPolicyOptions } from "../fetch-policy";
import { consumeApiQuota, type QuotaConsumption } from "../quota";

/** Mirror of the Prisma `DocumentKind` enum (kept local so tsc works pre-generate). */
export type DocumentKind =
  | "BILL_TEXT"
  | "STATUTE"
  | "REGULATION"
  | "GUIDANCE"
  | "COURT_FILING"
  | "FISCAL_NOTE"
  | "REPORT"
  | "OTHER";

export const DOCUMENT_KINDS: readonly DocumentKind[] = [
  "BILL_TEXT",
  "STATUTE",
  "REGULATION",
  "GUIDANCE",
  "COURT_FILING",
  "FISCAL_NOTE",
  "REPORT",
  "OTHER",
];

export type UpstreamSource =
  | "legiscan"
  | "congress"
  | "openstates"
  | "federal-register"
  | "courtlistener"
  | "url";

/** Per-file document bytes captured upstream, with immutable provenance. */
export interface FetchedDocumentFile {
  data: Buffer;
  sha256: string;
  sizeBytes: number;
  sniffedMime: string;
  declaredMime: string | null;
  requestUrl: string;
  finalUrl: string;
  httpStatus: number;
  etag: string | null;
  retrievedAt: Date;
  /** Upstream-declared hash (LegiScan change_hash, RECAP sha1, ...). */
  upstreamHash: string | null;
  /** Human-readable label, e.g. "Introduced (Formatted XML)". */
  label?: string;
  kind?: DocumentKind;
}

export interface UpstreamFetchResult {
  source: UpstreamSource;
  sourceId: string;
  /** True when nothing was downloaded because the upstream hash is unchanged. */
  skipped: boolean;
  skipReason?: "unchanged" | "not_available" | "no_text";
  title: string;
  kind: DocumentKind;
  citation: string | null;
  publishedAt: Date | null;
  upstreamHash: string | null;
  /** Primary document first; extra files (PDF twin, fiscal notes) follow. */
  files: FetchedDocumentFile[];
  metadata: Record<string, unknown>;
}

export type FetchFn = (
  url: string,
  options?: SafeFetchWithPolicyOptions
) => Promise<SafeFetchResult>;

export type ConsumeQuotaFn = (
  source: string,
  limitCount: number,
  cost?: number
) => Promise<QuotaConsumption>;

export interface FetcherDeps {
  fetch: FetchFn;
  consumeQuota: ConsumeQuotaFn;
  env: Record<string, string | undefined>;
  now: () => Date;
}

export function defaultFetcherDeps(overrides: Partial<FetcherDeps> = {}): FetcherDeps {
  return {
    fetch: overrides.fetch ?? ((url, options) => safeFetchWithPolicy(url, options)),
    consumeQuota:
      overrides.consumeQuota ?? ((source, limit, cost) => consumeApiQuota(source, limit, cost)),
    env: overrides.env ?? process.env,
    now: overrides.now ?? (() => new Date()),
  };
}

export interface FetchOptions {
  /** Upstream hash of the version already archived (skip when unchanged). */
  existingUpstreamHash?: string | null;
  deps?: Partial<FetcherDeps>;
}

/** 25 MB cap for every archived document file. */
export const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024;
/** API JSON bodies are small; cap them tightly. */
export const MAX_JSON_BYTES = 5 * 1024 * 1024;

export class FetcherError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 502, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "FetcherError";
    this.code = code;
    this.status = status;
  }
}

export function isFetcherError(value: unknown): value is FetcherError {
  return value instanceof FetcherError;
}

export function headerValue(headers: IncomingHttpHeaders, name: string): string | null {
  const v = headers[name.toLowerCase()];
  if (Array.isArray(v)) return v[0] ?? null;
  return v ?? null;
}

export function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Remove every occurrence of `secret` (and `key=`/`api_key=` values) from a message. */
export function redact(message: string, secret?: string | null): string {
  let out = message;
  if (secret) out = out.split(secret).join("[REDACTED]");
  return out.replace(/([?&](?:api_)?key=)[^&\s"']+/gi, "$1[REDACTED]");
}

/**
 * Re-throw any fetch failure with the API key scrubbed from message and URL.
 * `SafeFetchError` codes are preserved so callers can map them to statuses.
 */
function rethrowRedacted(error: unknown, secret?: string | null): never {
  if (isSafeFetchError(error)) {
    throw new SafeFetchError(error.code, redact(error.message, secret), {
      url: error.url ? redact(error.url, secret) : undefined,
    });
  }
  if (error instanceof FetcherError) throw error;
  const message = error instanceof Error ? error.message : String(error);
  throw new FetcherError("NETWORK_ERROR", redact(message, secret));
}

export interface JsonResponse<T = unknown> {
  status: number;
  headers: IncomingHttpHeaders;
  body: T;
}

/** GET a JSON API endpoint; non-2xx statuses throw `FetcherError`. */
export async function getJson<T = unknown>(
  deps: FetcherDeps,
  url: string,
  init: { headers?: Record<string, string>; secret?: string | null; source: string }
): Promise<JsonResponse<T>> {
  let result: SafeFetchResult;
  let text: string;
  try {
    result = await deps.fetch(url, {
      headers: { Accept: "application/json", ...(init.headers ?? {}) },
      maxBytes: MAX_JSON_BYTES,
    });
    text = (await readSafeFetchBuffer(result, MAX_JSON_BYTES)).toString("utf8");
  } catch (error) {
    rethrowRedacted(error, init.secret);
  }
  if (result.status === 404) {
    throw new FetcherError("NOT_FOUND", `${init.source}: upstream record not found`, 404);
  }
  if (result.status === 429) {
    throw new FetcherError("RATE_LIMITED", `${init.source}: upstream rate limit reached`, 429);
  }
  if (result.status < 200 || result.status >= 300) {
    throw new FetcherError(
      "UPSTREAM_ERROR",
      `${init.source}: upstream responded with HTTP ${result.status}`
    );
  }
  try {
    return { status: result.status, headers: result.headers, body: JSON.parse(text) as T };
  } catch {
    throw new FetcherError("BAD_RESPONSE", `${init.source}: upstream returned invalid JSON`);
  }
}

/** Build provenance for bytes already in memory (e.g. base64 API payloads). */
export function fileFromBytes(
  data: Buffer,
  provenance: {
    requestUrl: string;
    finalUrl?: string;
    httpStatus: number;
    etag?: string | null;
    retrievedAt: Date;
    declaredMime?: string | null;
    upstreamHash?: string | null;
    label?: string;
    kind?: DocumentKind;
  }
): FetchedDocumentFile {
  return {
    data,
    sha256: sha256Hex(data),
    sizeBytes: data.byteLength,
    sniffedMime: sniffContentType(data.subarray(0, 64 * 1024), provenance.declaredMime ?? undefined),
    declaredMime: provenance.declaredMime ?? null,
    requestUrl: provenance.requestUrl,
    finalUrl: provenance.finalUrl ?? provenance.requestUrl,
    httpStatus: provenance.httpStatus,
    etag: provenance.etag ?? null,
    retrievedAt: provenance.retrievedAt,
    upstreamHash: provenance.upstreamHash ?? null,
    label: provenance.label,
    kind: provenance.kind,
  };
}

/**
 * Download one document file (size-capped, magic-byte sniffed). Non-2xx
 * responses throw. `secret` is scrubbed from any error and from stored URLs.
 */
export async function downloadFile(
  deps: FetcherDeps,
  url: string,
  init: {
    headers?: Record<string, string>;
    trustedByProvenance?: boolean;
    secret?: string | null;
    upstreamHash?: string | null;
    label?: string;
    kind?: DocumentKind;
    maxBytes?: number;
    source: string;
  }
): Promise<FetchedDocumentFile> {
  const maxBytes = init.maxBytes ?? MAX_DOCUMENT_BYTES;
  const retrievedAt = deps.now();
  let result: SafeFetchResult;
  let data: Buffer;
  try {
    result = await deps.fetch(url, {
      headers: init.headers,
      maxBytes,
      trustedByProvenance: init.trustedByProvenance,
    });
    if (result.status < 200 || result.status >= 300) {
      await result.body.cancel().catch(() => undefined);
      throw new FetcherError(
        result.status === 404 ? "NOT_FOUND" : "UPSTREAM_ERROR",
        `${init.source}: document download failed with HTTP ${result.status}`,
        result.status === 404 ? 404 : 502
      );
    }
    data = await readSafeFetchBuffer(result, maxBytes);
  } catch (error) {
    rethrowRedacted(error, init.secret);
  }
  return fileFromBytes(data, {
    requestUrl: redact(result.requestUrl, init.secret),
    finalUrl: redact(result.finalUrl, init.secret),
    httpStatus: result.status,
    etag: headerValue(result.headers, "etag"),
    retrievedAt,
    declaredMime: headerValue(result.headers, "content-type"),
    upstreamHash: init.upstreamHash ?? null,
    label: init.label,
    kind: init.kind,
  });
}

export function requireEnv(deps: FetcherDeps, name: string, source: string): string {
  const value = deps.env[name]?.trim();
  if (!value) {
    throw new FetcherError("NOT_CONFIGURED", `${source}: ${name} is not set`, 503);
  }
  return value;
}

export function parseDate(value: unknown): Date | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}
