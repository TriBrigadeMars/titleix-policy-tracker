/**
 * Congress.gov v3 bill-text fetcher.
 *
 * `sourceId` is `<TYPE>-<NUMBER>-<CONGRESS>` (e.g. `HR-1234-119`), mapped to
 * `/v3/bill/{congress}/{type}/{number}/text`. The newest text version is
 * archived, preferring Formatted XML (USLM) > Formatted Text (.htm) > PDF.
 *
 * The api.data.gov key is sent as `X-Api-Key` (never in the URL), and the
 * `X-RateLimit-Remaining` header is honoured: when it reaches the reserve the
 * fetcher refuses to spend more calls.
 */
import {
  FetcherError,
  asString,
  defaultFetcherDeps,
  downloadFile,
  getJson,
  headerValue,
  parseDate,
  requireEnv,
  type FetchOptions,
  type UpstreamFetchResult,
} from "./types";

export const CONGRESS_API_BASE = "https://api.congress.gov/v3";
/** Calls to keep in reserve before refusing further downloads. */
export const CONGRESS_RATE_LIMIT_RESERVE = 5;

const BILL_TYPES = new Set(["hr", "s", "hjres", "sjres", "hconres", "sconres", "hres", "sres"]);

export interface CongressBillRef {
  congress: number;
  type: string;
  number: number;
}

/** Parse `HR-1234-119` (case-insensitive; `.` / spaces in the type ignored). */
export function parseCongressSourceId(sourceId: string): CongressBillRef {
  const m = /^([A-Za-z. ]+)-(\d+)-(\d+)$/.exec(sourceId.trim());
  if (!m) {
    throw new FetcherError(
      "INVALID_SOURCE_ID",
      "Congress.gov id must look like HR-1234-119 (type-number-congress)",
      400
    );
  }
  const type = m[1].replace(/[.\s]/g, "").toLowerCase();
  if (!BILL_TYPES.has(type)) {
    throw new FetcherError("INVALID_SOURCE_ID", `Unknown Congress.gov bill type "${m[1]}"`, 400);
  }
  const number = Number.parseInt(m[2], 10);
  const congress = Number.parseInt(m[3], 10);
  if (number < 1 || congress < 1 || congress > 999) {
    throw new FetcherError("INVALID_SOURCE_ID", "Congress.gov bill number/congress out of range", 400);
  }
  return { congress, type, number };
}

interface CongressFormat {
  type?: string;
  url?: string;
}
interface CongressTextVersion {
  date?: string | null;
  type?: string;
  formats?: CongressFormat[];
}

const FORMAT_PRIORITY = ["formatted xml", "formatted text", "pdf"];

export function pickPreferredFormat(formats: CongressFormat[] | undefined): CongressFormat | null {
  if (!formats) return null;
  for (const wanted of FORMAT_PRIORITY) {
    const hit = formats.find((f) => (f.type ?? "").trim().toLowerCase() === wanted && f.url);
    if (hit) return hit;
  }
  return null;
}

/** Newest dated version first; undated versions sort last. */
export function pickLatestVersion(
  versions: CongressTextVersion[] | undefined
): CongressTextVersion | null {
  const usable = (versions ?? []).filter((v) => pickPreferredFormat(v.formats));
  if (usable.length === 0) return null;
  return [...usable].sort((a, b) => {
    const da = a.date ?? "";
    const db = b.date ?? "";
    if (da === db) return 0;
    if (!da) return 1;
    if (!db) return -1;
    return da < db ? 1 : -1;
  })[0];
}

function checkRateLimit(remainingHeader: string | null): number | null {
  if (remainingHeader === null) return null;
  const remaining = Number.parseInt(remainingHeader, 10);
  if (!Number.isFinite(remaining)) return null;
  if (remaining <= CONGRESS_RATE_LIMIT_RESERVE) {
    throw new FetcherError(
      "RATE_LIMITED",
      `Congress.gov rate limit nearly exhausted (${remaining} calls remaining); try again later`,
      429
    );
  }
  return remaining;
}

export async function fetchCongressBillText(
  sourceId: string,
  options: FetchOptions = {}
): Promise<UpstreamFetchResult> {
  const deps = defaultFetcherDeps(options.deps);
  const ref = parseCongressSourceId(sourceId);
  const key = requireEnv(deps, "CONGRESS_GOV_API_KEY", "Congress.gov");
  const headers = { "X-Api-Key": key };

  const url = `${CONGRESS_API_BASE}/bill/${ref.congress}/${ref.type}/${ref.number}/text?format=json`;
  const res = await getJson<{ textVersions?: CongressTextVersion[] }>(deps, url, {
    headers,
    secret: key,
    source: "Congress.gov",
  });
  const remaining = checkRateLimit(headerValue(res.headers, "x-ratelimit-remaining"));

  const version = pickLatestVersion(res.body.textVersions);
  const label = `${ref.type.toUpperCase()} ${ref.number} (${ref.congress}th Congress)`;
  const metadata: Record<string, unknown> = {
    congress: ref.congress,
    billType: ref.type,
    billNumber: ref.number,
    rateLimitRemaining: remaining,
    versionType: version?.type ?? null,
  };
  const base = {
    source: "congress" as const,
    sourceId: sourceId.trim(),
    title: version?.type ? `${label} — ${version.type}` : label,
    kind: "BILL_TEXT" as const,
    citation: `${formatCongressCitationType(ref.type)} ${ref.number}, ${ref.congress}th Cong.`,
    publishedAt: parseDate(version?.date ?? null),
    metadata,
  };

  if (!version) {
    return { ...base, skipped: true, skipReason: "no_text", upstreamHash: null, files: [] };
  }
  const format = pickPreferredFormat(version.formats)!;
  const upstreamHash = `${version.type ?? ""}|${version.date ?? ""}|${format.url}`;
  if (options.existingUpstreamHash && options.existingUpstreamHash === upstreamHash) {
    return { ...base, skipped: true, skipReason: "unchanged", upstreamHash, files: [] };
  }
  metadata.format = format.type ?? null;

  const file = await downloadFile(deps, asString(format.url)!, {
    upstreamHash,
    label: `${version.type ?? "Text"} (${format.type})`,
    kind: "BILL_TEXT",
    source: "Congress.gov",
  });
  return { ...base, skipped: false, upstreamHash, files: [file] };
}

function formatCongressCitationType(type: string): string {
  switch (type) {
    case "hr":
      return "H.R.";
    case "s":
      return "S.";
    case "hjres":
      return "H.J. Res.";
    case "sjres":
      return "S.J. Res.";
    case "hconres":
      return "H. Con. Res.";
    case "sconres":
      return "S. Con. Res.";
    case "hres":
      return "H. Res.";
    case "sres":
      return "S. Res.";
    default:
      return type.toUpperCase();
  }
}
