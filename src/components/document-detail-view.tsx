"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { pdfDownloadUrl } from "@/components/pdf-canvas-viewer";
import {
  KIND_LABELS,
  formatRetrieved,
  type LibraryCollectionSummary,
  type LibraryDocumentSummary,
  type LibraryVersionSummary,
} from "@/components/library-shell";

// pdf.js only ever loads in the browser.
const PdfCanvasViewer = dynamic(
  () => import("@/components/pdf-canvas-viewer").then((m) => m.PdfCanvasViewer),
  { ssr: false, loading: () => <p className="text-sm text-muted-foreground">Loading PDF viewer…</p> }
);

export interface DocumentTextPage {
  chunkIndex: number;
  pageNumber: number | null;
  content: string;
}

// ── Citations (pure, derived from archived metadata) ──────────────────────

interface CitationInput {
  document: Pick<LibraryDocumentSummary, "id" | "title" | "kind" | "citation" | "publishedAt" | "source">;
  version: LibraryVersionSummary;
}

function isoDate(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

function dateParts(iso: string | null): number[] | null {
  const d = isoDate(iso);
  return d ? d.split("-").map(Number) : null;
}

const MONTHS = ["Jan.", "Feb.", "Mar.", "Apr.", "May", "June", "July", "Aug.", "Sept.", "Oct.", "Nov.", "Dec."];

function bluebookDate(iso: string | null): string | null {
  const parts = dateParts(iso);
  if (!parts) return null;
  const [y, m, d] = parts;
  return `${MONTHS[m - 1]} ${d}, ${y}`;
}

/** Bluebook-style citation. Uses the stored official citation when present. */
export function formatBluebook({ document, version }: CitationInput): string {
  const url = version.finalUrl ?? version.requestUrl;
  const date = bluebookDate(document.publishedAt);
  const archived = bluebookDate(version.retrievedAt);
  const parts = [document.title];
  if (document.citation) parts.push(document.citation);
  let out = parts.join(", ");
  if (date) out += ` (${date})`;
  if (url) out += `, ${url}`;
  if (archived) out += ` (archived ${archived}; SHA-256 ${version.sha256.slice(0, 12)})`;
  return out;
}

function bibEscape(value: string): string {
  return value.replace(/[\\{}]/g, (c) => `\\${c}`).replace(/[%&$#_]/g, (c) => `\\${c}`);
}

export function bibtexKey(document: { id: string; title: string; publishedAt: string | null }): string {
  const word = (document.title.match(/[A-Za-z0-9]+/) ?? ["doc"])[0].toLowerCase();
  const year = isoDate(document.publishedAt)?.slice(0, 4) ?? "nd";
  return `${word}${year}_${document.id.slice(-6)}`;
}

export function formatBibtex({ document, version }: CitationInput): string {
  const url = version.finalUrl ?? version.requestUrl;
  const year = isoDate(document.publishedAt)?.slice(0, 4);
  const fields: [string, string][] = [["title", `{${bibEscape(document.title)}}`]];
  if (year) fields.push(["year", year]);
  if (document.citation) fields.push(["howpublished", bibEscape(document.citation)]);
  if (url) fields.push(["url", url.replace(/[{}]/g, "")]);
  fields.push(["urldate", isoDate(version.retrievedAt) ?? version.retrievedAt]);
  fields.push(["note", `Archived version ${version.versionNumber}, SHA-256 ${version.sha256}`]);
  const body = fields.map(([k, v]) => `  ${k} = {${v}}`).join(",\n");
  return `@misc{${bibtexKey(document)},\n${body}\n}`;
}

const CSL_TYPES: Record<string, string> = {
  BILL_TEXT: "bill",
  STATUTE: "legislation",
  REGULATION: "regulation",
  GUIDANCE: "report",
  COURT_FILING: "legal_case",
  FISCAL_NOTE: "report",
  REPORT: "report",
  OTHER: "document",
};

export function formatCslJson({ document, version }: CitationInput): string {
  const url = version.finalUrl ?? version.requestUrl;
  const issued = dateParts(document.publishedAt);
  const accessed = dateParts(version.retrievedAt);
  const item: Record<string, unknown> = {
    id: document.id,
    type: CSL_TYPES[document.kind] ?? "document",
    title: document.title,
    ...(document.citation ? { references: document.citation } : {}),
    ...(url ? { URL: url } : {}),
    ...(issued ? { issued: { "date-parts": [issued] } } : {}),
    ...(accessed ? { accessed: { "date-parts": [accessed] } } : {}),
    note: `Archived version ${version.versionNumber}, SHA-256 ${version.sha256}`,
  };
  return JSON.stringify([item], null, 2);
}

// ── View ──────────────────────────────────────────────────────────────────

/** Provenance links are https-only; javascript:/data:/http: render as plain text. */
export function isSafeProvenanceUrl(url: string): boolean {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Legacy fallback for restricted contexts with no async clipboard API
 * (e.g. non-secure origins); `execCommand` is deprecated but harmless.
 */
export function legacyCopyToClipboard(text: string): boolean {
  if (typeof document === "undefined") return false;
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "0";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.focus();
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

/** Async clipboard API with a `execCommand` fallback; resolves false when neither works. */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
  if (clipboard && typeof clipboard.writeText === "function") {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Permission denied or insecure context: fall through to the legacy path.
    }
  }
  return legacyCopyToClipboard(text);
}

function SafeExternalUrl({ url }: { url: string | null }) {
  if (!url) return <span className="text-muted-foreground">—</span>;
  const safe = isSafeProvenanceUrl(url);
  return safe ? (
    <a href={url} target="_blank" rel="noopener noreferrer nofollow" className="break-all underline underline-offset-2">
      {url}
    </a>
  ) : (
    <span className="break-all">{url}</span>
  );
}

function ProvenanceTable({
  versions,
  selectedId,
  documentId,
}: {
  versions: LibraryVersionSummary[];
  selectedId: string;
  documentId: string;
}) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Version</TableHead>
          <TableHead>Retrieved</TableHead>
          <TableHead>Request URL</TableHead>
          <TableHead>Final URL</TableHead>
          <TableHead>HTTP</TableHead>
          <TableHead>MIME (sniffed)</TableHead>
          <TableHead>SHA-256</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {versions.map((v) => (
          <TableRow key={v.id} aria-current={v.id === selectedId ? "true" : undefined}>
            <TableCell>
              {v.id === selectedId ? (
                <span className="font-medium">v{v.versionNumber} (viewing)</span>
              ) : (
                <Link
                  href={`/library/${encodeURIComponent(documentId)}?v=${encodeURIComponent(v.id)}`}
                  className="underline underline-offset-2"
                >
                  v{v.versionNumber}
                </Link>
              )}
            </TableCell>
            <TableCell>
              <time dateTime={v.retrievedAt}>{v.retrievedAt}</time>
            </TableCell>
            <TableCell className="max-w-[16rem]">
              <SafeExternalUrl url={v.requestUrl} />
            </TableCell>
            <TableCell className="max-w-[16rem]">
              <SafeExternalUrl url={v.finalUrl} />
            </TableCell>
            <TableCell>{v.httpStatus ?? "—"}</TableCell>
            <TableCell>{v.sniffedMime}</TableCell>
            <TableCell>
              <code className="break-all text-xs">{v.sha256}</code>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

interface DocumentDetailViewProps {
  document: LibraryDocumentSummary;
  versions: LibraryVersionSummary[];
  /** The version being shown (defaults to the current version on the server). */
  selectedVersion: LibraryVersionSummary;
  pages: DocumentTextPage[];
  /** True when `pages` was capped server-side. */
  pagesTruncated?: boolean;
  /** Collections the viewer owns (pin targets). */
  pinTargets: Pick<LibraryCollectionSummary, "id" | "name">[];
}

export function DocumentDetailView({
  document,
  versions,
  selectedVersion,
  pages,
  pagesTruncated = false,
  pinTargets,
}: DocumentDetailViewProps) {
  const router = useRouter();
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const [pinTarget, setPinTarget] = useState(pinTargets[0]?.id ?? "");
  const [pinStatus, setPinStatus] = useState<string | null>(null);
  const [pinning, setPinning] = useState(false);

  const isPdf = selectedVersion.sniffedMime === "application/pdf";
  const citationInput = { document, version: selectedVersion };
  const citations = [
    { label: "Bluebook", value: formatBluebook(citationInput) },
    { label: "BibTeX", value: formatBibtex(citationInput) },
    { label: "CSL-JSON", value: formatCslJson(citationInput) },
  ];

  async function copy(label: string, value: string) {
    const ok = await copyTextToClipboard(value);
    setCopyStatus(
      ok
        ? `${label} citation copied.`
        : `Could not copy the ${label} citation; select it manually.`
    );
  }

  async function pin() {
    if (!pinTarget) return;
    setPinning(true);
    setPinStatus(null);
    try {
      const res = await fetch(`/api/collections/${encodeURIComponent(pinTarget)}/items`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ documentId: document.id, versionId: selectedVersion.id }),
      });
      if (!res.ok) throw new Error(`Could not pin (HTTP ${res.status})`);
      const name = pinTargets.find((c) => c.id === pinTarget)?.name ?? "collection";
      setPinStatus(`Pinned v${selectedVersion.versionNumber} to “${name}”.`);
      router.refresh();
    } catch (e) {
      setPinStatus(e instanceof Error ? e.message : "Could not pin");
    } finally {
      setPinning(false);
    }
  }

  return (
    <div className="container mx-auto space-y-6 px-4 py-6">
      <nav aria-label="Breadcrumb" className="text-sm">
        <Link href="/library" className="text-muted-foreground hover:text-foreground">
          ← Library
        </Link>
      </nav>

      <header className="space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight">{document.title}</h1>
        <div className="flex flex-wrap gap-1.5">
          <Badge variant="secondary">{KIND_LABELS[document.kind]}</Badge>
          <Badge variant="outline">{document.visibility.toLowerCase()}</Badge>
          {document.source && <Badge variant="outline">{document.source}</Badge>}
          <Badge variant="outline">
            v{selectedVersion.versionNumber} · retrieved {formatRetrieved(selectedVersion.retrievedAt)}
          </Badge>
        </div>
        {document.citation && <p className="text-sm text-muted-foreground">{document.citation}</p>}
      </header>

      <section aria-labelledby="content-heading" className="space-y-3">
        <h2 id="content-heading" className="text-lg font-semibold">
          Content
        </h2>
        {isPdf ? (
          <PdfCanvasViewer
            docId={document.id}
            versionId={selectedVersion.id}
            title={document.title}
            noTextLayer={selectedVersion.extractionStatus === "NO_TEXT_LAYER"}
          />
        ) : pages.length > 0 ? (
          <div className="max-h-[80vh] space-y-4 overflow-auto rounded-md border p-4" data-testid="extracted-text">
            <p className="text-xs text-muted-foreground">
              Extracted text shown as plain text; the original file&apos;s markup and scripts are never
              rendered.{" "}
              <a href={pdfDownloadUrl(document.id, selectedVersion.id)} download className="underline">
                Download original
              </a>
            </p>
            {pages.map((p) => (
              <article key={p.chunkIndex} aria-label={p.pageNumber != null ? `Page ${p.pageNumber}` : `Section ${p.chunkIndex + 1}`}>
                {p.pageNumber != null && (
                  <h3 className="mb-1 text-xs font-medium uppercase text-muted-foreground">Page {p.pageNumber}</h3>
                )}
                <pre className="whitespace-pre-wrap break-words font-sans text-sm">{p.content}</pre>
              </article>
            ))}
            {pagesTruncated && (
              <p className="text-xs text-muted-foreground">Text truncated; download the original for the full document.</p>
            )}
          </div>
        ) : (
          <div className="rounded-md border border-dashed p-4 text-sm text-muted-foreground">
            {selectedVersion.extractionStatus === "PENDING"
              ? "Text extraction is still pending."
              : "No extracted text is available for this version."}{" "}
            <a href={pdfDownloadUrl(document.id, selectedVersion.id)} download className="underline">
              Download original
            </a>
          </div>
        )}
      </section>

      <section aria-labelledby="citations-heading" className="space-y-3">
        <h2 id="citations-heading" className="text-lg font-semibold">
          Cite this version
        </h2>
        <div className="grid gap-3 lg:grid-cols-3">
          {citations.map((c) => (
            <div key={c.label} className="space-y-2 rounded-md border p-3">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium">{c.label}</span>
                <Button type="button" size="sm" variant="outline" onClick={() => copy(c.label, c.value)}>
                  Copy {c.label}
                </Button>
              </div>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all text-xs">{c.value}</pre>
            </div>
          ))}
        </div>
        <p aria-live="polite" className="text-sm text-muted-foreground">
          {copyStatus}
        </p>
      </section>

      <section aria-labelledby="pin-heading" className="space-y-2">
        <h2 id="pin-heading" className="text-lg font-semibold">
          Pin to collection
        </h2>
        {pinTargets.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Create a collection in the <Link href="/library" className="underline">library</Link> to pin this version.
          </p>
        ) : (
          <div className="flex flex-wrap items-end gap-2">
            <div className="space-y-1">
              <Label htmlFor="pin-target">Collection</Label>
              <select
                id="pin-target"
                value={pinTarget}
                onChange={(e) => setPinTarget(e.target.value)}
                className="h-9 rounded-md border border-input bg-background px-3 text-sm"
              >
                {pinTargets.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
            <Button type="button" onClick={pin} disabled={pinning || !pinTarget}>
              Pin v{selectedVersion.versionNumber} to collection
            </Button>
          </div>
        )}
        <p
          aria-live="polite"
          role={pinStatus && /could not/i.test(pinStatus) ? "alert" : undefined}
          className="text-sm text-muted-foreground"
        >
          {pinStatus}
        </p>
      </section>

      <section aria-labelledby="provenance-heading" className="space-y-2">
        <h2 id="provenance-heading" className="text-lg font-semibold">
          Provenance (immutable)
        </h2>
        <ProvenanceTable versions={versions} selectedId={selectedVersion.id} documentId={document.id} />
      </section>
    </div>
  );
}
