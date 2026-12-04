/**
 * Open States v3 bill-version fetcher.
 *
 * `GET /bills/{sourceId}?include=versions&include=documents`, then the newest
 * version's preferred link (PDF > HTML > anything else) is downloaded through
 * the policy fetch with `trustedByProvenance` (legislature hosts are not in
 * the policy table, but every SSRF/IP/size guard still applies). With
 * `includeDocuments`, `documents[]` (fiscal notes, analyses) are archived too.
 */
import {
  FetcherError,
  asString,
  defaultFetcherDeps,
  downloadFile,
  getJson,
  parseDate,
  type FetchOptions,
  type FetchedDocumentFile,
  type UpstreamFetchResult,
  requireEnv,
} from "./types";

export const OPENSTATES_API_BASE = "https://v3.openstates.org";
export const OPENSTATES_MAX_EXTRA_DOCUMENTS = 5;

interface OsLink {
  url?: string;
  media_type?: string;
}
interface OsVersion {
  note?: string;
  date?: string;
  classification?: string | null;
  links?: OsLink[];
}
interface OsBill {
  id?: string;
  identifier?: string;
  title?: string;
  session?: string;
  jurisdiction?: { name?: string };
  versions?: OsVersion[];
  documents?: OsVersion[];
  updated_at?: string;
}

/** Accept `ocd-bill/<uuid>` or `<jurisdiction>/<session>/<identifier>` paths. */
export function openStatesBillPath(sourceId: string): string {
  const id = sourceId.trim();
  if (!id || id.includes("..") || !/^[A-Za-z0-9][A-Za-z0-9/_:\-. ]*$/.test(id)) {
    throw new FetcherError("INVALID_SOURCE_ID", "Invalid Open States bill id", 400);
  }
  return id
    .split("/")
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

const MEDIA_PRIORITY = ["application/pdf", "text/html"];

export function pickPreferredLink(links: OsLink[] | undefined): OsLink | null {
  const usable = (links ?? []).filter((l) => asString(l.url));
  if (usable.length === 0) return null;
  for (const wanted of MEDIA_PRIORITY) {
    const hit = usable.find((l) => (l.media_type ?? "").toLowerCase().startsWith(wanted));
    if (hit) return hit;
  }
  return usable[0];
}

function latest(versions: OsVersion[] | undefined): OsVersion | null {
  const usable = (versions ?? []).filter((v) => pickPreferredLink(v.links));
  if (usable.length === 0) return null;
  return [...usable].sort((a, b) => ((a.date ?? "") < (b.date ?? "") ? 1 : -1))[0];
}

export interface OpenStatesFetchOptions extends FetchOptions {
  includeDocuments?: boolean;
}

export async function fetchOpenStatesBill(
  sourceId: string,
  options: OpenStatesFetchOptions = {}
): Promise<UpstreamFetchResult> {
  const deps = defaultFetcherDeps(options.deps);
  const path = openStatesBillPath(sourceId);
  const key = requireEnv(deps, "OPEN_STATES_API_KEY", "Open States");

  const url = `${OPENSTATES_API_BASE}/bills/${path}?include=versions&include=documents`;
  const res = await getJson<OsBill>(deps, url, {
    headers: { "X-API-KEY": key },
    secret: key,
    source: "Open States",
  });
  const bill = res.body;
  const version = latest(bill.versions);
  const link = version ? pickPreferredLink(version.links) : null;
  const upstreamHash = version && link ? `${version.date ?? ""}|${link.url}` : null;

  const base = {
    source: "openstates" as const,
    sourceId: sourceId.trim(),
    title:
      [bill.jurisdiction?.name, bill.identifier].filter(Boolean).join(" ") +
        (bill.title ? ` — ${bill.title}` : "") || `Open States bill ${sourceId}`,
    kind: "BILL_TEXT" as const,
    citation: [bill.jurisdiction?.name, bill.identifier, bill.session ? `(${bill.session})` : null]
      .filter(Boolean)
      .join(" ") || null,
    publishedAt: parseDate(version?.date),
    upstreamHash,
    metadata: {
      openStatesId: bill.id ?? null,
      versionNote: version?.note ?? null,
      documents: (bill.documents ?? []).map((d) => ({
        note: d.note ?? null,
        date: d.date ?? null,
        links: (d.links ?? []).map((l) => ({ url: l.url ?? null, mediaType: l.media_type ?? null })),
      })),
    } as Record<string, unknown>,
  };

  if (!version || !link) {
    return { ...base, skipped: true, skipReason: "no_text", files: [] };
  }
  if (options.existingUpstreamHash && options.existingUpstreamHash === upstreamHash) {
    return { ...base, skipped: true, skipReason: "unchanged", files: [] };
  }

  const files: FetchedDocumentFile[] = [
    await downloadFile(deps, link.url!, {
      trustedByProvenance: true,
      upstreamHash,
      label: version.note ?? "Bill version",
      kind: "BILL_TEXT",
      source: "Open States",
    }),
  ];

  if (options.includeDocuments) {
    const docs = (bill.documents ?? []).slice(0, OPENSTATES_MAX_EXTRA_DOCUMENTS);
    for (const doc of docs) {
      const docLink = pickPreferredLink(doc.links);
      if (!docLink) continue;
      const isFiscal = /fiscal/i.test(doc.note ?? "");
      files.push(
        await downloadFile(deps, docLink.url!, {
          trustedByProvenance: true,
          upstreamHash: `${doc.date ?? ""}|${docLink.url}`,
          label: doc.note ?? "Supporting document",
          kind: isFiscal ? "FISCAL_NOTE" : "REPORT",
          source: "Open States",
        })
      );
    }
  }

  return { ...base, skipped: false, files };
}
