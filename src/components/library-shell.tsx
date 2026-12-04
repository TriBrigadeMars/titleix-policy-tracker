"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState, type FormEvent } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { CollectionsPanel } from "@/components/collections-panel";
import { DocumentCaptureDialog } from "@/components/document-capture-dialog";

// ── Shared, serializable shapes (server page → client components) ─────────
// Mirrors of Prisma enums, kept local so the UI type-checks without importing
// `@prisma/client` into client bundles.

export const DOCUMENT_KINDS = [
  "BILL_TEXT",
  "STATUTE",
  "REGULATION",
  "GUIDANCE",
  "COURT_FILING",
  "FISCAL_NOTE",
  "REPORT",
  "OTHER",
] as const;
export type DocumentKindValue = (typeof DOCUMENT_KINDS)[number];

export const DOC_VISIBILITIES = ["PRIVATE", "INTERNAL", "PUBLIC"] as const;
export type DocVisibilityValue = (typeof DOC_VISIBILITIES)[number];

export type ExtractionStatusValue = "PENDING" | "EXTRACTED" | "NO_TEXT_LAYER" | "FAILED";
export type LibraryRole = "READER" | "EDITOR" | "ADMIN";

/**
 * Prisma `where` fragment for library list/detail queries.
 *
 * READER: PUBLIC + own records (PRIVATE or otherwise). Never INTERNAL owned by others.
 * EDITOR/ADMIN: PUBLIC + INTERNAL + own PRIVATE. Other people's PRIVATE stays hidden.
 */
export function libraryVisibleWhere(userId: string, role: LibraryRole) {
  const shared: DocVisibilityValue[] = role === "READER" ? ["PUBLIC"] : ["PUBLIC", "INTERNAL"];
  return {
    OR: [{ visibility: { in: shared } }, { ownerId: userId }],
  };
}

export const KIND_LABELS: Record<DocumentKindValue, string> = {
  BILL_TEXT: "Bill text",
  STATUTE: "Statute",
  REGULATION: "Regulation",
  GUIDANCE: "Guidance",
  COURT_FILING: "Court filing",
  FISCAL_NOTE: "Fiscal note",
  REPORT: "Report",
  OTHER: "Other",
};

export interface LibraryVersionSummary {
  id: string;
  versionNumber: number;
  sha256: string;
  requestUrl: string | null;
  finalUrl: string | null;
  httpStatus: number | null;
  retrievedAt: string;
  sniffedMime: string;
  extractionStatus: ExtractionStatusValue;
  pageCount: number | null;
}

export interface LibraryDocumentSummary {
  id: string;
  title: string;
  kind: DocumentKindValue;
  visibility: DocVisibilityValue;
  source: string | null;
  citation: string | null;
  publishedAt: string | null;
  isOwner: boolean;
  /** The current (latest) version, or null if capture has not completed. */
  latest: LibraryVersionSummary | null;
}

export interface LibraryCollectionItem {
  id: string;
  documentId: string;
  versionId: string;
  documentTitle: string;
  versionNumber: number;
  sha256: string;
}

export interface LibraryCollectionSummary {
  id: string;
  name: string;
  description: string | null;
  visibility: DocVisibilityValue;
  isOwner: boolean;
  items: LibraryCollectionItem[];
}

export interface SearchHit {
  documentId: string;
  versionId: string | null;
  title: string;
  kind: DocumentKindValue | null;
  pageNumber: number | null;
  snippet: string;
}

function isKind(value: unknown): value is DocumentKindValue {
  return typeof value === "string" && (DOCUMENT_KINDS as readonly string[]).includes(value);
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Normalize a `GET /api/documents?q=` body into ranked hits. Accepts
 * `{ results }`, `{ hits }`, `{ documents }` or a bare array so the UI does not
 * break if the route's envelope changes; anything unrecognized is dropped.
 */
export function normalizeSearchResponse(body: unknown): SearchHit[] {
  const list: unknown = Array.isArray(body)
    ? body
    : body && typeof body === "object"
      ? ((body as Record<string, unknown>).results ??
        (body as Record<string, unknown>).hits ??
        (body as Record<string, unknown>).documents ??
        (body as Record<string, unknown>).items)
      : null;
  if (!Array.isArray(list)) return [];
  const hits: SearchHit[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const doc = (r.document && typeof r.document === "object" ? r.document : {}) as Record<string, unknown>;
    const documentId = str(r.documentId) ?? str(doc.id) ?? str(r.id);
    if (!documentId) continue;
    const page = r.pageNumber ?? r.page;
    hits.push({
      documentId,
      versionId: str(r.versionId),
      title: str(r.title) ?? str(doc.title) ?? "Untitled document",
      kind: isKind(r.kind) ? r.kind : isKind(doc.kind) ? doc.kind : null,
      pageNumber: typeof page === "number" && Number.isFinite(page) ? page : null,
      snippet: str(r.snippet) ?? str(r.headline) ?? "",
    });
  }
  return hits;
}

/**
 * Split a search snippet into plain-text segments, marking the ones the server
 * highlighted. Phase 2C's `search.ts` HTML-escapes the excerpt and wraps
 * matches in `<mark>…</mark>`; older paths used Postgres `ts_headline`'s
 * default `<b>…</b>`. Both are parsed into highlight segments; any other
 * markup is stripped, and every segment is rendered as escaped React text
 * (never `dangerouslySetInnerHTML`).
 */
export function snippetSegments(snippet: string): { text: string; highlight: boolean }[] {
  const out: { text: string; highlight: boolean }[] = [];
  let highlight = false;
  for (const part of snippet.split(/(<\/?(?:b|mark)>)/i)) {
    const tag = /^<(\/?)(?:b|mark)>$/i.exec(part);
    if (tag) {
      highlight = tag[1] !== "/";
      continue;
    }
    const text = part.replace(/<[^>]*>/g, "");
    if (text) out.push({ text, highlight });
  }
  return out;
}

export function shortSha(sha: string): string {
  return sha.slice(0, 12);
}

export function formatRetrieved(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toISOString().slice(0, 10);
}

// ── Components ─────────────────────────────────────────────────────────────

export function ProvenanceBadges({ version }: { version: LibraryVersionSummary | null }) {
  if (!version) {
    return <Badge variant="outline">No captured version</Badge>;
  }
  return (
    <div className="flex flex-wrap gap-1.5" aria-label="Provenance">
      <Badge variant="outline" title={`SHA-256 ${version.sha256}`}>
        sha256:{shortSha(version.sha256)}
      </Badge>
      <Badge variant="outline">v{version.versionNumber}</Badge>
      <Badge variant="outline">Retrieved {formatRetrieved(version.retrievedAt)}</Badge>
      {version.httpStatus != null && <Badge variant="outline">HTTP {version.httpStatus}</Badge>}
      <Badge variant="outline">{version.sniffedMime}</Badge>
      {version.extractionStatus !== "EXTRACTED" && (
        <Badge variant="secondary">{version.extractionStatus.replace(/_/g, " ").toLowerCase()}</Badge>
      )}
    </div>
  );
}

function DocumentCard({ doc }: { doc: LibraryDocumentSummary }) {
  return (
    <li className="rounded-md border p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <Link
          href={`/library/${encodeURIComponent(doc.id)}`}
          className="rounded-sm font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {doc.title}
        </Link>
        <div className="flex gap-1.5">
          <Badge variant="secondary">{KIND_LABELS[doc.kind]}</Badge>
          <Badge variant="outline">{doc.visibility.toLowerCase()}</Badge>
        </div>
      </div>
      {doc.citation && <p className="mt-1 text-sm text-muted-foreground">{doc.citation}</p>}
      <div className="mt-2">
        <ProvenanceBadges version={doc.latest} />
      </div>
    </li>
  );
}

interface LibraryShellProps {
  documents: LibraryDocumentSummary[];
  collections: LibraryCollectionSummary[];
  role: LibraryRole;
  /**
   * Shortcut to the five-step import wizard. Defaults to visible; the import
   * page itself enforces `customImportsEnabled`, so a server page may pass
   * `false` to hide the shortcut when the module is off.
   */
  customImportsEnabled?: boolean;
}

export function LibraryShell({
  documents,
  collections,
  role,
  customImportsEnabled = true,
}: LibraryShellProps) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<DocumentKindValue | "">("");
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const visibleDocs = useMemo(
    () => (kind ? documents.filter((d) => d.kind === kind) : documents),
    [documents, kind]
  );

  async function onSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const q = query.trim();
    if (!q) {
      setHits(null);
      setError(null);
      return;
    }
    setSearching(true);
    setError(null);
    try {
      const params = new URLSearchParams({ q });
      if (kind) params.set("kind", kind);
      const res = await fetch(`/api/documents?${params.toString()}`, {
        credentials: "same-origin",
        headers: { Accept: "application/json" },
      });
      if (!res.ok) throw new Error(`Search failed (HTTP ${res.status})`);
      setHits(normalizeSearchResponse(await res.json()));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Search failed");
      setHits(null);
    } finally {
      setSearching(false);
    }
  }

  return (
    <div className="container mx-auto grid gap-6 px-4 py-6 lg:grid-cols-[1fr_20rem]">
      <section aria-labelledby="library-heading" className="min-w-0 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 id="library-heading" className="text-2xl font-semibold tracking-tight">
            Document library
          </h1>
          <div className="flex flex-wrap items-center gap-2">
            {customImportsEnabled && (
              <Button asChild variant="outline">
                <Link href="/library/data/import">Pipe In Data</Link>
              </Button>
            )}
            <DocumentCaptureDialog role={role} onCaptured={() => router.refresh()} />
          </div>
        </div>

        <form role="search" onSubmit={onSearch} className="flex flex-wrap items-end gap-3">
          <div className="min-w-[14rem] flex-1 space-y-1">
            <Label htmlFor="library-search">Full-text search</Label>
            <Input
              id="library-search"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search archived document text"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="library-kind">Kind</Label>
            <select
              id="library-kind"
              value={kind}
              onChange={(e) => setKind(e.target.value as DocumentKindValue | "")}
              className="h-9 rounded-md border border-input bg-background px-3 text-sm"
            >
              <option value="">All kinds</option>
              {DOCUMENT_KINDS.map((k) => (
                <option key={k} value={k}>
                  {KIND_LABELS[k]}
                </option>
              ))}
            </select>
          </div>
          <Button type="submit" disabled={searching}>
            {searching ? "Searching…" : "Search"}
          </Button>
          {hits && (
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setHits(null);
                setQuery("");
              }}
            >
              Clear
            </Button>
          )}
        </form>

        <div aria-live="polite" className="text-sm text-muted-foreground">
          {error ? (
            <span className="text-destructive">{error}</span>
          ) : hits ? (
            `${hits.length} matching passage${hits.length === 1 ? "" : "s"}`
          ) : (
            `${visibleDocs.length} document${visibleDocs.length === 1 ? "" : "s"}`
          )}
        </div>

        {hits ? (
          <ol className="space-y-3">
            {hits.map((hit, i) => (
              <li key={`${hit.documentId}-${hit.versionId ?? ""}-${hit.pageNumber ?? ""}-${i}`} className="rounded-md border p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Link
                    href={`/library/${encodeURIComponent(hit.documentId)}${hit.versionId ? `?v=${encodeURIComponent(hit.versionId)}` : ""}`}
                    className="font-medium hover:underline"
                  >
                    {hit.title}
                  </Link>
                  {hit.kind && <Badge variant="secondary">{KIND_LABELS[hit.kind]}</Badge>}
                  {hit.pageNumber != null && <Badge variant="outline">Page {hit.pageNumber}</Badge>}
                </div>
                {hit.snippet && (
                  <p className="mt-2 text-sm">
                    {snippetSegments(hit.snippet).map((seg, j) =>
                      seg.highlight ? <mark key={j}>{seg.text}</mark> : <span key={j}>{seg.text}</span>
                    )}
                  </p>
                )}
              </li>
            ))}
          </ol>
        ) : visibleDocs.length === 0 ? (
          <p className="rounded-md border border-dashed p-6 text-sm text-muted-foreground">
            No documents yet. Capture a URL or upload a file to start the archive.
          </p>
        ) : (
          <ul className="space-y-3">
            {visibleDocs.map((doc) => (
              <DocumentCard key={doc.id} doc={doc} />
            ))}
          </ul>
        )}
      </section>

      <aside aria-label="Collections" className="min-w-0">
        <CollectionsPanel collections={collections} role={role} />
      </aside>
    </div>
  );
}
