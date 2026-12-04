"use client";

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { Button } from "@/components/ui/button";

export const MIN_SCALE = 0.5;
export const MAX_SCALE = 3;
export const SCALE_STEP = 0.25;

export function clampScale(scale: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.round(scale * 100) / 100));
}

/** Same-origin URL the viewer fetches bytes from (keeps `connect-src 'self'`). */
export function pdfInlineUrl(docId: string, versionId: string): string {
  return `/api/documents/${encodeURIComponent(docId)}/versions/${encodeURIComponent(versionId)}/download?inline=pdf`;
}

/** Attachment download (raw bytes served with `Content-Disposition: attachment`). */
export function pdfDownloadUrl(docId: string, versionId: string): string {
  return `/api/documents/${encodeURIComponent(docId)}/versions/${encodeURIComponent(versionId)}/download`;
}

/**
 * Hardened `getDocument` options: no `eval`/`new Function` (CSP has no
 * 'unsafe-eval' in production), no embedded PDF JavaScript, no XFA forms.
 * `isEvalSupported` is a no-op on pdf.js versions that removed eval entirely,
 * but is kept explicit so a downgrade cannot silently re-enable it.
 */
export const PDF_SECURITY_OPTIONS = {
  isEvalSupported: false,
  enableScripting: false,
  enableXfa: false,
} as const;

let workerPort: Worker | null = null;

/**
 * True when key events from this target must not trigger viewer shortcuts.
 * Typing in an `<input>`, `<textarea>`, `<select>` or a contenteditable
 * region (e.g. a future search box inside the viewer) never pages or zooms.
 */
export function isEditableTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { tagName?: unknown; isContentEditable?: unknown };
  return (
    el.isContentEditable === true ||
    (typeof el.tagName === "string" && ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName))
  );
}

type PdfJs = typeof import("pdfjs-dist");
type DocumentInitParams = Exclude<
  Parameters<PdfJs["getDocument"]>[0],
  string | URL | ArrayBuffer | ArrayBufferView | undefined
>;

async function loadPdfJs(): Promise<PdfJs> {
  const pdfjs = await import("pdfjs-dist");
  if (!workerPort && typeof Worker !== "undefined") {
    // Bundled same-origin module worker (`worker-src 'self'`).
    workerPort = new Worker(new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url), {
      type: "module",
    });
    pdfjs.GlobalWorkerOptions.workerPort = workerPort;
  }
  return pdfjs;
}

interface PdfCanvasViewerProps {
  docId: string;
  versionId: string;
  title: string;
  /** True when extraction found no text layer (e.g. a scanned PDF). */
  noTextLayer?: boolean;
}

export function PdfCanvasViewer({ docId, versionId, title, noTextLayer = false }: PdfCanvasViewerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [pageNumber, setPageNumber] = useState(1);
  const [scale, setScale] = useState(1);
  const [error, setError] = useState<string | null>(null);
  const [rendering, setRendering] = useState(false);

  const downloadHref = pdfDownloadUrl(docId, versionId);
  const pageCount = pdf?.numPages ?? 0;

  // Load: dynamic import on the client only, so SSR never touches pdf.js.
  useEffect(() => {
    let cancelled = false;
    // Aborts the in-flight fetch the moment this effect cleans up (unmount or
    // a docId/versionId change) instead of letting the download finish.
    const abort = new AbortController();
    let loadingTask: PDFDocumentLoadingTask | null = null;
    setPdf(null);
    setError(null);
    setPageNumber(1);

    (async () => {
      try {
        const pdfjs = await loadPdfJs();
        const res = await fetch(pdfInlineUrl(docId, versionId), {
          credentials: "same-origin",
          signal: abort.signal,
        });
        if (!res.ok) throw new Error(`Could not load the PDF (HTTP ${res.status}).`);
        const data = new Uint8Array(await res.arrayBuffer());
        if (cancelled) return;
        // A variable (not an inline literal) so options this pdf.js version
        // no longer types, like `isEvalSupported`, still pass through.
        const params: DocumentInitParams & typeof PDF_SECURITY_OPTIONS = {
          data,
          ...PDF_SECURITY_OPTIONS,
        };
        // pdf.js 6.x: `loadingTask.destroy()` tears down the loaded document
        // too (`PDFDocumentProxy` no longer has its own `destroy`).
        loadingTask = pdfjs.getDocument(params);
        const doc = await loadingTask.promise;
        if (cancelled) return; // cleanup already destroyed the loading task
        setPdf(doc);
      } catch (e) {
        const name = (e as { name?: string } | null)?.name;
        if (cancelled || name === "AbortError") return;
        setError(e instanceof Error ? e.message : "The PDF could not be rendered.");
      }
    })();

    return () => {
      cancelled = true;
      abort.abort();
      if (loadingTask) void loadingTask.destroy();
    };
  }, [docId, versionId]);

  // Render the current page whenever the document, page or zoom changes.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!pdf || !canvas) return;
    let cancelled = false;
    let task: RenderTask | null = null;
    setRendering(true);

    (async () => {
      try {
        const page = await pdf.getPage(pageNumber);
        if (cancelled) return;
        const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
        const viewport = page.getViewport({ scale: scale * dpr });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        canvas.style.width = `${Math.floor(viewport.width / dpr)}px`;
        canvas.style.height = `${Math.floor(viewport.height / dpr)}px`;
        task = page.render({ canvas, viewport });
        await task.promise;
      } catch (e) {
        const name = (e as { name?: string } | null)?.name;
        if (!cancelled && name !== "RenderingCancelledException") {
          setError(e instanceof Error ? e.message : "The page could not be rendered.");
        }
      } finally {
        if (!cancelled) setRendering(false);
      }
    })();

    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [pdf, pageNumber, scale]);

  const prev = useCallback(() => setPageNumber((n) => Math.max(1, n - 1)), []);
  const next = useCallback(
    () => setPageNumber((n) => Math.min(pageCount || 1, n + 1)),
    [pageCount]
  );
  const zoomIn = useCallback(() => setScale((s) => clampScale(s + SCALE_STEP)), []);
  const zoomOut = useCallback(() => setScale((s) => clampScale(s - SCALE_STEP)), []);
  const zoomReset = useCallback(() => setScale(1), []);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.target !== event.currentTarget) return; // let buttons handle their own keys
    if (isEditableTarget(event.target)) return; // never hijack typing
    switch (event.key) {
      case "ArrowLeft":
      case "PageUp":
        event.preventDefault();
        prev();
        break;
      case "ArrowRight":
      case "PageDown":
        event.preventDefault();
        next();
        break;
      case "+":
      case "=":
        event.preventDefault();
        zoomIn();
        break;
      case "-":
        event.preventDefault();
        zoomOut();
        break;
      case "0":
        event.preventDefault();
        zoomReset();
        break;
    }
  }

  const ready = pdf !== null && !error;

  return (
    <section aria-label={`PDF viewer: ${title}`} className="space-y-3">
      <div role="toolbar" aria-label="PDF controls" className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" onClick={prev} disabled={!ready || pageNumber <= 1}>
          Previous page
        </Button>
        <span aria-live="polite" className="min-w-[7rem] text-center text-sm tabular-nums">
          {ready ? `Page ${pageNumber} of ${pageCount}` : error ? "Viewer unavailable" : "Loading PDF…"}
        </span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={next}
          disabled={!ready || pageNumber >= pageCount}
        >
          Next page
        </Button>
        <span className="mx-2 h-5 w-px bg-border" aria-hidden="true" />
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={zoomOut}
          disabled={!ready || scale <= MIN_SCALE}
          aria-label="Zoom out"
        >
          −
        </Button>
        <span className="text-sm tabular-nums" aria-label="Zoom level">
          {Math.round(scale * 100)}%
        </span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={zoomIn}
          disabled={!ready || scale >= MAX_SCALE}
          aria-label="Zoom in"
        >
          +
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={zoomReset} disabled={!ready || scale === 1}>
          Reset zoom
        </Button>
        <a
          href={downloadHref}
          download
          className="ml-auto text-sm underline underline-offset-4 hover:text-foreground"
        >
          Download PDF
        </a>
      </div>

      {noTextLayer && (
        <p className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
          This PDF has no text layer (it may be a scan), so it is not full-text searchable. You can
          still view the pages here or <a href={downloadHref} download className="underline">download the original file</a>.
        </p>
      )}

      {error ? (
        <div role="alert" className="rounded-md border p-4 text-sm">
          <p>{error}</p>
          <p className="mt-2">
            <a href={downloadHref} download className="underline underline-offset-4">
              Download the original PDF
            </a>{" "}
            to open it in another viewer.
          </p>
        </div>
      ) : (
        <div
          role="grid"
          tabIndex={0}
          onKeyDown={onKeyDown}
          aria-label="PDF page. Use the arrow keys to change pages, plus and minus to zoom."
          aria-busy={rendering || !pdf}
          className="max-h-[80vh] overflow-auto rounded-md border bg-muted/30 p-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <canvas ref={canvasRef} className="mx-auto block bg-white shadow" />
        </div>
      )}
    </section>
  );
}
