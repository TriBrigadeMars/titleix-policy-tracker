/**
 * Manual capture of an arbitrary URL (OCR resolutions, Dear Colleague
 * letters, ...). The host must be allowed by `FetchHostPolicy`; the bytes are
 * size-capped and magic-byte sniffed; the provenance recorded is immutable.
 */
import {
  FetcherError,
  defaultFetcherDeps,
  downloadFile,
  type DocumentKind,
  type FetchOptions,
  type UpstreamFetchResult,
} from "./types";

export interface UrlCaptureOptions extends FetchOptions {
  title?: string;
  kind?: DocumentKind;
}

export function normalizeCaptureUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new FetcherError("INVALID_URL", "URL could not be parsed", 400);
  }
  if (url.protocol !== "https:") {
    throw new FetcherError("INVALID_URL", "Only https:// URLs can be captured", 400);
  }
  url.hash = "";
  return url.href;
}

function titleFromUrl(href: string): string {
  const url = new URL(href);
  const last = url.pathname.split("/").filter(Boolean).pop();
  return last ? `${url.hostname} — ${decodeURIComponent(last)}` : url.hostname;
}

export async function captureUrl(
  input: string,
  options: UrlCaptureOptions = {}
): Promise<UpstreamFetchResult> {
  const deps = defaultFetcherDeps(options.deps);
  const href = normalizeCaptureUrl(input);
  const kind = options.kind ?? "OTHER";
  const file = await downloadFile(deps, href, { kind, source: "URL capture" });
  // An ETag is the best upstream-declared identity a plain URL offers.
  file.upstreamHash = file.etag;

  if (
    options.existingUpstreamHash &&
    (options.existingUpstreamHash === file.etag || options.existingUpstreamHash === file.sha256)
  ) {
    return {
      source: "url",
      sourceId: href,
      skipped: true,
      skipReason: "unchanged",
      title: options.title ?? titleFromUrl(href),
      kind,
      citation: null,
      publishedAt: null,
      upstreamHash: file.upstreamHash,
      files: [],
      metadata: { finalUrl: file.finalUrl },
    };
  }

  return {
    source: "url",
    sourceId: href,
    skipped: false,
    title: options.title?.trim() || titleFromUrl(file.finalUrl),
    kind,
    citation: null,
    publishedAt: null,
    upstreamHash: file.upstreamHash,
    files: [file],
    metadata: { finalUrl: file.finalUrl, redirected: file.finalUrl !== file.requestUrl },
  };
}
