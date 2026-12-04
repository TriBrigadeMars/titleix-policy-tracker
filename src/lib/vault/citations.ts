/**
 * Citation formatters for vault documents: a Bluebook-style plain-text cite,
 * BibTeX, and CSL-JSON (for Zotero / Pandoc / citeproc).
 *
 * Dates are rendered from UTC components so output is deterministic across
 * time zones.
 */

export interface CitationInput {
  id: string;
  title: string;
  kind: string;
  citation?: string | null;
  source?: string | null;
  sourceUrl?: string | null;
  publishedAt?: Date | string | null;
  retrievedAt?: Date | string | null;
}

export interface CslDate {
  "date-parts": [number[]];
}

export interface CslItem {
  id: string;
  type: string;
  title: string;
  publisher?: string;
  URL?: string;
  issued?: CslDate;
  accessed?: CslDate;
  note?: string;
  number?: string;
}

const BLUEBOOK_MONTHS = [
  "Jan.", "Feb.", "Mar.", "Apr.", "May", "June",
  "July", "Aug.", "Sept.", "Oct.", "Nov.", "Dec.",
];

function toDate(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined || value === "") return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function clean(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function dateParts(d: Date): CslDate {
  return { "date-parts": [[d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()]] };
}

/**
 * Bluebook-style citation (Rule 18 internet sources), e.g.
 * `Title IX Rule, 89 Fed. Reg. 33474 (Apr. 29, 2024), https://… (last visited Dec. 3, 2026).`
 */
export function formatBluebook(doc: CitationInput): string {
  const title = clean(doc.title) || "Untitled document";
  const cite = clean(doc.citation);
  const source = clean(doc.source);
  const url = clean(doc.sourceUrl);
  const published = toDate(doc.publishedAt);
  const retrieved = toDate(doc.retrievedAt);

  let out = title;
  if (cite) out += `, ${cite}`;

  const paren: string[] = [];
  if (source && !cite.includes(source)) paren.push(source);
  if (published) {
    paren.push(
      `${BLUEBOOK_MONTHS[published.getUTCMonth()]} ${published.getUTCDate()}, ${published.getUTCFullYear()}`
    );
  }
  if (paren.length) out += ` (${paren.join(" ")})`;
  if (url) out += `, ${url}`;
  if (retrieved) {
    out += ` (last visited ${BLUEBOOK_MONTHS[retrieved.getUTCMonth()]} ${retrieved.getUTCDate()}, ${retrieved.getUTCFullYear()})`;
  }
  return `${out}.`;
}

/** Escape TeX specials so field values cannot break out of their braces. */
export function escapeBibtex(value: string): string {
  return value.replace(/[\\{}%&$#_^~]/g, (c) => {
    switch (c) {
      case "\\": return "\\textbackslash{}";
      case "^": return "\\textasciicircum{}";
      case "~": return "\\textasciitilde{}";
      default: return `\\${c}`;
    }
  });
}

/** URLs go inside `\url{}`/`url = {}` verbatim, but braces must stay balanced. */
function escapeBibtexUrl(value: string): string {
  return value.replace(/[{}\\\s]/g, (c) => encodeURIComponent(c));
}

export function bibtexKey(doc: CitationInput): string {
  const id = doc.id.replace(/[^A-Za-z0-9_-]/g, "");
  return `vault-${id || "doc"}`;
}

export function formatBibtex(doc: CitationInput): string {
  const isReport = doc.kind === "REPORT" || doc.kind === "FISCAL_NOTE";
  const type = isReport ? "techreport" : "misc";
  const fields: Array<[string, string]> = [];
  const title = clean(doc.title) || "Untitled document";
  // Double braces preserve capitalisation of proper nouns ("Title IX").
  fields.push(["title", `{${escapeBibtex(title)}}`]);
  const source = clean(doc.source);
  if (source) fields.push([isReport ? "institution" : "organization", escapeBibtex(source)]);
  const published = toDate(doc.publishedAt);
  if (published) {
    fields.push(["year", String(published.getUTCFullYear())]);
    fields.push(["month", String(published.getUTCMonth() + 1)]);
    fields.push(["date", isoDay(published)]);
  }
  const cite = clean(doc.citation);
  if (cite) fields.push(["note", escapeBibtex(cite)]);
  const url = clean(doc.sourceUrl);
  if (url) {
    fields.push(["url", escapeBibtexUrl(url)]);
    fields.push(["howpublished", `\\url{${escapeBibtexUrl(url)}}`]);
  }
  const retrieved = toDate(doc.retrievedAt);
  if (retrieved) fields.push(["urldate", isoDay(retrieved)]);
  fields.push(["keywords", escapeBibtex(doc.kind)]);

  const body = fields.map(([k, v]) => `  ${k} = {${v}}`).join(",\n");
  return `@${type}{${bibtexKey(doc)},\n${body}\n}\n`;
}

const CSL_TYPES: Record<string, string> = {
  BILL_TEXT: "bill",
  STATUTE: "legislation",
  REGULATION: "regulation",
  GUIDANCE: "document",
  COURT_FILING: "legal_case",
  FISCAL_NOTE: "report",
  REPORT: "report",
  OTHER: "document",
};

export function formatCslJson(doc: CitationInput): CslItem {
  const item: CslItem = {
    id: doc.id,
    type: CSL_TYPES[doc.kind] ?? "document",
    title: clean(doc.title) || "Untitled document",
  };
  const source = clean(doc.source);
  if (source) item.publisher = source;
  const url = clean(doc.sourceUrl);
  if (url) item.URL = url;
  const published = toDate(doc.publishedAt);
  if (published) item.issued = dateParts(published);
  const retrieved = toDate(doc.retrievedAt);
  if (retrieved) item.accessed = dateParts(retrieved);
  const cite = clean(doc.citation);
  if (cite) {
    item.note = cite;
    item.number = cite;
  }
  return item;
}
