/**
 * CourtListener REST API v4 `LITIGATION` ingest adapter.
 *
 * Queries `https://www.courtlistener.com/api/rest/v4/search/` with
 * `type=r` (RECAP dockets) once per enabled civil-rights pillar (Title VI,
 * Title VII, Title IX), follows the v4 cursor (`next`) within a page budget,
 * and maps each docket to a `RawInstrument` with `type: "LITIGATION"`.
 *
 * Identity: docket numbers are only unique within a court (`1:25-cv-00123`
 * exists in many districts), so `identifier` / `sourceId` are court-prefixed:
 * `<court slug>-<normalised docket number>`, e.g. `dcd-1:25-cv-00123`.
 *
 * Safety:
 *  - Every request goes through `safeFetch` with an allowlist of exactly
 *    `www.courtlistener.com`; `next` cursors are re-validated against the same
 *    host and search path before they are followed. `safeFetch` strips the
 *    `Authorization` header on any cross-origin redirect.
 *  - The token (`COURTLISTENER_API_TOKEN`) is sent only as
 *    `Authorization: Token …` and is redacted from every error message.
 *  - The paid PACER purchase endpoint (`recap-fetch`) is never reachable.
 *  - Only federal courts map to the `US` jurisdiction by default; state-court
 *    dockets are dropped unless a `jurisdictionFor` resolver is supplied.
 *
 * Docket metadata carries no merits disposition, so every row is ingested
 * with status `PROPOSED` (open / undecided). Outcomes such as `ENJOINED`
 * belong to human review, not to this adapter.
 */
import { z } from "zod";

import { FETCH_TIMEOUT_MS, type IngestAdapter, type IngestOptions, type RawInstrument } from "@/lib/ingest";
import type { PillarId } from "@/lib/ingest/pillar-rules";
import type { ScanStopReason } from "@/lib/ingest/schedule";
import { readSafeFetchText, safeFetch, type SafeFetchOptions } from "@/lib/net/safe-fetch";

export const COURTLISTENER_SOURCE = "courtlistener";
export const COURTLISTENER_HOST = "www.courtlistener.com";
export const COURTLISTENER_SEARCH_PATH = "/api/rest/v4/search/";
export const COURTLISTENER_SEARCH_URL = `https://${COURTLISTENER_HOST}${COURTLISTENER_SEARCH_PATH}`;
export const COURTLISTENER_ALLOWED_HOSTS: readonly string[] = Object.freeze([COURTLISTENER_HOST]);
export const COURTLISTENER_TOKEN_ENV = "COURTLISTENER_API_TOKEN";
export const COURTLISTENER_MAX_BYTES = 10 * 1024 * 1024;
export const COURTLISTENER_DEFAULT_MAX_PAGES = 5;
export const COURTLISTENER_DEFAULT_SINCE_DAYS = 90;

/** Pillars this adapter can search for. */
export const COURTLISTENER_PILLARS = ["title_vi", "title_vii", "title_ix"] as const satisfies readonly PillarId[];
export type CourtListenerPillar = (typeof COURTLISTENER_PILLARS)[number];

/**
 * Search-query text per pillar (CourtListener / Elasticsearch syntax). Phrases
 * are quoted so "Title VI" never matches "Title VII".
 */
export const COURTLISTENER_PILLAR_QUERIES: Readonly<Record<CourtListenerPillar, string>> = Object.freeze({
  title_vi: '("Title VI" AND "Civil Rights Act") OR "42 U.S.C. § 2000d" OR "42 U.S.C. 2000d"',
  title_vii: '("Title VII" AND "Civil Rights Act") OR "42 U.S.C. § 2000e" OR "42 U.S.C. 2000e"',
  title_ix: '("Title IX" AND "Education Amendments") OR "20 U.S.C. § 1681" OR "20 U.S.C. 1681"',
});

// ---------------------------------------------------------------------------
// Curated, non-scraped reference trackers (metadata only)
// ---------------------------------------------------------------------------

export interface LitigationReferenceLink {
  readonly id: string;
  readonly name: string;
  readonly organization: string;
  readonly url: string;
  readonly pillars: readonly PillarId[];
  readonly description: string;
  /** Always `false`: these are links for reviewers, never crawled. */
  readonly scraped: false;
}

/**
 * Third-party litigation trackers surfaced as links for reviewers. Nothing in
 * this codebase fetches or scrapes these URLs.
 */
export const LITIGATION_REFERENCE_LINKS: readonly LitigationReferenceLink[] = Object.freeze([
  Object.freeze({
    id: "nyu-meltzer-dei-litigation-tracker",
    name: "DEI Litigation Tracker",
    organization: "NYU School of Law, Meltzer Center for Diversity, Inclusion, and Belonging",
    url: "https://www.law.nyu.edu/centers/belonging",
    pillars: Object.freeze(["title_vi", "title_vii"] as const),
    description: "Tracks federal lawsuits likely to affect DEI practices, including Title VI and Title VII challenges.",
    scraped: false as const,
  }),
  Object.freeze({
    id: "georgetown-litigation-tracker",
    name: "Litigation Tracker",
    organization: "Georgetown University Law Center",
    url: "https://litigationtracker.law.georgetown.edu/",
    pillars: Object.freeze(["title_vi", "title_ix", "ada_504"] as const),
    description: "Case pages and filings for litigation over federal civil-rights rules, including Title IX and Section 1557 rules.",
    scraped: false as const,
  }),
  Object.freeze({
    id: "daga-federal-litigation-tracker",
    name: "Litigation Tracker",
    organization: "Democratic Attorneys General Association (DAGA)",
    url: "https://agfederallitigationtracker.powerappsportals.com/",
    pillars: Object.freeze(["title_vi", "title_vii", "title_ix"] as const),
    description: "Multistate attorney-general lawsuits against federal actions, including civil-rights and education funding cases.",
    scraped: false as const,
  }),
]);

// ---------------------------------------------------------------------------
// Response schema & mapping
// ---------------------------------------------------------------------------

const nullableString = z.string().nullable().optional();

export const CourtListenerDocketResultSchema = z.object({
  docket_id: z.number().int().nonnegative().nullable().optional(),
  docketNumber: nullableString,
  court_id: nullableString,
  court: nullableString,
  caseName: nullableString,
  dateFiled: nullableString,
  dateTerminated: nullableString,
  docket_absolute_url: nullableString,
  cause: nullableString,
  suitNature: nullableString,
});
export type CourtListenerDocketResult = z.infer<typeof CourtListenerDocketResultSchema>;

export const CourtListenerPageSchema = z.object({
  count: z.unknown().optional(),
  next: z.string().nullable().optional(),
  results: z.array(z.unknown()),
});

/** A CourtListener row: a {@link RawInstrument} plus court metadata. */
export interface CourtListenerInstrument extends RawInstrument {
  type: "LITIGATION";
  source: typeof COURTLISTENER_SOURCE;
  sourceId: string;
  pillars: PillarId[];
  courtId: string;
  docketNumber: string;
  courtListenerDocketId: number | null;
  terminatedAt: string | null;
}

const COURT_SLUG_RE = /^[a-z0-9]{2,16}$/;
const DOCKET_RE = /^[a-z0-9][a-z0-9:.\-/]{0,63}$/;
/**
 * Federal court ids on CourtListener: `scotus`, circuit courts (`ca1`…`ca11`,
 * `cadc`, `cafc`) and district courts (`dcd`, `mad`, `nysd`, `cacd`…).
 * Bankruptcy (`…b`) and state courts do not match.
 */
const FEDERAL_COURT_RE = /^(scotus|ca(?:[1-9]|1[01]|dc|fc)|[a-z]{2}[a-z]?d)$/;

export function normalizeCourtSlug(raw: string | null | undefined): string | null {
  const slug = raw?.trim().toLowerCase() ?? "";
  return COURT_SLUG_RE.test(slug) ? slug : null;
}

/** Lowercase, drop all whitespace; reject anything outside the docket alphabet. */
export function normalizeDocketNumber(raw: string | null | undefined): string | null {
  const docket = (raw ?? "").toLowerCase().replace(/\s+/g, "");
  return DOCKET_RE.test(docket) ? docket : null;
}

/** `dcd` + `1:25-CV-00123` → `dcd-1:25-cv-00123`, or null if either is invalid. */
export function courtPrefixedIdentifier(court: string | null | undefined, docket: string | null | undefined): string | null {
  const c = normalizeCourtSlug(court);
  const d = normalizeDocketNumber(docket);
  return c && d ? `${c}-${d}` : null;
}

export function isFederalCourt(courtSlug: string): boolean {
  return FEDERAL_COURT_RE.test(courtSlug);
}

/** Default jurisdiction resolver: federal courts → `US`, everything else dropped. */
export function defaultCourtJurisdiction(courtSlug: string): string | null {
  return isFederalCourt(courtSlug) ? "US" : null;
}

function isoDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/** Build an https CourtListener URL from `docket_absolute_url`, or null. */
export function courtListenerDocketUrl(path: string | null | undefined): string | null {
  const p = path?.trim();
  if (!p || !p.startsWith("/") || p.startsWith("//")) return null;
  try {
    const url = new URL(p, `https://${COURTLISTENER_HOST}`);
    return url.hostname === COURTLISTENER_HOST && url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

export interface CourtListenerMapOptions {
  pillars: readonly PillarId[];
  jurisdictionFor?: (courtSlug: string) => string | null;
}

export interface CourtListenerMapResult {
  rows: CourtListenerInstrument[];
  invalid: number;
  nonFederal: number;
}

export function mapCourtListenerResults(results: readonly unknown[], opts: CourtListenerMapOptions): CourtListenerMapResult {
  const resolve = opts.jurisdictionFor ?? defaultCourtJurisdiction;
  const rows: CourtListenerInstrument[] = [];
  let invalid = 0;
  let nonFederal = 0;
  for (const raw of results) {
    const parsed = CourtListenerDocketResultSchema.safeParse(raw);
    if (!parsed.success) {
      invalid++;
      continue;
    }
    const r = parsed.data;
    const court = normalizeCourtSlug(r.court_id);
    const docket = normalizeDocketNumber(r.docketNumber);
    if (!court || !docket) {
      invalid++;
      continue;
    }
    const jurisdictionCode = resolve(court);
    if (!jurisdictionCode) {
      nonFederal++;
      continue;
    }
    const identifier = `${court}-${docket}`;
    const terminatedAt = isoDate(r.dateTerminated);
    const summaryParts = [
      r.court ? `Court: ${r.court}` : `Court: ${court}`,
      r.cause ? `Cause: ${r.cause}` : null,
      r.suitNature ? `Nature of suit: ${r.suitNature}` : null,
      terminatedAt ? `Terminated: ${terminatedAt}` : "Open docket",
    ].filter((s): s is string => s !== null);
    rows.push({
      jurisdictionCode,
      type: "LITIGATION",
      identifier,
      source: COURTLISTENER_SOURCE,
      sourceId: identifier,
      title: (r.caseName ?? "").trim(),
      status: "PROPOSED",
      introducedAt: isoDate(r.dateFiled),
      passedAt: null,
      effectiveAt: null,
      sourceUrl: courtListenerDocketUrl(r.docket_absolute_url),
      rawSummary: summaryParts.join(" · "),
      pillars: [...opts.pillars],
      courtId: court,
      docketNumber: docket,
      courtListenerDocketId: r.docket_id ?? null,
      terminatedAt,
    });
  }
  return { rows, invalid, nonFederal };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

export type CourtListenerFetchJson = (url: string) => Promise<unknown>;

/** Remove a secret (and its URL-encoded forms) from text. */
export function redactSecret(text: string, secret: string | undefined): string {
  if (!secret) return text;
  const variants = new Set([secret, encodeURIComponent(secret), encodeURIComponent(secret).replace(/%20/g, "+")]);
  let out = text;
  for (const v of variants) if (v) out = out.split(v).join("[REDACTED]");
  return out;
}

/**
 * Throws unless `url` is an https CourtListener v4 search URL (never recap-fetch).
 * Relative cursors are resolved against {@link COURTLISTENER_SEARCH_URL}.
 */
export function assertCourtListenerSearchUrl(url: string): URL {
  if (/recap-fetch/i.test(url)) throw new Error("CourtListener recap-fetch (paid PACER purchase) is never invoked");
  let parsed: URL;
  try {
    parsed = new URL(url, COURTLISTENER_SEARCH_URL);
  } catch {
    throw new Error("CourtListener URL is invalid");
  }
  if (/recap-fetch/i.test(parsed.href) || /recap-fetch/i.test(parsed.pathname)) {
    throw new Error("CourtListener recap-fetch (paid PACER purchase) is never invoked");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== COURTLISTENER_HOST ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== COURTLISTENER_SEARCH_PATH
  ) {
    throw new Error("CourtListener cursor points outside the v4 search endpoint");
  }
  const searchType = parsed.searchParams.get("type");
  if (searchType !== null && searchType !== "r") {
    throw new Error("CourtListener cursor points outside the v4 search endpoint");
  }
  return parsed;
}

function courtListenerCaughtError(err: unknown, token: string): Error {
  const message = err instanceof Error ? err.message : String(err);
  // Never copy `url` or `cause` (SafeFetchError.url can hold a cursor that embedded the token).
  const safe = new Error(redactSecret(message, token));
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string") (safe as Error & { code?: string }).code = redactSecret(code, token);
  return safe;
}

/**
 * Fetch JSON from CourtListener through `safeFetch` with the token in the
 * `Authorization` header. Errors never include the token.
 */
export function createSafeCourtListenerFetch(
  token: string,
  overrides: Pick<SafeFetchOptions, "lookup" | "transport" | "timeoutMs"> = {}
): CourtListenerFetchJson {
  if (!token || /[\r\n]/.test(token)) throw new Error(`${COURTLISTENER_TOKEN_ENV} is missing or malformed`);
  return async (url) => {
    assertCourtListenerSearchUrl(url);
    try {
      const res = await safeFetch(url, {
        allowedHosts: COURTLISTENER_ALLOWED_HOSTS,
        timeoutMs: overrides.timeoutMs ?? FETCH_TIMEOUT_MS,
        maxBytes: COURTLISTENER_MAX_BYTES,
        maxRedirects: 0,
        headers: { accept: "application/json", authorization: `Token ${token}` },
        lookup: overrides.lookup,
        transport: overrides.transport,
      });
      assertCourtListenerSearchUrl(res.finalUrl);
      const text = await readSafeFetchText(res, COURTLISTENER_MAX_BYTES);
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`CourtListener request failed with status ${res.status}`);
      }
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new Error("CourtListener returned a non-JSON response");
      }
    } catch (err) {
      throw courtListenerCaughtError(err, token);
    }
  };
}

// ---------------------------------------------------------------------------
// Scan
// ---------------------------------------------------------------------------

export interface CourtListenerScanOptions {
  pillars?: readonly CourtListenerPillar[];
  /** `YYYY-MM-DD` lower bound on `dateFiled`; omit for no bound. */
  since?: string;
  /** Page budget per pillar query. */
  maxPages?: number;
  /** Stop once this many distinct dockets are kept. */
  cap?: number;
  jurisdictionFor?: (courtSlug: string) => string | null;
}

export interface CourtListenerQueryResult {
  pillar: CourtListenerPillar;
  pages: number;
  stopReason: ScanStopReason;
}

export interface CourtListenerScanResult {
  rows: CourtListenerInstrument[];
  scanned: number;
  invalid: number;
  nonFederal: number;
  pages: number;
  stopReason: ScanStopReason;
  queries: CourtListenerQueryResult[];
}

export function buildCourtListenerSearchUrl(pillar: CourtListenerPillar, since?: string): string {
  const url = new URL(COURTLISTENER_SEARCH_URL);
  let q = `(${COURTLISTENER_PILLAR_QUERIES[pillar]})`;
  if (since) q += ` AND dateFiled:[${since} TO *]`;
  url.searchParams.set("type", "r");
  url.searchParams.set("q", q);
  return url.href;
}

function validSince(value: string): boolean {
  return isoDate(value) === value && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

export async function scanCourtListener(
  fetchJson: CourtListenerFetchJson,
  opts: CourtListenerScanOptions = {}
): Promise<CourtListenerScanResult> {
  const pillars = opts.pillars?.length ? opts.pillars : COURTLISTENER_PILLARS;
  const maxPages = opts.maxPages ?? COURTLISTENER_DEFAULT_MAX_PAGES;
  const cap = opts.cap;
  if (!Number.isInteger(maxPages) || maxPages < 0) throw new Error("maxPages must be a non-negative integer");
  if (cap !== undefined && (!Number.isInteger(cap) || cap < 0)) throw new Error("cap must be a non-negative integer");
  if (opts.since !== undefined && !validSince(opts.since)) throw new Error("since must be a valid YYYY-MM-DD date");

  const byId = new Map<string, CourtListenerInstrument>();
  const queries: CourtListenerQueryResult[] = [];
  let scanned = 0;
  let invalid = 0;
  let nonFederal = 0;
  let pagesTotal = 0;
  const capFull = () => cap !== undefined && byId.size >= cap;

  for (const pillar of pillars) {
    if (capFull()) {
      queries.push({ pillar, pages: 0, stopReason: "cap_reached" });
      continue;
    }
    let url: string | null = buildCourtListenerSearchUrl(pillar, opts.since);
    let pages = 0;
    let stopReason: ScanStopReason = "page_budget";
    const visited = new Set<string>();
    while (url && pages < maxPages) {
      if (visited.has(url)) throw new Error(`CourtListener cursor loop for ${pillar}`);
      visited.add(url);
      const json = await fetchJson(url);
      const page = CourtListenerPageSchema.safeParse(json);
      if (!page.success) throw new Error(`CourtListener returned a malformed page for ${pillar} (page ${pages + 1})`);
      pages++;
      pagesTotal++;
      scanned += page.data.results.length;
      const mapped = mapCourtListenerResults(page.data.results, { pillars: [pillar], jurisdictionFor: opts.jurisdictionFor });
      invalid += mapped.invalid;
      nonFederal += mapped.nonFederal;
      for (const row of mapped.rows) {
        const existing = byId.get(row.sourceId);
        if (existing) {
          for (const p of row.pillars) if (!existing.pillars.includes(p)) existing.pillars.push(p);
          if (existing.title === "" && row.title !== "") existing.title = row.title;
          if (existing.sourceUrl === null) existing.sourceUrl = row.sourceUrl;
          if (existing.introducedAt === null) existing.introducedAt = row.introducedAt;
        } else if (!capFull()) {
          byId.set(row.sourceId, row);
        }
      }
      if (capFull()) {
        stopReason = "cap_reached";
        break;
      }
      const next = page.data.next ?? null;
      if (!next || page.data.results.length === 0) {
        stopReason = "exhausted";
        url = null;
        break;
      }
      url = assertCourtListenerSearchUrl(next).href;
    }
    queries.push({ pillar, pages, stopReason });
  }

  const reasons = queries.map((q) => q.stopReason);
  const stopReason: ScanStopReason = reasons.includes("cap_reached")
    ? "cap_reached"
    : reasons.includes("page_budget")
      ? "page_budget"
      : "exhausted";
  return { rows: [...byId.values()], scanned, invalid, nonFederal, pages: pagesTotal, stopReason, queries };
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

function intOption(value: string | number | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  // A blank option (config file / CLI) means “not set”, not a zero budget/cap.
  if (typeof value === "string" && value.trim() === "") return undefined;
  const n = Number(value);
  if (!Number.isInteger(n)) throw new Error(`${name} must be an integer`);
  return n;
}

function parsePillars(value: string | number | undefined): CourtListenerPillar[] | undefined {
  if (value === undefined) return undefined;
  const ids = String(value)
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s): s is CourtListenerPillar => (COURTLISTENER_PILLARS as readonly string[]).includes(s));
  return ids.length ? [...new Set(ids)] : undefined;
}

function defaultSince(now: Date): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  d.setUTCDate(d.getUTCDate() - COURTLISTENER_DEFAULT_SINCE_DAYS);
  return d.toISOString().slice(0, 10);
}

/** Translate string/number {@link IngestOptions} into scan options. */
export function courtListenerScanOptions(opts: IngestOptions = {}, now = new Date()): CourtListenerScanOptions {
  const since = opts.since === undefined ? defaultSince(now) : String(opts.since);
  return {
    pillars: parsePillars(opts.pillars),
    since: since === "" || since === "all" ? undefined : since,
    maxPages: intOption(opts.maxPages, "maxPages"),
    cap: intOption(opts.limit ?? opts.cap, "limit"),
  };
}

export interface CourtListenerAdapterDeps {
  fetchJson?: CourtListenerFetchJson;
  /** Defaults to `process.env.COURTLISTENER_API_TOKEN`. */
  token?: () => string | undefined;
  now?: () => Date;
  jurisdictionFor?: (courtSlug: string) => string | null;
  onScan?: (result: CourtListenerScanResult) => void;
}

/**
 * Options (all optional): `pillars` (comma-separated subset of
 * `title_vi,title_vii,title_ix`; default all three), `since` (`YYYY-MM-DD`,
 * `""`/`"all"` for no bound; default 90 days ago), `maxPages` (per pillar),
 * `limit` (kept-docket cap).
 */
export function createCourtListenerAdapter(deps: CourtListenerAdapterDeps = {}): IngestAdapter {
  return {
    name: COURTLISTENER_SOURCE,
    async fetch(opts) {
      let fetchJson = deps.fetchJson;
      if (!fetchJson) {
        const token = (deps.token ?? (() => process.env[COURTLISTENER_TOKEN_ENV]))()?.trim();
        if (!token) {
          // Fail closed: anonymous requests are throttled and would yield
          // misleading empty ingests.
          throw new Error(`${COURTLISTENER_TOKEN_ENV} is not set; see .env.example for instructions`);
        }
        fetchJson = createSafeCourtListenerFetch(token);
      }
      const now = deps.now?.() ?? new Date();
      const result = await scanCourtListener(fetchJson, {
        ...courtListenerScanOptions(opts, now),
        jurisdictionFor: deps.jurisdictionFor,
      });
      if (result.stopReason !== "exhausted") {
        console.warn(`[ingest:${COURTLISTENER_SOURCE}] scan stopped early (${result.stopReason}); window is incomplete`, {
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

export const courtListenerAdapter: IngestAdapter = createCourtListenerAdapter();
