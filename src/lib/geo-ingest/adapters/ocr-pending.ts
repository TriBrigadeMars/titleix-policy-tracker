/**
 * ED OCR pending-investigations list, as a frozen snapshot (the public list
 * stopped updating; the manifest's frozenAt is 2025-01-14). Counts open
 * investigations per state, overall and by basis of discrimination.
 *
 * Input is either the saved HTML table or already-extracted rows.
 */
import manifestJson from "../../../../datasets/ocr-pending.json";
import { resolveTextSource, sha256Hex, type TextSource } from "../bulk";
import { parseGeoManifest } from "../manifest";
import type { GeoAdapter, GeoAdapterPayload, GeoObservationInput } from "../types";
import { geoUnitId, lookupState, STATES, UnitSet } from "./common";

export const OCR_PENDING_MANIFEST = parseGeoManifest(manifestJson, "datasets/ocr-pending.json");

export interface OcrPendingRow {
  state: string;
  institution: string;
  /** Free text, may list several bases ("Sex; Disability"). */
  discriminationType: string;
  openedAt?: string | null;
}

const BASES: ReadonlyArray<{ code: string; re: RegExp }> = [
  { code: "open_investigations_sex", re: /\bsex\b|title\s*ix|gender/i },
  {
    code: "open_investigations_race_national_origin",
    re: /\brace\b|color|national\s*origin|title\s*vi\b|shared\s*ancestry/i,
  },
  { code: "open_investigations_disability", re: /disabilit|\b504\b|title\s*ii\b/i },
];

export const MAX_OCR_HTML_CHARS = 8 * 1024 * 1024;

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]{1,6});/g, (_, h: string) => {
      const cp = Number.parseInt(h, 16);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d{1,7});/g, (_, d: string) => {
      const cp = Number(d);
      return Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    });
}

function stripTagsLinear(html: string): string {
  let out = "";
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);
    const gt = html.indexOf(">", lt + 1);
    if (gt === -1) break;
    out += " ";
    i = gt + 1;
  }
  return out;
}

function cellText(html: string): string {
  return decodeEntities(stripTagsLinear(html)).replace(/\s+/g, " ").trim();
}

function isTagBoundary(ch: string | undefined): boolean {
  return ch === undefined || ch === ">" || ch === "/" || /\s/.test(ch);
}

/** Next `<tag ...>` from `from`, or null. Unclosed remainder is treated as end-of-input. */
function findOpenTag(
  html: string,
  lower: string,
  from: number,
  tag: string
): { start: number; end: number } | null {
  const needle = `<${tag}`;
  let i = from;
  while (i < html.length) {
    const at = lower.indexOf(needle, i);
    if (at < 0) return null;
    if (!isTagBoundary(html[at + needle.length])) {
      i = at + needle.length;
      continue;
    }
    const gt = html.indexOf(">", at + needle.length);
    if (gt < 0) return null;
    return { start: at, end: gt + 1 };
  }
  return null;
}

function findCloseTag(html: string, lower: string, from: number, tag: string): number {
  const needle = `</${tag}`;
  let i = from;
  while (i < html.length) {
    const at = lower.indexOf(needle, i);
    if (at < 0) return -1;
    if (!isTagBoundary(html[at + needle.length])) {
      i = at + needle.length;
      continue;
    }
    const gt = html.indexOf(">", at + needle.length);
    if (gt < 0) return -1;
    return at;
  }
  return -1;
}

function parseRowCells(inner: string): string[] {
  const lower = inner.toLowerCase();
  const cells: string[] = [];
  let i = 0;
  while (i < inner.length) {
    const td = findOpenTag(inner, lower, i, "td");
    const th = findOpenTag(inner, lower, i, "th");
    const open =
      td && th ? (td.start <= th.start ? { ...td, tag: "td" } : { ...th, tag: "th" }) : td ? { ...td, tag: "td" } : th ? { ...th, tag: "th" } : null;
    if (!open) break;
    const closeAt = findCloseTag(inner, lower, open.end, open.tag);
    if (closeAt < 0) break;
    cells.push(cellText(inner.slice(open.end, closeAt)));
    i = closeAt + 1;
  }
  return cells;
}

function parseTableRows(html: string): string[][] {
  const lower = html.toLowerCase();
  const rows: string[][] = [];
  let i = 0;
  while (i < html.length) {
    const open = findOpenTag(html, lower, i, "tr");
    if (!open) break;
    const closeAt = findCloseTag(html, lower, open.end, "tr");
    if (closeAt < 0) break;
    rows.push(parseRowCells(html.slice(open.end, closeAt)));
    i = closeAt + 5;
  }
  return rows;
}

/** Extract rows from the first HTML table whose header names state, institution and type. */
export function parseOcrPendingHtml(html: string): OcrPendingRow[] {
  if (html.length > MAX_OCR_HTML_CHARS) {
    throw new Error(`OCR pending HTML exceeds ${MAX_OCR_HTML_CHARS} characters`);
  }
  const rows = parseTableRows(html);
  const headerIdx = rows.findIndex(
    (r) => r.some((c) => /state/i.test(c)) && r.some((c) => /institution|recipient/i.test(c))
  );
  if (headerIdx === -1) throw new Error("OCR pending table header not found");
  const header = rows[headerIdx];
  const col = (re: RegExp) => header.findIndex((c) => re.test(c));
  const iState = col(/state/i);
  const iInst = col(/institution|recipient/i);
  const iType = col(/type|basis|discrimination/i);
  const iOpened = col(/date|opened|start/i);
  if (iType === -1) throw new Error("OCR pending table has no discrimination-type column");
  return rows
    .slice(headerIdx + 1)
    .filter((r) => r.length > Math.max(iState, iInst, iType))
    .map((r) => ({
      state: r[iState],
      institution: r[iInst],
      discriminationType: r[iType],
      openedAt: iOpened >= 0 ? r[iOpened] || null : null,
    }));
}

export interface OcrPendingParseOptions {
  /**
   * Also emit 0 for every state absent from the snapshot. Only correct when
   * the snapshot is the complete national list. Default false.
   */
  zeroFillStates?: boolean;
}

export function aggregateOcrPending(
  rows: readonly OcrPendingRow[],
  options: OcrPendingParseOptions = {}
): GeoAdapterPayload {
  const counts = new Map<string, Map<string, number>>();
  let dropped = 0;
  for (const row of rows) {
    const state = lookupState(row.state);
    if (!state) {
      dropped++;
      continue;
    }
    const c = counts.get(state.fips) ?? new Map<string, number>();
    c.set("open_investigations_total", (c.get("open_investigations_total") ?? 0) + 1);
    for (const b of BASES) {
      if (b.re.test(row.discriminationType)) c.set(b.code, (c.get(b.code) ?? 0) + 1);
    }
    counts.set(state.fips, c);
  }
  if (options.zeroFillStates) {
    for (const [fips] of STATES) if (!counts.has(fips)) counts.set(fips, new Map());
  }

  const units = new UnitSet();
  const observations: GeoObservationInput[] = [];
  const codes = OCR_PENDING_MANIFEST.metrics.map((m) => m.code);
  for (const [fips, c] of counts) {
    units.addState(lookupState(fips)!);
    for (const code of codes) {
      observations.push({
        metricCode: code,
        geoUnitId: geoUnitId("STATE", fips),
        value: c.get(code) ?? 0,
        suppression: "NONE",
        periodEnd: 2025,
        footnote: "Frozen snapshot of 2025-01-14",
      });
    }
  }
  return { units: units.list(), observations, dropped };
}

export type OcrPendingSource =
  | { kind: "rows"; rows: readonly OcrPendingRow[] }
  | { kind: "html"; source: TextSource };

export function createOcrPendingAdapter(
  options: { source: OcrPendingSource } & OcrPendingParseOptions
): GeoAdapter {
  return {
    manifest: OCR_PENDING_MANIFEST,
    async load() {
      if (options.source.kind === "rows") {
        if (options.source.rows.length === 0) throw new Error("No OCR pending rows supplied");
        return {
          ...aggregateOcrPending(options.source.rows, options),
          release: { contentSha256: sha256Hex(JSON.stringify(options.source.rows)) },
        };
      }
      const { text, contentSha256, sourceUrl } = await resolveTextSource(options.source.source);
      const rows = parseOcrPendingHtml(text);
      if (rows.length === 0) throw new Error("No OCR pending rows supplied");
      return { ...aggregateOcrPending(rows, options), release: { contentSha256, sourceUrl } };
    },
  };
}
