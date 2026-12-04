/**
 * Bulk-file helpers: an RFC 4180 CSV/TSV parser that keeps every cell as a
 * string (so FIPS / LEAID / UNITID leading zeros survive), code padding for
 * files that went through a spreadsheet, and a hashed download built on the
 * SSRF-safe fetcher.
 */
import { createHash } from "node:crypto";
import {
  DEFAULT_MAX_BYTES,
  readSafeFetchBuffer,
  safeFetch,
  type SafeFetchOptions,
} from "@/lib/net/safe-fetch";

export interface ParseDelimitedOptions {
  /** Defaults to auto-detect from the first line (tab if it has more tabs). */
  delimiter?: "," | "\t" | "|";
  /** Number of leading rows to skip before the header row. */
  skipRows?: number;
}

/** Parse delimited text into rows of raw string cells. */
export function parseDelimitedRows(
  text: string,
  options: ParseDelimitedOptions = {}
): string[][] {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (!src) return [];
  const firstLineEnd = src.search(/\r?\n/);
  const firstLine = firstLineEnd === -1 ? src : src.slice(0, firstLineEnd);
  const delimiter =
    options.delimiter ??
    ((firstLine.match(/\t/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? "\t" : ",");

  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      cell += ch;
      i++;
      continue;
    }
    if (ch === '"' && cell === "") {
      inQuotes = true;
      i++;
      continue;
    }
    if (ch === delimiter) {
      row.push(cell);
      cell = "";
      i++;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i += ch === "\r" && src[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    cell += ch;
    i++;
  }
  if (inQuotes) throw new Error("Unterminated quoted field in delimited input");
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  const skip = options.skipRows ?? 0;
  if (!Number.isInteger(skip) || skip < 0) {
    throw new RangeError(`skipRows must be a non-negative integer (got ${skip})`);
  }
  // Drop fully blank lines first so they never consume skipRows budget
  // (a stray leading blank line must not shift the header row).
  return rows.filter((r) => !(r.length === 1 && r[0] === "")).slice(skip);
}

/**
 * Parse delimited text with a header row into records. Header names are
 * trimmed; duplicate headers throw (they would silently shadow each other).
 */
export function parseDelimitedRecords(
  text: string,
  options: ParseDelimitedOptions = {}
): Record<string, string>[] {
  const rows = parseDelimitedRows(text, options);
  if (rows.length === 0) return [];
  const header = rows[0].map((h) => h.trim());
  const seen = new Set<string>();
  for (const h of header) {
    if (h && seen.has(h)) throw new Error(`Duplicate column header "${h}"`);
    seen.add(h);
  }
  return rows.slice(1).map((r) => {
    const rec: Record<string, string> = {};
    header.forEach((h, idx) => {
      if (h) rec[h] = r[idx] ?? "";
    });
    return rec;
  });
}

/**
 * Left-pad an all-digit code to `width` (e.g. "6037" → "06037"). Non-digit
 * input is returned trimmed and unchanged; over-long codes throw.
 */
export function padCode(raw: string | number, width: number): string {
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return s;
  if (s.length > width) throw new Error(`Code "${s}" is longer than ${width} digits`);
  return s.padStart(width, "0");
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export interface DatasetDownload {
  buffer: Buffer;
  text: string;
  contentSha256: string;
  finalUrl: string;
  status: number;
}

/**
 * Download a dataset file through `safeFetch` (SSRF policy, host allowlist,
 * size cap) and compute its SHA-256. Non-2xx responses throw.
 */
export async function safeFetchDataset(
  url: string,
  options: SafeFetchOptions = {}
): Promise<DatasetDownload> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const res = await safeFetch(url, { ...options, maxBytes });
  if (res.status < 200 || res.status >= 300) {
    await res.body.cancel().catch(() => undefined);
    throw new Error(`Dataset request failed with status ${res.status}`);
  }
  const buffer = await readSafeFetchBuffer(res, maxBytes);
  return {
    buffer,
    text: buffer.toString("utf8"),
    contentSha256: sha256Hex(buffer),
    finalUrl: res.finalUrl,
    status: res.status,
  };
}

/** Text source for an adapter: inline fixture text or a URL to download. */
export type TextSource =
  | { kind: "text"; text: string; sourceUrl?: string }
  | { kind: "url"; url: string; fetchOptions?: SafeFetchOptions };

export interface ResolvedText {
  text: string;
  contentSha256: string;
  sourceUrl: string | null;
}

export async function resolveTextSource(source: TextSource): Promise<ResolvedText> {
  if (source.kind === "text") {
    return {
      text: source.text,
      contentSha256: sha256Hex(source.text),
      sourceUrl: source.sourceUrl ?? null,
    };
  }
  const dl = await safeFetchDataset(source.url, source.fetchOptions);
  return { text: dl.text, contentSha256: dl.contentSha256, sourceUrl: dl.finalUrl };
}
