import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/library",
}));

import { createElement, type FunctionComponent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  LibraryShell,
  libraryVisibleWhere,
  normalizeSearchResponse,
  snippetSegments,
  type LibraryCollectionSummary,
  type LibraryDocumentSummary,
  type LibraryVersionSummary,
} from "./library-shell";
import { CollectionsPanel, collectionExportHref } from "./collections-panel";
import { allowedVisibilities, MAX_UPLOAD_BYTES, uploadSizeError } from "./document-capture-dialog";
import {
  DocumentDetailView,
  formatBibtex,
  formatBluebook,
  formatCslJson,
  copyTextToClipboard,
  isSafeProvenanceUrl,
  legacyCopyToClipboard,
} from "./document-detail-view";
import {
  PDF_SECURITY_OPTIONS,
  clampScale,
  isEditableTarget,
  pdfInlineUrl,
} from "./pdf-canvas-viewer";

const SHA = "a".repeat(64);

function version(overrides: Partial<LibraryVersionSummary> = {}): LibraryVersionSummary {
  return {
    id: "ver1",
    versionNumber: 1,
    sha256: SHA,
    requestUrl: "https://example.gov/bill",
    finalUrl: "https://www.example.gov/bill.html",
    httpStatus: 200,
    retrievedAt: "2026-11-30T12:00:00.000Z",
    sniffedMime: "text/html",
    extractionStatus: "EXTRACTED",
    pageCount: null,
    ...overrides,
  };
}

function doc(overrides: Partial<LibraryDocumentSummary> = {}): LibraryDocumentSummary {
  return {
    id: "doc_abc123",
    title: "Campus Safety Act",
    kind: "BILL_TEXT",
    visibility: "INTERNAL",
    source: "legiscan",
    citation: "H.B. 101",
    publishedAt: "2026-01-15T00:00:00.000Z",
    isOwner: true,
    latest: version(),
    ...overrides,
  };
}

const PRIVATE_COLLECTION: LibraryCollectionSummary = {
  id: "col1",
  name: "My packet",
  description: null,
  visibility: "PRIVATE",
  isOwner: true,
  items: [
    {
      id: "item1",
      documentId: "doc_abc123",
      versionId: "ver1",
      documentTitle: "Campus Safety Act",
      versionNumber: 1,
      sha256: SHA,
    },
  ],
};

function render<P extends object>(type: FunctionComponent<P>, props: P) {
  return renderToStaticMarkup(createElement(type, props));
}

describe("libraryVisibleWhere", () => {
  const uid = "user-reader";

  it("hides INTERNAL from READER unless they own the record", () => {
    const where = libraryVisibleWhere(uid, "READER");
    expect(where).toEqual({
      OR: [{ visibility: { in: ["PUBLIC"] } }, { ownerId: uid }],
    });
    expect(where.OR[0]).toEqual({ visibility: { in: ["PUBLIC"] } });
  });

  it("lets EDITOR and ADMIN see PUBLIC and INTERNAL, but not others' PRIVATE", () => {
    for (const role of ["EDITOR", "ADMIN"] as const) {
      expect(libraryVisibleWhere(uid, role)).toEqual({
        OR: [{ visibility: { in: ["PUBLIC", "INTERNAL"] } }, { ownerId: uid }],
      });
    }
  });
});

describe("LibraryShell", () => {
  it("renders document cards with provenance badges and the collections sidebar", () => {
    const html = render(LibraryShell, {
      documents: [doc()],
      collections: [PRIVATE_COLLECTION],
      role: "READER",
    });
    expect(html).toContain("Document library");
    expect(html).toContain('href="/library/doc_abc123"');
    expect(html).toContain(`sha256:${SHA.slice(0, 12)}`);
    expect(html).toContain("HTTP 200");
    expect(html).toContain("Retrieved 2026-11-30");
    expect(html).toContain('role="search"');
    expect(html).toContain('value="COURT_FILING"');
    expect(html).toContain("My packet");
    expect(html).toContain("Add document");
  });

  it("escapes document titles instead of injecting markup", () => {
    const html = render(LibraryShell, {
      documents: [doc({ title: '<img src=x onerror="alert(1)">' })],
      collections: [],
      role: "EDITOR",
    });
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x");
  });

  it("shows an empty state with no documents", () => {
    const html = render(LibraryShell, { documents: [], collections: [], role: "READER" });
    expect(html).toContain("No documents yet");
  });
});

describe("search helpers", () => {
  it("normalizes ranked hits from several envelope shapes", () => {
    const hits = normalizeSearchResponse({
      results: [
        { documentId: "d1", versionId: "v1", title: "A", kind: "REGULATION", pageNumber: 4, snippet: "x <b>y</b>" },
        { document: { id: "d2", title: "B", kind: "NOPE" }, page: 2, headline: "z" },
        { nothing: true },
      ],
    });
    expect(hits).toEqual([
      { documentId: "d1", versionId: "v1", title: "A", kind: "REGULATION", pageNumber: 4, snippet: "x <b>y</b>" },
      { documentId: "d2", versionId: null, title: "B", kind: null, pageNumber: 2, snippet: "z" },
    ]);
    expect(normalizeSearchResponse([{ id: "d3" }])[0].documentId).toBe("d3");
    expect(normalizeSearchResponse("bad")).toEqual([]);
  });

  it("keeps only <b> highlights and strips any other markup from snippets", () => {
    expect(snippetSegments('Title <b>IX</b> <script>alert(1)</script>rule')).toEqual([
      { text: "Title ", highlight: false },
      { text: "IX", highlight: true },
      { text: " alert(1)rule", highlight: false },
    ]);
  });

  it("parses <mark> highlights from the Phase 2C search route", () => {
    expect(snippetSegments("Title <mark>IX</mark> rule")).toEqual([
      { text: "Title ", highlight: false },
      { text: "IX", highlight: true },
      { text: " rule", highlight: false },
    ]);
  });

  it("accepts <mark> and <b> together, case-insensitively, stripping everything else", () => {
    expect(snippetSegments('<MARK>a</MARK> and <b>c</b> <i>d</i>')).toEqual([
      { text: "a", highlight: true },
      { text: " and ", highlight: false },
      { text: "c", highlight: true },
      { text: " d", highlight: false },
    ]);
    // `<blink>` must not be mistaken for a `<b>` highlight delimiter.
    expect(snippetSegments("x <blink>y</blink>")).toEqual([{ text: "x y", highlight: false }]);
  });
});

describe("DocumentDetailView", () => {
  const hostile = '<script>alert("x")</script><iframe src="https://evil.test"></iframe><b onclick="x()">bold</b>';

  it("renders extracted HTML/XML text escaped, never as raw markup or iframes", () => {
    const html = render(DocumentDetailView, {
      document: doc(),
      versions: [version()],
      selectedVersion: version(),
      pages: [{ chunkIndex: 0, pageNumber: 1, content: hostile }],
      pinTargets: [{ id: "col1", name: "My packet" }],
    });
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<iframe");
    expect(html).not.toContain('<b onclick');
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(html).toContain("&lt;iframe");
  });

  it("does not link javascript: or http: provenance URLs", () => {
    const html = render(DocumentDetailView, {
      document: doc(),
      versions: [
        version({
          requestUrl: "javascript:alert(1)",
          finalUrl: "http://example.gov/bill",
        }),
      ],
      selectedVersion: version({
        requestUrl: "javascript:alert(1)",
        finalUrl: "http://example.gov/bill",
      }),
      pages: [],
      pinTargets: [],
    });
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain('href="http://example.gov/bill"');
    expect(html).toContain("javascript:alert(1)");
    expect(html).toContain("http://example.gov/bill");
    expect(isSafeProvenanceUrl("https://example.gov/a")).toBe(true);
    expect(isSafeProvenanceUrl("http://example.gov/a")).toBe(false);
    expect(isSafeProvenanceUrl("javascript:alert(1)")).toBe(false);
  });

  it("shows the immutable provenance table, citations and pin control", () => {
    const html = render(DocumentDetailView, {
      document: doc(),
      versions: [version({ id: "ver2", versionNumber: 2 }), version()],
      selectedVersion: version(),
      pages: [],
      pinTargets: [{ id: "col1", name: "My packet" }],
    });
    expect(html).toContain("Provenance (immutable)");
    expect(html).toContain(SHA);
    expect(html).toContain("https://www.example.gov/bill.html");
    expect(html).toContain("text/html");
    expect(html).toContain('href="/library/doc_abc123?v=ver2"');
    expect(html).toContain("Copy Bluebook");
    expect(html).toContain("Copy BibTeX");
    expect(html).toContain("Copy CSL-JSON");
    expect(html).toContain("Pin v1 to collection");
  });

  it("does not render the PDF viewer on the server for PDFs", () => {
    const html = render(DocumentDetailView, {
      document: doc(),
      versions: [version({ sniffedMime: "application/pdf" })],
      selectedVersion: version({ sniffedMime: "application/pdf" }),
      pages: [{ chunkIndex: 0, pageNumber: 1, content: "page text" }],
      pinTargets: [],
    });
    expect(html).not.toContain("<canvas");
    expect(html).not.toContain("<iframe");
    expect(html).not.toContain("<embed");
    expect(html).not.toContain("<object");
  });

  it("formats citations from archived metadata", () => {
    const input = { document: doc(), version: version() };
    expect(formatBluebook(input)).toContain("Campus Safety Act, H.B. 101 (Jan. 15, 2026)");
    expect(formatBibtex(input)).toMatch(/^@misc\{campus2026_abc123,/);
    const csl = JSON.parse(formatCslJson(input));
    expect(csl[0]).toMatchObject({ type: "bill", title: "Campus Safety Act", URL: "https://www.example.gov/bill.html" });
    expect(csl[0].issued["date-parts"]).toEqual([[2026, 1, 15]]);
  });
});

describe("CollectionsPanel", () => {
  it("lets a READER create PRIVATE collections only", () => {
    const html = render(CollectionsPanel, { collections: [], role: "READER" });
    expect(html).toContain("Create collection");
    expect(html).toContain('value="PRIVATE"');
    expect(html).not.toContain('value="INTERNAL"');
    expect(html).not.toContain('value="PUBLIC"');
  });

  it("offers shared visibilities to EDITOR+", () => {
    const html = render(CollectionsPanel, { collections: [], role: "EDITOR" });
    expect(html).toContain('value="INTERNAL"');
    expect(html).toContain('value="PUBLIC"');
    expect(allowedVisibilities("ADMIN")).toEqual(["PRIVATE", "INTERNAL", "PUBLIC"]);
  });

  it("lists pinned versions, exports, and delete for owned collections", () => {
    const html = render(CollectionsPanel, { collections: [PRIVATE_COLLECTION], role: "READER" });
    expect(html).toContain("My packet");
    expect(html).toContain('href="/library/doc_abc123?v=ver1"');
    for (const label of ["ZIP packet", "BibTeX", "CSL-JSON", "Bluebook"]) expect(html).toContain(label);
    expect(html).toContain(collectionExportHref("col1", "zip").replace(/&/g, "&amp;"));
    expect(html).toContain("Delete collection");

    const shared = render(CollectionsPanel, {
      collections: [{ ...PRIVATE_COLLECTION, isOwner: false, visibility: "INTERNAL" }],
      role: "READER",
    });
    expect(shared).not.toContain("Delete collection");
  });
});

describe("PdfCanvasViewer configuration", () => {
  it("is CSP-safe and fetches same-origin", () => {
    expect(PDF_SECURITY_OPTIONS).toMatchObject({
      isEvalSupported: false,
      enableScripting: false,
      enableXfa: false,
    });
    expect(pdfInlineUrl("d 1", "v/2")).toBe("/api/documents/d%201/versions/v%2F2/download?inline=pdf");
    expect(clampScale(10)).toBe(3);
    expect(clampScale(0.1)).toBe(0.5);
  });

  it("does not fire shortcuts from editable targets", () => {
    expect(isEditableTarget(null)).toBe(false);
    expect(isEditableTarget({})).toBe(false);
    expect(isEditableTarget({ tagName: "DIV" })).toBe(false);
    expect(isEditableTarget({ tagName: "INPUT" })).toBe(true);
    expect(isEditableTarget({ tagName: "TEXTAREA" })).toBe(true);
    expect(isEditableTarget({ tagName: "SELECT" })).toBe(true);
    expect(isEditableTarget({ tagName: "SPAN", isContentEditable: true })).toBe(true);
  });
});

describe("upload size validation", () => {
  it("mirrors the server's 25 MB cap and rejects larger files before uploading", () => {
    expect(MAX_UPLOAD_BYTES).toBe(25 * 1024 * 1024);
    expect(uploadSizeError(null)).toBeNull();
    const fine = new File(["x"], "fine.pdf", { type: "application/pdf" });
    expect(uploadSizeError(fine)).toBeNull();
    const big = { name: "big.pdf", size: 25 * 1024 * 1024 + 1 } as File;
    const message = uploadSizeError(big);
    expect(message).toContain("big.pdf");
    expect(message).toContain("25 MB");
  });
});

describe("clipboard copy fallback", () => {
  it("uses the async clipboard API when available", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    try {
      await expect(copyTextToClipboard("abc")).resolves.toBe(true);
      expect(writeText).toHaveBeenCalledWith("abc");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("falls back to the legacy path and reports failure when both are unavailable", async () => {
    vi.stubGlobal("navigator", {
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
    });
    try {
      // No DOM in the node test environment, so the legacy path cannot run.
      expect(legacyCopyToClipboard("abc")).toBe(false);
      await expect(copyTextToClipboard("abc")).resolves.toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("resolves false when there is no clipboard API at all", async () => {
    vi.stubGlobal("navigator", {});
    try {
      await expect(copyTextToClipboard("abc")).resolves.toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
