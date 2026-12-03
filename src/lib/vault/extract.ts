import { Parser as HtmlParser } from "htmlparser2";
import { XMLParser } from "fast-xml-parser";

/**
 * Pure-JS text extraction for vault documents (no native binaries, no OCR).
 * Output is split into page-aware chunks of at most ~8 KB so each row's
 * generated `tsvector` stays far below Postgres's 1 MB limit and search hits
 * can point at a page.
 */

export interface ExtractedChunk {
  chunkIndex: number;
  pageNumber: number | null;
  content: string;
}

export interface ExtractionResult {
  status: "EXTRACTED" | "NO_TEXT_LAYER" | "FAILED";
  pageCount: number | null;
  wordCount: number;
  chunks: ExtractedChunk[];
}

/** Maximum UTF-8 bytes per chunk. */
export const MAX_CHUNK_BYTES = 8 * 1024;
/** Reject adversarial inputs before handing them to a parser. */
export const MAX_INPUT_BYTES = 32 * 1024 * 1024;
/** Cap pdf.js page walks so a crafted PDF cannot OOM Node. */
export const MAX_PDF_PAGES = 200;
/** Cap extracted Unicode scalar count across the whole document. */
export const MAX_EXTRACTED_CHARS = 2 * 1024 * 1024;
/** Cap XML tree walk so a nested bomb cannot overflow the stack. */
export const MAX_XML_DEPTH = 64;

const DOCX_MIME =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

interface PageText {
  pageNumber: number | null;
  text: string;
}

export async function extractDocumentText(
  data: Buffer,
  mimeType: string
): Promise<ExtractionResult> {
  if (data.byteLength > MAX_INPUT_BYTES) return failed();
  const mime = normalizeMime(mimeType, data);
  try {
    if (mime === "application/pdf") {
      const { pageCount, pages } = await extractPdf(data);
      const result = buildResult(pages, pageCount);
      if (result.wordCount === 0 && pageCount > 0) {
        return { status: "NO_TEXT_LAYER", pageCount, wordCount: 0, chunks: [] };
      }
      return result;
    }
    if (mime === DOCX_MIME) {
      const mammoth = await import("mammoth");
      const out = await mammoth.extractRawText({ buffer: data });
      return buildResult([{ pageNumber: null, text: out.value }], null);
    }
    if (mime === "text/html" || mime === "application/xhtml+xml") {
      return buildResult([{ pageNumber: null, text: htmlToText(decodeUtf8(data)) }], null);
    }
    if (isXmlMime(mime)) {
      return buildResult([{ pageNumber: null, text: xmlToText(decodeUtf8(data)) }], null);
    }
    if (mime.startsWith("text/") || mime === "application/json") {
      return buildResult([{ pageNumber: null, text: decodeUtf8(data) }], null);
    }
    return failed();
  } catch {
    return failed();
  }
}

function failed(): ExtractionResult {
  return { status: "FAILED", pageCount: null, wordCount: 0, chunks: [] };
}

function normalizeMime(mimeType: string, data: Buffer): string {
  const mime = (mimeType || "").split(";")[0].trim().toLowerCase();
  // Trust the magic bytes for PDFs served as octet-stream.
  if (data.subarray(0, 5).toString("latin1") === "%PDF-") return "application/pdf";
  if (mime === "text/markdown" || mime === "text/x-markdown") return "text/plain";
  return mime;
}

function isXmlMime(mime: string): boolean {
  return mime === "application/xml" || mime === "text/xml" || mime.endsWith("+xml");
}

function decodeUtf8(data: Buffer): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(data).replace(/^﻿/, "");
}

// ---------------------------------------------------------------------------
// Format readers
// ---------------------------------------------------------------------------

async function extractPdf(data: Buffer): Promise<{ pageCount: number; pages: PageText[] }> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  // pdf.js transfers/detaches the buffer it is given, so hand it a copy.
  const pdfInit = {
    data: new Uint8Array(data),
    disableFontFace: true,
    useSystemFonts: false,
    isEvalSupported: false,
    verbosity: 0,
    maxImageSize: 1,
  };
  const task = pdfjs.getDocument(pdfInit as Parameters<typeof pdfjs.getDocument>[0]);
  const doc = await task.promise;
  try {
    const pages: PageText[] = [];
    const pageLimit = Math.min(doc.numPages, MAX_PDF_PAGES);
    for (let i = 1; i <= pageLimit; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      let text = "";
      for (const item of content.items) {
        if (!("str" in item)) continue;
        text += item.str;
        if (item.hasEOL) text += "\n";
        else if (item.str && !/\s$/.test(item.str)) text += " ";
      }
      pages.push({ pageNumber: i, text });
      page.cleanup();
    }
    return { pageCount: doc.numPages, pages };
  } finally {
    // pdf.js v6 tears documents down through the loading task.
    await task.destroy();
  }
}

const HTML_SKIP = new Set(["script", "style", "noscript", "template", "head", "svg", "math"]);
const HTML_BLOCK = new Set([
  "address", "article", "aside", "blockquote", "br", "dd", "div", "dl", "dt",
  "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6",
  "header", "hr", "li", "main", "nav", "ol", "p", "pre", "section", "table",
  "tbody", "td", "tfoot", "th", "thead", "title", "tr", "ul",
]);

export function htmlToText(html: string): string {
  let out = "";
  let skipDepth = 0;
  const push = (s: string) => {
    if (!s || out.length >= MAX_EXTRACTED_CHARS) return;
    const room = MAX_EXTRACTED_CHARS - out.length;
    if (s.length <= room) {
      out += s;
      return;
    }
    let end = room;
    // Never cut between a surrogate pair: a lone surrogate encodes as
    // U+FFFD and would corrupt the stored text.
    const before = s.charCodeAt(end - 1);
    if (before >= 0xd800 && before <= 0xdbff) end -= 1;
    out += s.slice(0, end);
  };
  const parser = new HtmlParser(
    {
      onopentag(name) {
        if (HTML_SKIP.has(name)) skipDepth++;
        else if (skipDepth === 0 && HTML_BLOCK.has(name)) push("\n");
      },
      ontext(text) {
        if (skipDepth === 0) push(text);
      },
      onclosetag(name) {
        if (HTML_SKIP.has(name)) skipDepth = Math.max(0, skipDepth - 1);
        else if (skipDepth === 0 && HTML_BLOCK.has(name)) push("\n");
      },
    },
    { decodeEntities: true, lowerCaseTags: true }
  );
  parser.write(html);
  parser.end();
  return out;
}

/** The five XML predefined entities; custom/DTD entities stay unexpanded. */
function decodeXmlPredefined(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/**
 * Document-order text of any XML (including Congress USLM bill/code XML).
 * Each element boundary becomes a line break so `<num>`, `<heading>` and
 * `<content>` do not run together.
 */
export function xmlToText(xml: string): string {
  const parser = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: true,
    ignoreDeclaration: true,
    ignorePiTags: true,
    removeNSPrefix: true,
    trimValues: false,
    parseTagValue: false,
    // Disable DTD / default-entity expansion (XXE and billion-laughs).
    processEntities: false,
    htmlEntities: false,
    textNodeName: "#text",
    commentPropName: "#comment",
  });
  const tree = parser.parse(xml) as unknown;
  const parts: string[] = [];
  const BLOCKISH = /^(p|num|heading|subheading|content|chapeau|continuation|section|subsection|paragraph|subparagraph|clause|subclause|item|title|chapter|part|level|note|quotedContent|longTitle|officialTitle|docTitle|enactingFormula|toc|tocItem|li|tr|td|th)$/i;

  const walk = (node: unknown, depth: number): void => {
    if (depth > MAX_XML_DEPTH) return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child, depth);
      return;
    }
    if (node === null || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key === ":@" || key === "#comment") continue;
      if (key === "#text") {
        parts.push(decodeXmlPredefined(String(value)));
        continue;
      }
      const block = BLOCKISH.test(key);
      if (block) parts.push("\n");
      else parts.push(" ");
      walk(value, depth + 1);
      if (block) parts.push("\n");
      else parts.push(" ");
    }
  };
  walk(tree, 0);
  return parts.join("");
}

// ---------------------------------------------------------------------------
// Normalisation + chunking
// ---------------------------------------------------------------------------

/**
 * Remove NUL (Postgres TEXT rejects it) and other C0/C1 control characters
 * except tab/newline, collapse runs of spaces, and keep at most one blank line.
 */
export function normalizeText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, " ")
    .replace(/[ \t\f\v ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function utf8Len(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

/** Split text into pieces of at most `maxBytes` UTF-8 bytes on whitespace. */
export function splitIntoChunks(text: string, maxBytes: number = MAX_CHUNK_BYTES): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > 0) {
    if (utf8Len(rest) <= maxBytes) {
      out.push(rest);
      break;
    }
    // Largest char prefix within the byte budget (each char ≤ 3 bytes per
    // UTF-16 unit, so binary search between maxBytes/3 and maxBytes).
    let lo = Math.max(1, Math.floor(maxBytes / 3));
    let hi = Math.min(rest.length, maxBytes);
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (utf8Len(rest.slice(0, mid)) <= maxBytes) lo = mid;
      else hi = mid - 1;
    }
    let cut = lo;
    // Never split a surrogate pair: if `cut` points at a low surrogate,
    // move it back to before the high surrogate.
    if (cut > 0 && cut < rest.length) {
      const atCut = rest.charCodeAt(cut);
      const before = rest.charCodeAt(cut - 1);
      if (atCut >= 0xdc00 && atCut <= 0xdfff && before >= 0xd800 && before <= 0xdbff) {
        cut -= 1;
      }
    }
    if (cut <= 0) {
      // A single code point exceeds the budget; take it anyway to make progress.
      const lead = rest.charCodeAt(0);
      cut = lead >= 0xd800 && lead <= 0xdbff && rest.length > 1 ? 2 : 1;
    }
    // Prefer a paragraph, then line, then sentence, then word boundary in the
    // back half of the window.
    const window = rest.slice(0, cut);
    const floor = Math.floor(cut / 2);
    for (const sep of ["\n\n", "\n", ". ", " "]) {
      const at = window.lastIndexOf(sep);
      if (at >= floor) {
        cut = at + sep.length;
        break;
      }
    }
    const piece = rest.slice(0, cut).trim();
    if (piece) out.push(piece);
    rest = rest.slice(cut).replace(/^\s+/, "");
  }
  return out;
}

function countWords(text: string): number {
  const m = text.match(/\S+/g);
  return m ? m.length : 0;
}

function clipAtCharBudget(text: string, remaining: number): string {
  if (text.length <= remaining) return text;
  let cut = remaining;
  const code = text.charCodeAt(cut);
  if (code >= 0xdc00 && code <= 0xdfff && cut > 0) cut -= 1;
  return text.slice(0, cut);
}

function buildResult(pages: PageText[], pageCount: number | null): ExtractionResult {
  const chunks: ExtractedChunk[] = [];
  let wordCount = 0;
  let remaining = MAX_EXTRACTED_CHARS;
  for (const page of pages) {
    if (remaining <= 0) break;
    const text = clipAtCharBudget(normalizeText(page.text), remaining);
    if (!text) continue;
    remaining -= text.length;
    wordCount += countWords(text);
    for (const content of splitIntoChunks(text)) {
      chunks.push({ chunkIndex: chunks.length, pageNumber: page.pageNumber, content });
    }
  }
  return { status: "EXTRACTED", pageCount, wordCount, chunks };
}
