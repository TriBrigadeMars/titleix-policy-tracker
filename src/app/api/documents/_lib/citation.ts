/**
 * Build citation inputs / ZIP entries for exact document versions.
 */
import { getBlobStore } from "@/lib/vault/blob-store";
import type { CitationInput } from "@/lib/vault/citations";
import type { ZipExportEntry } from "@/lib/vault/export-zip";

export interface CitableVersion {
  id: string;
  versionNumber: number;
  blobSha256: string;
  sniffedMime: string;
  finalUrl: string | null;
  requestUrl: string | null;
  retrievedAt: Date;
}

export interface CitableDocument {
  id: string;
  title: string;
  kind: string;
  citation: string | null;
  source: string | null;
  publishedAt: Date | null;
}

export const citableVersionSelect = {
  id: true,
  versionNumber: true,
  blobSha256: true,
  sniffedMime: true,
  finalUrl: true,
  requestUrl: true,
  retrievedAt: true,
} as const;

export const citableDocumentSelect = {
  id: true,
  title: true,
  kind: true,
  citation: true,
  source: true,
  publishedAt: true,
  visibility: true,
  ownerId: true,
} as const;

export function toCitationInput(doc: CitableDocument, version: CitableVersion | null): CitationInput {
  return {
    id: doc.id,
    title: doc.title,
    kind: doc.kind,
    citation: doc.citation,
    source: doc.source,
    sourceUrl: version?.finalUrl ?? version?.requestUrl ?? null,
    publishedAt: doc.publishedAt,
    retrievedAt: version?.retrievedAt ?? null,
  };
}

const EXTENSIONS: Record<string, string> = {
  "application/pdf": ".pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/zip": ".zip",
  "application/xml": ".xml",
  "application/json": ".json",
  "text/html": ".html",
  "text/csv": ".csv",
  "text/plain": ".txt",
};

export function extensionForMime(mime: string): string {
  return EXTENSIONS[mime] ?? ".bin";
}

export function downloadFilename(doc: { title: string }, version: CitableVersion): string {
  // Titles can carry upstream markup ("Dear Colleague <script>"); drop tags
  // rather than leaving their text, then keep a conservative filename charset.
  const stem =
    doc.title
      .replace(/<[^>]*>/g, "")
      .replace(/[^\w.\- ]+/g, "_")
      .replace(/\s+/g, "_")
      .slice(0, 80) || "document";
  return `${stem}-v${version.versionNumber}${extensionForMime(version.sniffedMime)}`;
}

export async function buildZipEntry(
  doc: CitableDocument,
  version: CitableVersion
): Promise<ZipExportEntry> {
  const content = await getBlobStore().get(version.blobSha256);
  if (!content) {
    throw new Error(`Blob for version ${version.id} is missing from the vault store`);
  }
  return {
    document: toCitationInput(doc, version),
    versionNumber: version.versionNumber,
    sha256: version.blobSha256,
    filename: downloadFilename(doc, version),
    content,
  };
}

export const EXPORT_FORMATS = ["bluebook", "bibtex", "csl", "zip"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export function parseExportFormat(value: string | null): ExportFormat | null {
  const v = (value ?? "bluebook").toLowerCase();
  return (EXPORT_FORMATS as readonly string[]).includes(v) ? (v as ExportFormat) : null;
}

export interface ExportItem {
  doc: CitableDocument;
  version: CitableVersion | null;
}

/** Render citations or a research-packet ZIP for `items` (in order). */
export async function renderExport(
  format: ExportFormat,
  items: ExportItem[],
  baseName: string
): Promise<Response> {
  const safeBase = baseName.replace(/[^\w.\-]+/g, "_").slice(0, 80) || "export";
  const common = { "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store" };
  const { formatBibtex, formatBluebook, formatCslJson } = await import("@/lib/vault/citations");

  if (format === "zip") {
    const { buildResearchPacketZip } = await import("@/lib/vault/export-zip");
    const entries: ZipExportEntry[] = [];
    for (const item of items) {
      if (item.version) entries.push(await buildZipEntry(item.doc, item.version));
    }
    const zip = buildResearchPacketZip(entries);
    return new Response(Buffer.from(zip), {
      status: 200,
      headers: {
        ...common,
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${safeBase}.zip"`,
      },
    });
  }

  const inputs = items.map((i) => toCitationInput(i.doc, i.version));
  if (format === "bibtex") {
    return new Response(inputs.map(formatBibtex).join("\n\n") + "\n", {
      headers: { ...common, "Content-Type": "application/x-bibtex; charset=utf-8" },
    });
  }
  if (format === "csl") {
    return new Response(JSON.stringify(inputs.map(formatCslJson), null, 2), {
      headers: { ...common, "Content-Type": "application/vnd.citationstyles.csl+json; charset=utf-8" },
    });
  }
  return new Response(inputs.map(formatBluebook).join("\n") + "\n", {
    headers: { ...common, "Content-Type": "text/plain; charset=utf-8" },
  });
}
