/**
 * CourtListener / RECAP fetcher.
 *
 * Reads `/api/rest/v4/recap-documents/{id}/` (and the parent docket from
 * `/api/rest/v4/dockets/{id}/` for the caption) with `Authorization: Token`.
 * Only documents ALREADY in the free RECAP archive are downloaded, and only
 * from `storage.courtlistener.com`. The paid PACER purchase endpoint
 * (`recap-fetch`) is never called: any URL containing it is refused outright.
 */
import {
  FetcherError,
  asString,
  defaultFetcherDeps,
  downloadFile,
  getJson,
  parseDate,
  requireEnv,
  type FetchOptions,
  type FetcherDeps,
  type UpstreamFetchResult,
} from "./types";

export const COURTLISTENER_API_BASE = "https://www.courtlistener.com/api/rest/v4";
export const COURTLISTENER_STORAGE_HOST = "storage.courtlistener.com";

/** Hard guard: the paid PACER purchase API must never be reachable from here. */
export function assertNotPaidEndpoint(url: string): void {
  if (/recap-fetch/i.test(url)) {
    throw new FetcherError(
      "PAID_ENDPOINT_BLOCKED",
      "CourtListener recap-fetch (paid PACER purchase) is never invoked",
      400
    );
  }
}

/** Resolve RECAP `filepath_local` to a free storage URL, or null. */
export function recapStorageUrl(filepathLocal: unknown): string | null {
  const raw = asString(filepathLocal);
  if (!raw) return null;
  let url: URL;
  try {
    url = /^https?:\/\//i.test(raw)
      ? new URL(raw)
      : new URL(`https://${COURTLISTENER_STORAGE_HOST}/${raw.replace(/^\/+/, "")}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname.toLowerCase() !== COURTLISTENER_STORAGE_HOST) {
    return null;
  }
  return url.href;
}

interface RecapDocument {
  id?: number;
  docket_entry?: string | number;
  description?: string;
  document_number?: string | number;
  attachment_number?: number | null;
  is_available?: boolean;
  filepath_local?: string | null;
  sha1?: string;
  page_count?: number | null;
  date_upload?: string | null;
  docket_id?: number;
  docket?: string;
}

interface Docket {
  id?: number;
  case_name?: string;
  docket_number?: string;
  court_id?: string;
  court?: string;
  date_filed?: string;
}

async function clGet<T>(deps: FetcherDeps, url: string, token: string): Promise<T> {
  assertNotPaidEndpoint(url);
  const res = await getJson<T>(deps, url, {
    headers: { Authorization: `Token ${token}` },
    secret: token,
    source: "CourtListener",
  });
  return res.body;
}

export async function getCourtListenerDocket(
  docketId: string | number,
  options: FetchOptions = {}
): Promise<Docket> {
  const deps = defaultFetcherDeps(options.deps);
  const token = requireEnv(deps, "COURTLISTENER_API_TOKEN", "CourtListener");
  const id = String(docketId).trim();
  if (!/^\d+$/.test(id)) {
    throw new FetcherError("INVALID_SOURCE_ID", "CourtListener docket id must be numeric", 400);
  }
  return clGet<Docket>(deps, `${COURTLISTENER_API_BASE}/dockets/${id}/`, token);
}

function docketIdFrom(doc: RecapDocument): string | null {
  if (typeof doc.docket_id === "number") return String(doc.docket_id);
  const m = /\/dockets\/(\d+)\/?$/.exec(doc.docket ?? "");
  return m ? m[1] : null;
}

/** `sourceId` is a RECAP document id. */
export async function fetchCourtListenerRecapDocument(
  sourceId: string,
  options: FetchOptions = {}
): Promise<UpstreamFetchResult> {
  const deps = defaultFetcherDeps(options.deps);
  const token = requireEnv(deps, "COURTLISTENER_API_TOKEN", "CourtListener");
  const id = sourceId.trim();
  if (!/^\d+$/.test(id)) {
    throw new FetcherError("INVALID_SOURCE_ID", "RECAP document id must be numeric", 400);
  }

  const doc = await clGet<RecapDocument>(
    deps,
    `${COURTLISTENER_API_BASE}/recap-documents/${id}/`,
    token
  );

  let docket: Docket | null = null;
  const docketId = docketIdFrom(doc);
  if (docketId) {
    try {
      docket = await clGet<Docket>(deps, `${COURTLISTENER_API_BASE}/dockets/${docketId}/`, token);
    } catch {
      docket = null; // caption is optional
    }
  }

  const upstreamHash = asString(doc.sha1);
  const caption = asString(docket?.case_name);
  const entry = doc.document_number !== undefined ? `ECF No. ${doc.document_number}` : null;
  const base = {
    source: "courtlistener" as const,
    sourceId: id,
    title:
      [caption, entry, asString(doc.description)].filter(Boolean).join(" — ") ||
      `RECAP document ${id}`,
    kind: "COURT_FILING" as const,
    citation:
      [caption, asString(docket?.docket_number) ? `No. ${docket!.docket_number}` : null, entry]
        .filter(Boolean)
        .join(", ") || null,
    publishedAt: parseDate(doc.date_upload ?? undefined) ?? parseDate(docket?.date_filed),
    upstreamHash,
    metadata: {
      recapDocumentId: doc.id ?? Number(id),
      docketId: docketId ? Number(docketId) : null,
      court: docket?.court_id ?? null,
      docketNumber: docket?.docket_number ?? null,
      pageCount: doc.page_count ?? null,
      isAvailable: doc.is_available === true,
    } as Record<string, unknown>,
  };

  const storageUrl = doc.is_available === true ? recapStorageUrl(doc.filepath_local) : null;
  if (!storageUrl) {
    // Not in the free archive. Buying it from PACER (recap-fetch) is out of scope.
    return { ...base, skipped: true, skipReason: "not_available", files: [] };
  }
  if (options.existingUpstreamHash && upstreamHash && options.existingUpstreamHash === upstreamHash) {
    return { ...base, skipped: true, skipReason: "unchanged", files: [] };
  }

  assertNotPaidEndpoint(storageUrl);
  // Storage is public; never forward the API token to it.
  const file = await downloadFile(deps, storageUrl, {
    upstreamHash,
    label: entry ?? "RECAP document",
    kind: "COURT_FILING",
    source: "CourtListener",
  });
  return { ...base, skipped: false, files: [file] };
}
