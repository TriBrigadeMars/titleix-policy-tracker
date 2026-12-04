/**
 * Federal Register v1 ingest adapter (key-free).
 *
 * Daily sweeps query `https://www.federalregister.gov/api/v1/documents.json`
 * three ways and merge the results by `document_number`:
 *   1. By CFR part (`conditions[cfr][title]` + `conditions[cfr][part]`) for every
 *      part mapped to an enabled pillar in {@link FEDERAL_REGISTER_CFR_MAP}.
 *   2. By civil-rights agency (`conditions[agencies][]`), keeping only documents
 *      that cite a mapped CFR part or whose title/abstract match an enabled
 *      pillar's word-bounded rules.
 *   3. Executive orders (`conditions[type][]=PRESDOCU`), kept only when their
 *      title/abstract match an enabled pillar.
 *
 * Every request goes through `safeFetch` with an allowlist of exactly
 * `www.federalregister.gov`. Responses are validated with Zod; malformed
 * documents are skipped and a malformed page envelope fails the sweep.
 */
import { z } from "zod";

import { FETCH_TIMEOUT_MS, type IngestAdapter, type IngestOptions, type RawInstrument } from "@/lib/ingest";
import {
  DEFAULT_ENABLED_PILLARS,
  isPillarId,
  matchPillars,
  PILLAR_IDS,
  type PillarId,
} from "@/lib/ingest/pillar-rules";
import type { ScanStopReason } from "@/lib/ingest/schedule";
import {
  readSafeFetchText,
  safeFetch,
  type SafeFetchOptions,
} from "@/lib/net/safe-fetch";

export const FEDERAL_REGISTER_SOURCE = "federalregister";
export const FEDERAL_REGISTER_HOST = "www.federalregister.gov";
export const FEDERAL_REGISTER_DOCUMENTS_URL = `https://${FEDERAL_REGISTER_HOST}/api/v1/documents.json`;
export const FEDERAL_REGISTER_ALLOWED_HOSTS: readonly string[] = Object.freeze([FEDERAL_REGISTER_HOST]);

/** The API accepts up to 1000; 100 keeps each page small and bounded. */
export const FEDERAL_REGISTER_DEFAULT_PER_PAGE = 100;
export const FEDERAL_REGISTER_MAX_PER_PAGE = 1000;
/** Per-query page budget. Each query stops early once it hits this cap. */
export const FEDERAL_REGISTER_DEFAULT_MAX_PAGES = 5;
/** Default look-back for a daily sweep when no `since` is given. */
export const FEDERAL_REGISTER_DEFAULT_SINCE_DAYS = 30;
/** JSON page bodies are small; refuse anything absurd. */
export const FEDERAL_REGISTER_MAX_BYTES = 10 * 1024 * 1024;

/** Civil-rights agencies swept by slug (verified against `/api/v1/agencies/{slug}`). */
export const FEDERAL_REGISTER_AGENCIES = [
  "education-department",
  "health-and-human-services-department",
  "justice-department",
  "equal-employment-opportunity-commission",
  "federal-contract-compliance-programs-office",
  "architectural-and-transportation-barriers-compliance-board",
] as const;

/**
 * CFR part (`"<title> CFR <part>"`) → pillars it governs. `45 CFR 92`
 * implements ACA §1557, which incorporates Title IX, Title VI and §504.
 *
 * Employment (Title VII pillar): EEOC's 29 CFR 1604–1608 (sex, religion,
 * national origin, UGESP, affirmative action), 1620 (Equal Pay Act) and 1636
 * (Pregnant Workers Fairness Act); OFCCP's 41 CFR chapter 60 parts for
 * Executive Order 11246 contractors (60-1 obligations, 60-2 affirmative
 * action programs, 60-3 UGESP, 60-20 sex discrimination, 60-30 rules of
 * practice, 60-50 religion / national origin). 41 CFR 60-741 (Rehabilitation
 * Act §503) is both employment and disability. Chapter 60 parts are
 * hyphenated, so their cursor keys read `federalregister:cfr:41-60-1`.
 */
export const FEDERAL_REGISTER_CFR_MAP: Readonly<Record<string, readonly PillarId[]>> = Object.freeze({
  "34 CFR 106": ["title_ix"],
  "45 CFR 86": ["title_ix"],
  "45 CFR 92": ["title_ix", "title_vi", "ada_504"],
  "34 CFR 100": ["title_vi"],
  "45 CFR 80": ["title_vi"],
  "29 CFR 1604": ["title_vii"],
  "29 CFR 1605": ["title_vii"],
  "29 CFR 1606": ["title_vii"],
  "29 CFR 1607": ["title_vii"],
  "29 CFR 1608": ["title_vii"],
  "29 CFR 1620": ["title_vii"],
  "29 CFR 1636": ["title_vii"],
  "41 CFR 60-1": ["title_vii"],
  "41 CFR 60-2": ["title_vii"],
  "41 CFR 60-3": ["title_vii"],
  "41 CFR 60-20": ["title_vii"],
  "41 CFR 60-30": ["title_vii"],
  "41 CFR 60-50": ["title_vii"],
  "41 CFR 60-741": ["title_vii", "ada_504"],
  "28 CFR 35": ["ada_504"],
  "28 CFR 36": ["ada_504"],
  "34 CFR 104": ["ada_504"],
  "34 CFR 300": ["ada_504"],
  "45 CFR 84": ["ada_504"],
  "29 CFR 1630": ["ada_504"],
});

export function cfrKey(title: number | string, part: number | string): string {
  return `${String(title).trim()} CFR ${String(part).trim()}`;
}

/** CFR keys whose pillars intersect `enabled`, in map order. */
export function cfrPartsForPillars(enabled: readonly PillarId[]): string[] {
  return Object.entries(FEDERAL_REGISTER_CFR_MAP)
    .filter(([, pillars]) => pillars.some((p) => enabled.includes(p)))
    .map(([key]) => key);
}

const CFR_MAP_KEY_RE = /^(\d+) CFR (\d+(-\d+)?)$/;

/**
 * Split a map key such as `41 CFR 60-741` into title / part. Returns `null`
 * for anything that is not a numeric title and a numeric (optionally
 * hyphenated) part, so a hostile or mistyped key never becomes a query param.
 */
export function parseCfrMapKey(key: string): { title: string; part: string } | null {
  const match = CFR_MAP_KEY_RE.exec(key.trim());
  if (!match) return null;
  return { title: match[1], part: match[2] };
}

// ---------------------------------------------------------------------------
// Boundary schemas
// ---------------------------------------------------------------------------

const DateString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const CfrReferenceSchema = z.object({
  title: z.union([z.number(), z.string()]),
  part: z.union([z.number(), z.string()]),
});

const AgencySchema = z.object({
  slug: z.string().nullish(),
  name: z.string().nullish(),
});

export const FederalRegisterDocumentSchema = z.object({
  document_number: z.string().min(1),
  title: z.string().nullish(),
  type: z.string().min(1),
  subtype: z.string().nullish(),
  abstract: z.string().nullish(),
  action: z.string().nullish(),
  html_url: z.string().nullish(),
  citation: z.string().nullish(),
  publication_date: DateString.nullish(),
  effective_on: DateString.nullish(),
  comments_close_on: DateString.nullish(),
  signing_date: DateString.nullish(),
  executive_order_number: z.union([z.string(), z.number()]).nullish(),
  agencies: z.array(AgencySchema).nullish(),
  cfr_references: z.array(CfrReferenceSchema).nullish(),
});

export type FederalRegisterDocument = z.infer<typeof FederalRegisterDocumentSchema>;

/** Envelope only; each result is validated individually so one bad row is skipped. */
export const FederalRegisterPageSchema = z.object({
  count: z.number().int().nonnegative().optional(),
  total_pages: z.number().int().nonnegative().optional(),
  next_page_url: z.string().nullish(),
  results: z.array(z.unknown()).optional().default([]),
});

export const FEDERAL_REGISTER_FIELDS = [
  "document_number",
  "title",
  "type",
  "subtype",
  "abstract",
  "action",
  "html_url",
  "citation",
  "publication_date",
  "effective_on",
  "comments_close_on",
  "signing_date",
  "executive_order_number",
  "agencies",
  "cfr_references",
] as const;

// ---------------------------------------------------------------------------
// Mapping
// ---------------------------------------------------------------------------

/** A Federal Register row: a {@link RawInstrument} plus FR-specific metadata. */
export interface FederalRegisterInstrument extends RawInstrument {
  source: typeof FEDERAL_REGISTER_SOURCE;
  sourceId: string;
  /** End of the comment period (UTC midnight), for proposed rules. */
  commentsCloseAt: Date | null;
  /** Pillars this document is tagged with (CFR map ∪ text match), enabled only. */
  pillars: PillarId[];
  /** Mapped CFR parts the document amends, e.g. `["45 CFR 92"]`. */
  cfrParts: string[];
}

/** Parse a `YYYY-MM-DD` Federal Register date to a UTC-midnight Date. */
export function parseFederalRegisterDate(value: string | null | undefined): Date | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  // Reject rollovers such as 2024-02-30 / 2026-02-31.
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return date;
}

/** Keep a FR date string only when it is a real calendar day. */
function validDateString(value: string | null | undefined): string | null {
  return parseFederalRegisterDate(value) ? (value as string) : null;
}

/** Persist `html_url` only when it is an https URL (no javascript:/http:/etc.). */
export function httpsSourceUrl(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return trimmed;
  } catch {
    return null;
  }
}

function todayUtc(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/**
 * Notice noise: Paperwork Reduction Act collections, Sunshine Act meeting
 * notices, and routine meeting / grant / review-panel notices.
 *
 * Match administrative *phrases* only. Bare words such as "grant", "panel",
 * "meeting", or "advisory" appear in substantive civil-rights guidance
 * (e.g. "Title IX grant recipients", "compliance panel").
 */
const NOISE_PATTERNS: readonly RegExp[] = [
  /\bagency information collection\b/,
  /\binformation collection request\b/,
  /\bpaperwork reduction act\b/,
  /\bpra\b/,
  /\bsunshine act\b/,
  /\bnotice of meetings?\b/,
  /\badvisory committee meeting\b/,
  /\bopen meetings?\b/,
  /\b(peer |scientific )?review panels?\b/,
  /\bpanel review\b/,
  /\bapplications for new awards\b/,
  /\bnotice inviting applications\b/,
  /\brequest for proposals\b/,
  /\bgrant competition\b/,
  /\bnotice of (funding|availability)\b/,
  /\bfunding opportunit(y|ies)\b/,
];

export function isNoiseNotice(doc: Pick<FederalRegisterDocument, "title" | "action" | "abstract">): boolean {
  // Title and action describe the notice's purpose; the abstract is checked
  // only for the PRA / Sunshine markers, which are unambiguous there.
  const head = `${doc.title ?? ""} ${doc.action ?? ""}`.toLowerCase();
  if (NOISE_PATTERNS.some((re) => re.test(head))) return true;
  const abstract = (doc.abstract ?? "").toLowerCase();
  return /\bpaperwork reduction act\b|\bsunshine act\b|\binformation collection request\b/.test(abstract);
}

interface TypeStatus {
  type: RawInstrument["type"];
  status: RawInstrument["status"];
}

function typeAndStatus(doc: FederalRegisterDocument, now: Date): TypeStatus | null {
  const today = todayUtc(now);
  const inForce = (dateStr: string | null | undefined): boolean => {
    const date = parseFederalRegisterDate(dateStr);
    return date !== null && date.getTime() <= today.getTime();
  };
  switch (doc.type) {
    case "Proposed Rule":
      return { type: "REGULATION", status: "PROPOSED" };
    case "Rule":
      return { type: "REGULATION", status: inForce(doc.effective_on) ? "EFFECTIVE" : "PASSED" };
    case "Notice":
      return isNoiseNotice(doc) ? null : { type: "GUIDANCE", status: "EFFECTIVE" };
    case "Presidential Document": {
      const start = doc.effective_on ?? doc.signing_date ?? doc.publication_date;
      return { type: "EXECUTIVE_ORDER", status: inForce(start) ? "EFFECTIVE" : "PASSED" };
    }
    default:
      return null;
  }
}

export interface FederalRegisterMapOptions {
  enabledPillars?: readonly PillarId[];
  now?: Date;
  /**
   * Keep documents that neither cite a mapped CFR part nor match a pillar's
   * text rules. CFR-part sweeps set this: the query itself is the relevance
   * signal, even when the API returned a document whose references are sparse.
   */
  trustQuery?: readonly PillarId[];
}

/**
 * Map one validated Federal Register document. Returns `null` when the
 * document is an unsupported type, a noise notice, or not relevant to any
 * enabled pillar. Pure: no I/O.
 */
export function mapFederalRegisterDocument(
  doc: FederalRegisterDocument,
  opts: FederalRegisterMapOptions = {}
): FederalRegisterInstrument | null {
  const enabled = opts.enabledPillars ?? DEFAULT_ENABLED_PILLARS;
  const now = opts.now ?? new Date();
  const ts = typeAndStatus(doc, now);
  if (!ts) return null;

  const cfrParts: string[] = [];
  const pillarSet = new Set<PillarId>();
  for (const ref of doc.cfr_references ?? []) {
    const key = cfrKey(ref.title, ref.part);
    const mapped = FEDERAL_REGISTER_CFR_MAP[key];
    if (!mapped) continue;
    if (!cfrParts.includes(key)) cfrParts.push(key);
    for (const p of mapped) if (enabled.includes(p)) pillarSet.add(p);
  }
  for (const m of matchPillars(doc.title ?? "", doc.abstract, enabled)) pillarSet.add(m.pillarId);
  for (const p of opts.trustQuery ?? []) if (enabled.includes(p)) pillarSet.add(p);

  const pillars = PILLAR_IDS.filter((p) => pillarSet.has(p));
  if (pillars.length === 0) return null;

  const publication = validDateString(doc.publication_date);
  let introducedAt: string | null = null;
  let passedAt: string | null = null;
  let effectiveAt: string | null = null;
  if (ts.type === "REGULATION" && ts.status === "PROPOSED") {
    introducedAt = publication;
  } else if (ts.type === "REGULATION") {
    passedAt = publication;
    effectiveAt = validDateString(doc.effective_on);
  } else if (ts.type === "EXECUTIVE_ORDER") {
    passedAt = validDateString(doc.signing_date) ?? publication;
    effectiveAt = validDateString(doc.effective_on) ?? validDateString(doc.signing_date) ?? publication;
  } else {
    // Guidance notices take effect on publication.
    passedAt = publication;
    effectiveAt = publication;
  }

  return {
    jurisdictionCode: "US",
    type: ts.type,
    status: ts.status,
    identifier: doc.citation?.trim() || `FR ${doc.document_number}`,
    title: doc.title ?? "",
    source: FEDERAL_REGISTER_SOURCE,
    sourceId: doc.document_number,
    introducedAt,
    passedAt,
    effectiveAt,
    sourceUrl: httpsSourceUrl(doc.html_url),
    rawSummary: doc.abstract ?? doc.action ?? null,
    commentsCloseAt: ts.status === "PROPOSED" ? parseFederalRegisterDate(doc.comments_close_on) : null,
    pillars,
    cfrParts,
  };
}

/** Validate and map a page's `results`; malformed documents are skipped. */
export function mapFederalRegisterResults(
  results: readonly unknown[],
  opts: FederalRegisterMapOptions = {}
): { rows: FederalRegisterInstrument[]; invalid: number } {
  const rows: FederalRegisterInstrument[] = [];
  let invalid = 0;
  for (const raw of results) {
    const parsed = FederalRegisterDocumentSchema.safeParse(raw);
    if (!parsed.success) {
      invalid += 1;
      continue;
    }
    const row = mapFederalRegisterDocument(parsed.data, opts);
    if (row) rows.push(row);
  }
  return { rows, invalid };
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export interface FederalRegisterQuery {
  /** Stable cursor key, e.g. `federalregister:cfr:34-106`. */
  key: string;
  params: [string, string][];
  /** Pillars implied by the query itself (CFR sweeps only). */
  trustQuery: PillarId[];
}

export function buildFederalRegisterQueries(
  enabled: readonly PillarId[],
  opts: { agencies?: readonly string[]; includePresidential?: boolean } = {}
): FederalRegisterQuery[] {
  const queries: FederalRegisterQuery[] = [];
  for (const key of cfrPartsForPillars(enabled)) {
    const parsed = parseCfrMapKey(key);
    if (!parsed) throw new Error(`Malformed CFR map key "${key}"`);
    const { title, part } = parsed;
    queries.push({
      key: `${FEDERAL_REGISTER_SOURCE}:cfr:${title}-${part}`,
      params: [
        ["conditions[cfr][title]", title],
        ["conditions[cfr][part]", part],
      ],
      trustQuery: FEDERAL_REGISTER_CFR_MAP[key].filter((p) => enabled.includes(p)),
    });
  }
  for (const slug of opts.agencies ?? FEDERAL_REGISTER_AGENCIES) {
    queries.push({
      key: `${FEDERAL_REGISTER_SOURCE}:agency:${slug}`,
      params: [
        ["conditions[agencies][]", slug],
        ["conditions[type][]", "RULE"],
        ["conditions[type][]", "PRORULE"],
        ["conditions[type][]", "NOTICE"],
      ],
      trustQuery: [],
    });
  }
  if (opts.includePresidential !== false) {
    queries.push({
      key: `${FEDERAL_REGISTER_SOURCE}:presidential:executive_order`,
      params: [
        ["conditions[type][]", "PRESDOCU"],
        ["conditions[presidential_document_type][]", "executive_order"],
      ],
      trustQuery: [],
    });
  }
  return queries;
}

export function buildFederalRegisterUrl(
  query: FederalRegisterQuery,
  page: number,
  perPage: number,
  since?: string
): string {
  const search = new URLSearchParams();
  for (const [k, v] of query.params) search.append(k, v);
  if (since) search.append("conditions[publication_date][gte]", since);
  for (const f of FEDERAL_REGISTER_FIELDS) search.append("fields[]", f);
  search.append("order", "newest");
  search.append("per_page", String(perPage));
  search.append("page", String(page));
  return `${FEDERAL_REGISTER_DOCUMENTS_URL}?${search.toString()}`;
}

// ---------------------------------------------------------------------------
// Fetching and scanning
// ---------------------------------------------------------------------------

export type FederalRegisterFetchJson = (url: string) => Promise<unknown>;

/** Fetch JSON through `safeFetch`, allowing only `www.federalregister.gov`. */
export function createSafeFederalRegisterFetch(
  overrides: Pick<SafeFetchOptions, "lookup" | "transport" | "timeoutMs"> = {}
): FederalRegisterFetchJson {
  return async (url) => {
    const res = await safeFetch(url, {
      allowedHosts: FEDERAL_REGISTER_ALLOWED_HOSTS,
      timeoutMs: overrides.timeoutMs ?? FETCH_TIMEOUT_MS,
      maxBytes: FEDERAL_REGISTER_MAX_BYTES,
      headers: { accept: "application/json" },
      lookup: overrides.lookup,
      transport: overrides.transport,
    });
    const text = await readSafeFetchText(res, FEDERAL_REGISTER_MAX_BYTES);
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Federal Register request failed with status ${res.status}`);
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error("Federal Register returned a non-JSON response");
    }
  };
}

export interface FederalRegisterScanOptions {
  enabledPillars?: readonly PillarId[];
  /** `YYYY-MM-DD` lower bound on `publication_date`. */
  since?: string;
  perPage?: number;
  /** Page budget per query. */
  maxPages?: number;
  /**
   * Stop once this many distinct rows are kept. `0` keeps nothing and stops
   * immediately with `cap_reached`, matching Phase 0's `scanForCandidates`;
   * omit it for unlimited.
   */
  cap?: number;
  agencies?: readonly string[];
  includePresidential?: boolean;
  now?: Date;
}

export interface FederalRegisterQueryResult {
  key: string;
  pages: number;
  totalPages: number | null;
  stopReason: ScanStopReason;
}

export interface FederalRegisterScanResult {
  rows: FederalRegisterInstrument[];
  scanned: number;
  invalid: number;
  pages: number;
  /** `exhausted` only if every query was read to the end. */
  stopReason: ScanStopReason;
  queries: FederalRegisterQueryResult[];
}

function mergeRow(existing: FederalRegisterInstrument, next: FederalRegisterInstrument): void {
  const pillars = new Set([...existing.pillars, ...next.pillars]);
  existing.pillars = PILLAR_IDS.filter((p) => pillars.has(p));
  for (const part of next.cfrParts) if (!existing.cfrParts.includes(part)) existing.cfrParts.push(part);
  // One sweep can return a sparse copy of the same document; backfill any
  // field the first copy was missing. Never overwrite a known value.
  if (existing.commentsCloseAt === null && next.commentsCloseAt !== null) {
    existing.commentsCloseAt = next.commentsCloseAt;
  }
  if (existing.sourceUrl === null && next.sourceUrl !== null) existing.sourceUrl = next.sourceUrl;
  if (existing.rawSummary === null && next.rawSummary !== null) existing.rawSummary = next.rawSummary;
  if (existing.title === "" && next.title !== "") existing.title = next.title;
  // `FR <document_number>` is the no-citation fallback, not a real citation.
  if (existing.identifier.startsWith("FR ") && !next.identifier.startsWith("FR ")) {
    existing.identifier = next.identifier;
  }
  for (const field of ["introducedAt", "passedAt", "effectiveAt"] as const) {
    if (existing[field] === null && next[field] !== null) existing[field] = next[field];
  }
}

/**
 * Run every query, paging by `page` / `total_pages` until each is exhausted,
 * hits its `maxPages` budget, or the overall `cap` fills. Rows are deduped by
 * `document_number` with pillar tags unioned across queries and sparse
 * fields backfilled from richer copies in later sweeps.
 */
export async function scanFederalRegister(
  fetchJson: FederalRegisterFetchJson,
  opts: FederalRegisterScanOptions = {}
): Promise<FederalRegisterScanResult> {
  const enabled = opts.enabledPillars?.length ? opts.enabledPillars : DEFAULT_ENABLED_PILLARS;
  const perPage = opts.perPage ?? FEDERAL_REGISTER_DEFAULT_PER_PAGE;
  const maxPages = opts.maxPages ?? FEDERAL_REGISTER_DEFAULT_MAX_PAGES;
  const cap = opts.cap;
  const now = opts.now ?? new Date();
  if (!Number.isInteger(perPage) || perPage < 1 || perPage > FEDERAL_REGISTER_MAX_PER_PAGE) {
    throw new Error(`perPage must be an integer between 1 and ${FEDERAL_REGISTER_MAX_PER_PAGE}`);
  }
  if (!Number.isInteger(maxPages) || maxPages < 0) throw new Error("maxPages must be a non-negative integer");
  if (cap !== undefined && (!Number.isInteger(cap) || cap < 0)) {
    throw new Error("cap must be a non-negative integer");
  }
  if (opts.since !== undefined && parseFederalRegisterDate(opts.since) === null) {
    throw new Error("since must be a valid YYYY-MM-DD date");
  }

  const byId = new Map<string, FederalRegisterInstrument>();
  const queryResults: FederalRegisterQueryResult[] = [];
  let scanned = 0;
  let invalid = 0;
  let pagesTotal = 0;
  const capFull = () => cap !== undefined && byId.size >= cap;

  for (const query of buildFederalRegisterQueries(enabled, opts)) {
    if (capFull()) {
      queryResults.push({ key: query.key, pages: 0, totalPages: null, stopReason: "cap_reached" });
      continue;
    }
    let pages = 0;
    let totalPages: number | null = null;
    let stopReason: ScanStopReason = "page_budget";
    if (maxPages === 0) {
      queryResults.push({ key: query.key, pages, totalPages, stopReason });
      continue;
    }
    for (let page = 1; page <= maxPages; page += 1) {
      const json = await fetchJson(buildFederalRegisterUrl(query, page, perPage, opts.since));
      const envelope = FederalRegisterPageSchema.safeParse(json);
      if (!envelope.success) {
        throw new Error(`Federal Register returned a malformed page for ${query.key} (page ${page})`);
      }
      pages += 1;
      pagesTotal += 1;
      totalPages = envelope.data.total_pages ?? totalPages;
      const results = envelope.data.results;
      scanned += results.length;
      const mapped = mapFederalRegisterResults(results, { enabledPillars: enabled, now, trustQuery: query.trustQuery });
      invalid += mapped.invalid;
      for (const row of mapped.rows) {
        const existing = byId.get(row.sourceId);
        if (existing) {
          mergeRow(existing, row);
        } else if (!capFull()) {
          byId.set(row.sourceId, row);
        }
      }
      const lastPage =
        results.length === 0 ||
        (totalPages !== null && page >= totalPages) ||
        (totalPages === null && (results.length < perPage || !envelope.data.next_page_url));
      if (capFull()) {
        stopReason = "cap_reached";
        break;
      }
      if (lastPage) {
        stopReason = "exhausted";
        break;
      }
    }
    queryResults.push({ key: query.key, pages, totalPages, stopReason });
  }

  const reasons = queryResults.map((q) => q.stopReason);
  const stopReason: ScanStopReason = reasons.includes("cap_reached")
    ? "cap_reached"
    : reasons.includes("page_budget")
      ? "page_budget"
      : "exhausted";

  return { rows: [...byId.values()], scanned, invalid, pages: pagesTotal, stopReason, queries: queryResults };
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

function parsePillarsOption(value: string | number | undefined): PillarId[] | undefined {
  if (value === undefined) return undefined;
  const ids = String(value)
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(isPillarId);
  return ids.length ? [...new Set(ids)] : undefined;
}

function intOption(value: string | number | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n)) throw new Error(`${name} must be an integer`);
  return n;
}

function defaultSince(now: Date): string {
  const d = todayUtc(now);
  d.setUTCDate(d.getUTCDate() - FEDERAL_REGISTER_DEFAULT_SINCE_DAYS);
  return d.toISOString().slice(0, 10);
}

/** Translate string/number {@link IngestOptions} into scan options. */
export function federalRegisterScanOptions(opts: IngestOptions = {}, now = new Date()): FederalRegisterScanOptions {
  const since = opts.since === undefined ? defaultSince(now) : String(opts.since);
  return {
    enabledPillars: parsePillarsOption(opts.pillars) ?? [...DEFAULT_ENABLED_PILLARS],
    since: since === "" || since === "all" ? undefined : since,
    perPage: intOption(opts.perPage ?? opts.per_page, "perPage"),
    maxPages: intOption(opts.maxPages, "maxPages"),
    cap: intOption(opts.limit ?? opts.cap, "limit"),
    includePresidential: opts.includePresidential === undefined ? undefined : String(opts.includePresidential) !== "0",
    now,
  };
}

export interface FederalRegisterAdapterDeps {
  fetchJson?: FederalRegisterFetchJson;
  now?: () => Date;
  onScan?: (result: FederalRegisterScanResult) => void;
}

/**
 * Options (all optional): `pillars` (comma-separated, default `title_ix`),
 * `since` (`YYYY-MM-DD`, `""`/`"all"` for no lower bound; default 30 days
 * ago), `perPage`, `maxPages` (per query), `limit` (kept-row cap; `0` keeps
 * nothing, like every Phase 0 source), `includePresidential` (`0` to skip
 * executive orders).
 */
export function createFederalRegisterAdapter(deps: FederalRegisterAdapterDeps = {}): IngestAdapter {
  const fetchJson = deps.fetchJson ?? createSafeFederalRegisterFetch();
  return {
    name: FEDERAL_REGISTER_SOURCE,
    async fetch(opts) {
      const now = deps.now?.() ?? new Date();
      const result = await scanFederalRegister(fetchJson, federalRegisterScanOptions(opts, now));
      if (result.stopReason !== "exhausted") {
        console.warn(`[ingest:${FEDERAL_REGISTER_SOURCE}] scan stopped early (${result.stopReason}); window is incomplete`, {
          pages: result.pages,
          kept: result.rows.length,
          scanned: result.scanned,
        });
      }
      deps.onScan?.(result);
      return result.rows;
    },
  };
}

export const federalRegisterAdapter: IngestAdapter = createFederalRegisterAdapter();
