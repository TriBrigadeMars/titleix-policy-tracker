/**
 * LegiScan bill-text fetcher.
 *
 *   1. `?op=getBill&id=<sourceId>` (1 quota unit). When the bill's
 *      `change_hash` equals the archived version's `upstreamHash`, stop: no
 *      document download and no further API calls.
 *   2. Latest `texts[]` entry: download its free `state_link` (legislature
 *      site, trusted by provenance; SSRF/IP/size guards still apply).
 *   3. Only if that fails: `?op=getBillText&id=<doc_id>` (1 more quota unit),
 *      whose `text.doc` is base64.
 *
 * Every LegiScan API call is charged to `ApiQuotaLedger` ("legiscan") against
 * `LEGISCAN_MONTHLY_QUOTA` (default 25,000). The API key only ever appears in
 * the request URL and is scrubbed from every error and stored URL.
 */
import {
  FetcherError,
  asString,
  defaultFetcherDeps,
  downloadFile,
  fileFromBytes,
  getJson,
  parseDate,
  redact,
  requireEnv,
  type FetchOptions,
  type FetchedDocumentFile,
  type UpstreamFetchResult,
} from "./types";

export const LEGISCAN_API_BASE = "https://api.legiscan.com/";
export const LEGISCAN_QUOTA_SOURCE = "legiscan";
export const LEGISCAN_DEFAULT_MONTHLY_QUOTA = 25_000;

interface LegiScanText {
  doc_id?: number;
  date?: string;
  type?: string;
  mime?: string;
  url?: string;
  state_link?: string;
  text_hash?: string;
}

interface LegiScanBill {
  bill_id?: number;
  change_hash?: string;
  title?: string;
  description?: string;
  bill_number?: string;
  state?: string;
  session?: { session_name?: string; year_start?: number };
  status_date?: string;
  texts?: LegiScanText[];
}

export function legiscanMonthlyQuota(env: Record<string, string | undefined>): number {
  const raw = Number.parseInt(env.LEGISCAN_MONTHLY_QUOTA ?? "", 10);
  return Number.isInteger(raw) && raw > 0 ? raw : LEGISCAN_DEFAULT_MONTHLY_QUOTA;
}

function apiUrl(key: string, op: string, id: string | number): string {
  const u = new URL(LEGISCAN_API_BASE);
  u.searchParams.set("key", key);
  u.searchParams.set("op", op);
  u.searchParams.set("id", String(id));
  return u.href;
}

/** Latest text by date (ties: highest doc_id). */
export function pickLatestText(texts: LegiScanText[] | undefined): LegiScanText | null {
  if (!texts || texts.length === 0) return null;
  return [...texts].sort((a, b) => {
    const da = a.date ?? "";
    const db = b.date ?? "";
    if (da !== db) return da < db ? 1 : -1;
    return (b.doc_id ?? 0) - (a.doc_id ?? 0);
  })[0];
}

export interface LegiScanFetchOptions extends FetchOptions {
  /** change_hash already known (e.g. from getMasterList): skip even getBill. */
  knownChangeHash?: string | null;
}

export async function fetchLegiScanBill(
  sourceId: string,
  options: LegiScanFetchOptions = {}
): Promise<UpstreamFetchResult> {
  const deps = defaultFetcherDeps(options.deps);
  const id = sourceId.trim();
  if (!/^\d+$/.test(id)) {
    throw new FetcherError("INVALID_SOURCE_ID", "LegiScan bill id must be numeric", 400);
  }
  const existing = options.existingUpstreamHash ?? null;

  const skippedResult = (hash: string, extra: Record<string, unknown> = {}): UpstreamFetchResult => ({
    source: "legiscan",
    sourceId: id,
    skipped: true,
    skipReason: "unchanged",
    title: asString(extra.title) ?? `LegiScan bill ${id}`,
    kind: "BILL_TEXT",
    citation: null,
    publishedAt: null,
    upstreamHash: hash,
    files: [],
    metadata: extra,
  });

  if (existing && options.knownChangeHash && options.knownChangeHash === existing) {
    return skippedResult(existing);
  }

  const key = requireEnv(deps, "LEGISCAN_API_KEY", "LegiScan");
  const limit = legiscanMonthlyQuota(deps.env);

  await deps.consumeQuota(LEGISCAN_QUOTA_SOURCE, limit, 1);
  const billRes = await getJson<{ status?: string; bill?: LegiScanBill }>(
    deps,
    apiUrl(key, "getBill", id),
    { secret: key, source: "LegiScan" }
  );
  if (billRes.body.status !== "OK" || !billRes.body.bill) {
    throw new FetcherError("BAD_RESPONSE", "LegiScan: getBill did not return a bill");
  }
  const bill = billRes.body.bill;
  const changeHash = asString(bill.change_hash);
  const title =
    [asString(bill.state), asString(bill.bill_number)].filter(Boolean).join(" ") +
    (bill.title ? ` — ${bill.title}` : "");

  if (existing && changeHash && changeHash === existing) {
    return skippedResult(changeHash, { title, billId: bill.bill_id ?? Number(id) });
  }

  const text = pickLatestText(bill.texts);
  const metadata: Record<string, unknown> = {
    billId: bill.bill_id ?? Number(id),
    state: bill.state ?? null,
    billNumber: bill.bill_number ?? null,
    session: bill.session?.session_name ?? null,
    textType: text?.type ?? null,
    docId: text?.doc_id ?? null,
    legiscanUrl: text?.url ?? null,
  };
  const base: Omit<UpstreamFetchResult, "files" | "skipped"> = {
    source: "legiscan",
    sourceId: id,
    title: title.trim() || `LegiScan bill ${id}`,
    kind: "BILL_TEXT",
    citation: [bill.state, bill.bill_number].filter(Boolean).join(" ") || null,
    publishedAt: parseDate(text?.date) ?? parseDate(bill.status_date),
    upstreamHash: changeHash,
    metadata,
  };

  if (!text) {
    return { ...base, skipped: true, skipReason: "no_text", files: [] };
  }

  const label = text.type ?? "Bill text";
  let file: FetchedDocumentFile | null = null;
  let stateLinkError: string | null = null;

  // 1) Free: the legislature's own copy (no quota).
  const stateLink = asString(text.state_link);
  if (stateLink) {
    try {
      file = await downloadFile(deps, stateLink, {
        trustedByProvenance: true,
        upstreamHash: changeHash,
        label,
        kind: "BILL_TEXT",
        source: "LegiScan state_link",
      });
      metadata.retrievedVia = "state_link";
    } catch (error) {
      stateLinkError = redact(error instanceof Error ? error.message : String(error), key);
    }
  }

  // 2) Fallback: getBillText (quota-charged, base64 payload).
  if (!file) {
    if (text.doc_id === undefined) {
      throw new FetcherError(
        "NO_TEXT",
        `LegiScan: no downloadable text${stateLinkError ? ` (${stateLinkError})` : ""}`
      );
    }
    await deps.consumeQuota(LEGISCAN_QUOTA_SOURCE, limit, 1);
    const requestUrl = apiUrl(key, "getBillText", text.doc_id);
    const textRes = await getJson<{ status?: string; text?: { doc?: string; mime?: string } }>(
      deps,
      requestUrl,
      { secret: key, source: "LegiScan" }
    );
    const doc = textRes.body.text?.doc;
    if (textRes.body.status !== "OK" || typeof doc !== "string") {
      throw new FetcherError("BAD_RESPONSE", "LegiScan: getBillText returned no document");
    }
    file = fileFromBytes(Buffer.from(doc, "base64"), {
      requestUrl: redact(requestUrl, key),
      httpStatus: textRes.status,
      retrievedAt: deps.now(),
      declaredMime: textRes.body.text?.mime ?? text.mime ?? null,
      upstreamHash: changeHash,
      label,
      kind: "BILL_TEXT",
    });
    metadata.retrievedVia = "getBillText";
    if (stateLinkError) metadata.stateLinkError = stateLinkError;
  }

  return { ...base, skipped: false, files: [file] };
}
