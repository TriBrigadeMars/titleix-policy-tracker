/**
 * ArcGIS FeatureServer / MapServer layer pager (attributes only).
 *
 *  1. Probe `<layer>?f=json` for `maxRecordCount`,
 *     `advancedQueryCapabilities.supportsPagination` and the object-id field
 *     (`objectIdField`, else the `esriFieldTypeOID` entry in `fields`).
 *  2. With pagination: `query?where=1=1&outFields=…&returnGeometry=false`
 *     paged by `resultOffset` + `resultRecordCount`, ordered by the OID.
 *  3. Without pagination: `returnIdsOnly=true`, then batches of
 *     `min(maxRecordCount, 500)` `objectIds`.
 *
 * Geometry is never requested: boundaries come from one canonical Census
 * vintage in the tile pipeline. Every request goes through `safeFetch` with
 * an explicit host allowlist, every envelope is validated with Zod, and
 * `maxPages` / `maxRecords` fail closed (throw) instead of truncating.
 */
import { z } from "zod";
import {
  DEFAULT_MAX_BYTES,
  readSafeFetchText,
  safeFetch,
  type SafeFetchOptions,
} from "@/lib/net/safe-fetch";
import { parseDelimitedRecords, resolveTextSource, sha256Hex, type TextSource } from "./bulk";

export const DEFAULT_ARCGIS_MAX_PAGES = 2_000;
export const DEFAULT_ARCGIS_MAX_RECORDS = 250_000;
/** Cap on objectIds per request (URL length, server load). */
export const ARCGIS_OBJECT_ID_BATCH = 500;
/** Used when a layer does not advertise `maxRecordCount`. */
export const ARCGIS_FALLBACK_PAGE_SIZE = 1_000;

export type ArcgisErrorCode =
  | "INVALID_LAYER_URL"
  | "HTTP_ERROR"
  | "BAD_RESPONSE"
  | "SERVICE_ERROR"
  | "NO_OBJECT_ID_FIELD"
  | "MAX_PAGES_EXCEEDED"
  | "MAX_RECORDS_EXCEEDED";

export class ArcgisError extends Error {
  constructor(
    readonly code: ArcgisErrorCode,
    message: string
  ) {
    super(message);
    this.name = "ArcgisError";
  }
}

// ---------------------------------------------------------------------------
// Envelopes
// ---------------------------------------------------------------------------

const serviceErrorSchema = z.object({
  error: z.object({ code: z.number().optional(), message: z.string().optional() }).loose(),
});

const layerInfoSchema = z
  .object({
    name: z.string().optional(),
    maxRecordCount: z.number().int().positive().optional(),
    objectIdField: z.string().optional(),
    advancedQueryCapabilities: z
      .object({ supportsPagination: z.boolean().optional() })
      .loose()
      .optional(),
    fields: z
      .array(z.object({ name: z.string(), type: z.string().optional() }).loose())
      .nullable()
      .optional(),
  })
  .loose();

const attributeValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);

const featurePageSchema = z
  .object({
    features: z.array(z.object({ attributes: z.record(z.string(), attributeValue) }).loose()),
    exceededTransferLimit: z.boolean().optional(),
  })
  .loose();

const idsSchema = z
  .object({
    objectIdFieldName: z.string().optional(),
    objectIds: z.array(z.number().int()).nullable().optional(),
  })
  .loose();

export type ArcgisAttributes = Record<string, string | number | boolean | null>;

export interface ArcgisLayerInfo {
  name: string | null;
  maxRecordCount: number;
  supportsPagination: boolean;
  objectIdField: string;
}

export interface ArcgisRequestOptions {
  /**
   * Required explicit host allowlist (exact or `*.domain`). It replaces the
   * default allowlist so a manifest can only reach the hosts it names.
   */
  allowedHosts: readonly string[];
  /** Other `safeFetch` options (lookup/transport doubles, timeouts, …). */
  fetchOptions?: Omit<SafeFetchOptions, "allowedHosts" | "additionalAllowedHosts" | "trustedByProvenance">;
  signal?: AbortSignal;
}

export interface ArcgisQueryOptions extends ArcgisRequestOptions {
  /** Fields to return; default `["*"]`. */
  outFields?: readonly string[];
  /** Default `1=1`. */
  where?: string;
  /** Page size; clamped to the layer's `maxRecordCount`. */
  pageSize?: number;
  maxPages?: number;
  maxRecords?: number;
  /** Force the objectIds strategy even when pagination is supported. */
  forceObjectIds?: boolean;
}

export interface ArcgisQueryResult {
  info: ArcgisLayerInfo;
  records: ArcgisAttributes[];
  strategy: "offset" | "objectIds";
  requests: number;
}

const LAYER_PATH_RE = /\/(FeatureServer|MapServer)\/\d+$/;

/** Normalize a layer URL (`…/FeatureServer/<n>`), stripping query/hash. */
export function normalizeLayerUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new ArcgisError("INVALID_LAYER_URL", `Not a URL: ${input}`);
  }
  url.search = "";
  url.hash = "";
  url.pathname = url.pathname.replace(/\/+$/, "");
  if (url.protocol !== "https:" || !LAYER_PATH_RE.test(url.pathname)) {
    throw new ArcgisError(
      "INVALID_LAYER_URL",
      `Expected an https …/FeatureServer/<n> or …/MapServer/<n> layer URL, got ${input}`
    );
  }
  return url;
}

function requireAllowlist(opts: ArcgisRequestOptions): readonly string[] {
  const hosts = opts.allowedHosts;
  if (!Array.isArray(hosts) || hosts.length === 0 || hosts.some((h) => typeof h !== "string" || !h.trim())) {
    throw new ArcgisError("INVALID_LAYER_URL", "ArcGIS requests require an explicit, non-empty allowedHosts list");
  }
  return hosts;
}

async function getJson<T>(url: URL, schema: z.ZodType<T>, opts: ArcgisRequestOptions, what: string): Promise<T> {
  const allowedHosts = requireAllowlist(opts);
  const maxBytes = opts.fetchOptions?.maxBytes ?? DEFAULT_MAX_BYTES;
  const res = await safeFetch(url, {
    ...opts.fetchOptions,
    allowedHosts,
    signal: opts.signal ?? opts.fetchOptions?.signal,
    headers: { accept: "application/json", ...opts.fetchOptions?.headers },
  });
  if (res.status < 200 || res.status >= 300) {
    await res.body.cancel().catch(() => undefined);
    throw new ArcgisError("HTTP_ERROR", `${what}: HTTP ${res.status}`);
  }
  const text = await readSafeFetchText(res, maxBytes);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ArcgisError("BAD_RESPONSE", `${what}: response is not JSON`);
  }
  const svcErr = serviceErrorSchema.safeParse(json);
  if (svcErr.success) {
    const e = svcErr.data.error;
    throw new ArcgisError("SERVICE_ERROR", `${what}: ArcGIS error ${e.code ?? "?"}: ${e.message ?? "unknown"}`);
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ArcgisError(
      "BAD_RESPONSE",
      `${what}: unexpected envelope (${issue ? `${issue.path.join(".") || "(root)"}: ${issue.message}` : "invalid"})`
    );
  }
  return parsed.data;
}

function withParams(base: URL, suffix: string, params: Record<string, string>): URL {
  const url = new URL(base.href + suffix);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url;
}

/** Probe `<layer>?f=json`. */
export async function probeArcgisLayer(layerUrl: string, opts: ArcgisRequestOptions): Promise<ArcgisLayerInfo> {
  const base = normalizeLayerUrl(layerUrl);
  const info = await getJson(withParams(base, "", { f: "json" }), layerInfoSchema, opts, "layer probe");
  // Some servers report an empty `objectIdField`; treat it as missing so the
  // `fields[]` esriFieldTypeOID fallback still applies.
  const declared = info.objectIdField?.trim();
  const oid = declared || info.fields?.find((f) => f.type === "esriFieldTypeOID")?.name || null;
  if (!oid) {
    throw new ArcgisError("NO_OBJECT_ID_FIELD", "layer has no objectIdField or esriFieldTypeOID field");
  }
  return {
    name: info.name ?? null,
    maxRecordCount: info.maxRecordCount ?? ARCGIS_FALLBACK_PAGE_SIZE,
    supportsPagination: info.advancedQueryCapabilities?.supportsPagination === true,
    objectIdField: oid,
  };
}

function positiveInt(n: number | undefined, fallback: number, label: string): number {
  if (n === undefined) return fallback;
  if (!Number.isInteger(n) || n <= 0) throw new RangeError(`${label} must be a positive integer (got ${n})`);
  return n;
}

/** Fetch every matching feature's attributes (no geometry). */
export async function fetchArcgisAttributes(
  layerUrl: string,
  opts: ArcgisQueryOptions
): Promise<ArcgisQueryResult> {
  const base = normalizeLayerUrl(layerUrl);
  const maxPages = positiveInt(opts.maxPages, DEFAULT_ARCGIS_MAX_PAGES, "maxPages");
  const maxRecords = positiveInt(opts.maxRecords, DEFAULT_ARCGIS_MAX_RECORDS, "maxRecords");
  const info = await probeArcgisLayer(base.href, opts);
  let requests = 1;
  const outFields = (opts.outFields?.length ? opts.outFields : ["*"]).join(",");
  const where = opts.where ?? "1=1";
  const records: ArcgisAttributes[] = [];

  const pushPage = (features: Array<{ attributes: ArcgisAttributes }>) => {
    for (const f of features) {
      records.push(f.attributes);
      if (records.length > maxRecords) {
        throw new ArcgisError("MAX_RECORDS_EXCEEDED", `more than ${maxRecords} records`);
      }
    }
  };

  if (info.supportsPagination && !opts.forceObjectIds) {
    const pageSize = Math.min(positiveInt(opts.pageSize, info.maxRecordCount, "pageSize"), info.maxRecordCount);
    let offset = 0;
    let lastPageKey: string | null = null;
    for (let page = 0; ; page++) {
      if (page >= maxPages) {
        throw new ArcgisError("MAX_PAGES_EXCEEDED", `more than ${maxPages} pages`);
      }
      const url = withParams(base, "/query", {
        where,
        outFields,
        returnGeometry: "false",
        orderByFields: info.objectIdField,
        resultOffset: String(offset),
        resultRecordCount: String(pageSize),
        f: "json",
      });
      const body = await getJson(url, featurePageSchema, opts, `query page ${page}`);
      requests++;
      const n = body.features.length;
      // Empty page, even with exceededTransferLimit, is the end — not a cue to retry.
      if (n === 0) break;
      const pageKey = body.features
        .map((f) => String(f.attributes[info.objectIdField] ?? JSON.stringify(f.attributes)))
        .join("\0");
      if (pageKey === lastPageKey) {
        throw new ArcgisError(
          "BAD_RESPONSE",
          `query page ${page}: resultOffset did not advance (identical records)`
        );
      }
      lastPageKey = pageKey;
      pushPage(body.features);
      // Servers may return fewer than requested (their own cap) while still
      // flagging exceededTransferLimit; advance by what actually arrived.
      offset += n;
      if (body.exceededTransferLimit !== true && n < pageSize) break;
    }
    return { info, records, strategy: "offset", requests };
  }

  const idsUrl = withParams(base, "/query", { where, returnIdsOnly: "true", f: "json" });
  const ids = await getJson(idsUrl, idsSchema, opts, "object id query");
  requests++;
  const objectIds = [...new Set(ids.objectIds ?? [])].sort((a, b) => a - b);
  if (objectIds.length === 0) {
    return { info, records, strategy: "objectIds", requests };
  }
  if (objectIds.length > maxRecords) {
    throw new ArcgisError("MAX_RECORDS_EXCEEDED", `${objectIds.length} object ids exceed maxRecords ${maxRecords}`);
  }
  const oidField = ids.objectIdFieldName ?? info.objectIdField;
  const batch = Math.min(
    info.maxRecordCount,
    ARCGIS_OBJECT_ID_BATCH,
    positiveInt(opts.pageSize, info.maxRecordCount, "pageSize")
  );
  const batches = Math.ceil(objectIds.length / batch);
  if (batches > maxPages) {
    throw new ArcgisError("MAX_PAGES_EXCEEDED", `${batches} objectId batches exceed maxPages ${maxPages}`);
  }
  for (let i = 0; i < objectIds.length; i += batch) {
    const chunk = objectIds.slice(i, i + batch);
    const url = withParams(base, "/query", {
      objectIds: chunk.join(","),
      outFields,
      returnGeometry: "false",
      orderByFields: oidField,
      f: "json",
    });
    const body = await getJson(url, featurePageSchema, opts, `objectIds batch ${i / batch}`);
    requests++;
    pushPage(body.features);
  }
  return { info, records, strategy: "objectIds", requests };
}

// ---------------------------------------------------------------------------
// Record sources for adapters
// ---------------------------------------------------------------------------

export type SourceRecord = Record<string, unknown>;

/**
 * Where an adapter reads flat records from: delimited/JSON text (inline or a
 * safe download), pre-parsed records, or an ArcGIS layer (attributes only).
 */
export type RecordSource =
  | TextSource
  | { kind: "records"; records: readonly SourceRecord[]; sourceUrl?: string }
  | ({ kind: "arcgis"; layerUrl: string } & Omit<ArcgisQueryOptions, "allowedHosts"> & {
        allowedHosts?: readonly string[];
      });

export interface ResolvedRecords {
  records: SourceRecord[];
  contentSha256: string;
  sourceUrl: string | null;
}

/** Parse CSV/TSV/pipe text or JSON (array, or `{ features: [{ attributes }] }`). */
export function parseRecordText(text: string, delimiter?: "," | "\t" | "|"): SourceRecord[] {
  const trimmed = text.replace(/^﻿/, "").trimStart();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    const json = JSON.parse(trimmed) as unknown;
    if (Array.isArray(json)) return json as SourceRecord[];
    const features = (json as { features?: Array<{ attributes?: SourceRecord }> }).features;
    if (Array.isArray(features)) return features.map((f) => f.attributes ?? {});
    throw new Error("JSON must be an array of records or have features[].attributes");
  }
  return parseDelimitedRecords(text, delimiter ? { delimiter } : {});
}

export async function resolveRecordSource(
  source: RecordSource,
  defaults: { allowedHosts: readonly string[]; delimiter?: "," | "\t" | "|" }
): Promise<ResolvedRecords> {
  if (source.kind === "records") {
    const records = [...source.records];
    return { records, contentSha256: sha256Hex(JSON.stringify(records)), sourceUrl: source.sourceUrl ?? null };
  }
  if (source.kind === "arcgis") {
    const { kind: _kind, layerUrl, allowedHosts, ...rest } = source;
    void _kind;
    const res = await fetchArcgisAttributes(layerUrl, {
      ...rest,
      allowedHosts: allowedHosts ?? defaults.allowedHosts,
    });
    return {
      records: res.records,
      contentSha256: sha256Hex(JSON.stringify(res.records)),
      sourceUrl: normalizeLayerUrl(layerUrl).href,
    };
  }
  // Downloads may reach the adapter's own hosts (added to the default
  // allowlist) unless the caller replaced the allowlist explicitly.
  const textSource: TextSource =
    source.kind === "url" && !source.fetchOptions?.allowedHosts
      ? {
          ...source,
          fetchOptions: {
            ...source.fetchOptions,
            additionalAllowedHosts: [
              ...(source.fetchOptions?.additionalAllowedHosts ?? []),
              ...defaults.allowedHosts,
            ],
          },
        }
      : source;
  const { text, contentSha256, sourceUrl } = await resolveTextSource(textSource);
  return { records: parseRecordText(text, defaults.delimiter), contentSha256, sourceUrl };
}

/** Case-insensitive field read; returns a string/number or null. */
export function field(rec: SourceRecord, key: string): string | number | null {
  let v = rec[key];
  if (v === undefined) {
    const lower = key.toLowerCase();
    const k = Object.keys(rec).find((x) => x.toLowerCase() === lower);
    v = k === undefined ? undefined : rec[k];
  }
  if (v === undefined || v === null) return null;
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? "true" : "false";
  return String(v);
}
