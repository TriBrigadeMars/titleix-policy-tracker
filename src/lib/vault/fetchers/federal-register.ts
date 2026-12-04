/**
 * Federal Register document fetcher (key-free API).
 *
 * `GET https://www.federalregister.gov/api/v1/documents/{document_number}.json`
 * then archive `raw_text_url` (primary, plain text) and `pdf_url`
 * (govinfo.gov) when present. `citation` (e.g. "89 FR 33474") is kept for
 * Bluebook output.
 */
import {
  FetcherError,
  asString,
  defaultFetcherDeps,
  downloadFile,
  getJson,
  parseDate,
  type DocumentKind,
  type FetchOptions,
  type FetchedDocumentFile,
  type UpstreamFetchResult,
} from "./types";

export const FEDERAL_REGISTER_API_BASE = "https://www.federalregister.gov/api/v1";

interface FrDocument {
  document_number?: string;
  title?: string;
  type?: string;
  citation?: string;
  publication_date?: string;
  raw_text_url?: string;
  pdf_url?: string;
  html_url?: string;
  agencies?: { name?: string }[];
  docket_ids?: string[];
}

/** e.g. 2024-07915, E9-12345, C1-2023-01234. */
export function validateDocumentNumber(sourceId: string): string {
  const id = sourceId.trim();
  if (!/^[A-Za-z0-9]{1,6}(?:-[A-Za-z0-9]{1,8}){1,3}$/.test(id)) {
    throw new FetcherError("INVALID_SOURCE_ID", "Invalid Federal Register document number", 400);
  }
  return id;
}

export function kindForFrType(type: string | undefined): DocumentKind {
  const t = (type ?? "").toLowerCase();
  if (t === "rule" || t === "proposed rule") return "REGULATION";
  if (t === "notice") return "GUIDANCE";
  return "OTHER";
}

export async function fetchFederalRegisterDocument(
  sourceId: string,
  options: FetchOptions = {}
): Promise<UpstreamFetchResult> {
  const deps = defaultFetcherDeps(options.deps);
  const num = validateDocumentNumber(sourceId);
  const res = await getJson<FrDocument>(
    deps,
    `${FEDERAL_REGISTER_API_BASE}/documents/${encodeURIComponent(num)}.json`,
    { source: "Federal Register" }
  );
  const doc = res.body;
  const kind = kindForFrType(doc.type);
  const rawTextUrl = asString(doc.raw_text_url);
  const pdfUrl = asString(doc.pdf_url);
  const upstreamHash = `${doc.document_number ?? num}|${doc.publication_date ?? ""}`;

  const base = {
    source: "federal-register" as const,
    sourceId: num,
    title: asString(doc.title) ?? `Federal Register document ${num}`,
    kind,
    citation: asString(doc.citation),
    publishedAt: parseDate(doc.publication_date),
    upstreamHash,
    metadata: {
      documentNumber: doc.document_number ?? num,
      type: doc.type ?? null,
      htmlUrl: doc.html_url ?? null,
      agencies: (doc.agencies ?? []).map((a) => a.name).filter(Boolean),
      docketIds: doc.docket_ids ?? [],
    } as Record<string, unknown>,
  };

  if (options.existingUpstreamHash && options.existingUpstreamHash === upstreamHash) {
    return { ...base, skipped: true, skipReason: "unchanged", files: [] };
  }

  const files: FetchedDocumentFile[] = [];
  if (rawTextUrl) {
    files.push(
      await downloadFile(deps, rawTextUrl, {
        upstreamHash,
        label: "Raw text",
        kind,
        source: "Federal Register",
      })
    );
  }
  if (pdfUrl) {
    files.push(
      await downloadFile(deps, pdfUrl, {
        upstreamHash,
        label: "PDF (GovInfo)",
        kind,
        source: "Federal Register",
      })
    );
  }
  if (files.length === 0) {
    return { ...base, skipped: true, skipReason: "no_text", files };
  }
  return { ...base, skipped: false, files };
}
