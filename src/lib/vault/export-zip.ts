import * as crypto from "node:crypto";
import { strToU8, zipSync, type Zippable } from "fflate";
import {
  formatBibtex,
  formatBluebook,
  formatCslJson,
  type CitationInput,
} from "./citations";

/**
 * Research-packet export: the selected document versions plus manifests,
 * citations and a `SHA256SUMS` file covering every other entry in the ZIP.
 */

export interface ZipExportEntry {
  document: CitationInput;
  versionNumber: number;
  sha256: string;
  filename: string;
  content: Buffer;
}

export interface ResearchPacketOptions {
  /** Timestamp recorded in manifest.json and as ZIP entry mtimes. */
  generatedAt?: Date;
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const MAX_FILENAME_LENGTH = 120;

/**
 * Reduce an untrusted filename to a single safe path segment: no directory
 * parts, no control or Windows-reserved characters, no leading dots, no
 * reserved device names, bounded length.
 */
export function sanitizeFilename(name: string): string {
  const base = (name ?? "").split(/[\\/]/).pop() ?? "";
  let out = base
    .normalize("NFC")
    .replace(/[\u0000-\u001F\u007F<>:"|?*]/g, "_")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+/, "")
    .replace(/[.\s]+$/, "");
  const dot = out.lastIndexOf(".");
  let stem = dot > 0 ? out.slice(0, dot) : out;
  let ext = dot > 0 ? out.slice(dot) : "";
  // Windows resolves device names up to the FIRST dot too ("NUL.tar.gz",
  // "CON.txt.bak"), so check both the full stem and that first segment.
  const firstDot = out.indexOf(".");
  const firstSeg = firstDot > 0 ? out.slice(0, firstDot) : "";
  if (WINDOWS_RESERVED.test(stem) || (firstSeg !== "" && WINDOWS_RESERVED.test(firstSeg))) {
    stem = `_${stem}`;
  }
  if (ext.length > 16) ext = "";
  stem = stem.slice(0, MAX_FILENAME_LENGTH - ext.length);
  out = `${stem}${ext}`;
  return out && stem ? out : "document";
}

function uniqueName(name: string, used: Set<string>): string {
  let candidate = name;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  // Case-insensitive on both sides: filesystems that extract the ZIP on
  // Windows/macOS treat "Rule.pdf" and "rule.pdf" as the same file.
  for (let i = 2; used.has(candidate.toLowerCase()); i++) {
    candidate = `${stem}-${i}${ext}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

/** Quote a CSV cell and neutralise spreadsheet formula injection. */
export function csvCell(value: unknown): string {
  let s = value === null || value === undefined ? "" : String(value);
  // Excel also treats leading whitespace before `= + - @` as a formula, and
  // some spreadsheets honour `|` / tab / CR as formula prefixes.
  const trimmed = s.replace(/^[\s\u00a0]+/, "");
  if (/^[=+\-@\t\r|]/.test(s) || /^[=+\-@|]/.test(trimmed)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

function isoOrNull(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined || value === "") return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function sha256Hex(data: Uint8Array): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function buildResearchPacketZip(
  entries: ZipExportEntry[],
  options: ResearchPacketOptions = {}
): Uint8Array {
  const generatedAt = options.generatedAt ?? new Date();
  const used = new Set<string>();
  const files: Array<{ path: string; data: Uint8Array }> = [];

  const manifestEntries = entries.map((entry) => {
    const actual = sha256Hex(entry.content);
    if (actual !== entry.sha256.toLowerCase()) {
      throw new Error(
        `Content for document ${entry.document.id} v${entry.versionNumber} does not match its recorded SHA-256`
      );
    }
    const name = uniqueName(sanitizeFilename(entry.filename), used);
    const filePath = `files/${name}`;
    files.push({ path: filePath, data: new Uint8Array(entry.content) });
    const doc = entry.document;
    return {
      documentId: doc.id,
      title: doc.title,
      kind: doc.kind,
      citation: doc.citation ?? null,
      source: doc.source ?? null,
      sourceUrl: doc.sourceUrl ?? null,
      publishedAt: isoOrNull(doc.publishedAt),
      retrievedAt: isoOrNull(doc.retrievedAt),
      versionNumber: entry.versionNumber,
      sha256: actual,
      sizeBytes: entry.content.byteLength,
      path: filePath,
      bluebook: formatBluebook(doc),
    };
  });

  const manifest = {
    format: "titleix-policy-tracker/research-packet",
    version: 1,
    generatedAt: generatedAt.toISOString(),
    documentCount: manifestEntries.length,
    documents: manifestEntries,
  };

  const csvColumns = [
    "documentId", "title", "kind", "citation", "source", "sourceUrl",
    "publishedAt", "retrievedAt", "versionNumber", "sha256", "sizeBytes", "path",
  ] as const;
  const csv = [
    csvColumns.map(csvCell).join(","),
    ...manifestEntries.map((m) => csvColumns.map((c) => csvCell(m[c])).join(",")),
  ].join("\r\n") + "\r\n";

  const bib = entries.map((e) => formatBibtex(e.document)).join("\n");
  const csl = entries.map((e) => formatCslJson(e.document));

  files.unshift(
    { path: "manifest.json", data: strToU8(JSON.stringify(manifest, null, 2) + "\n") },
    { path: "manifest.csv", data: strToU8(csv) },
    { path: "citations.bib", data: strToU8(bib) },
    { path: "citations.csl.json", data: strToU8(JSON.stringify(csl, null, 2) + "\n") }
  );

  const sums = files.map((f) => `${sha256Hex(f.data)}  ${f.path}`).join("\n") + "\n";
  files.push({ path: "SHA256SUMS", data: strToU8(sums) });

  // ZIP timestamps cannot precede 1980.
  const mtime = generatedAt.getTime() < Date.UTC(1980, 0, 2) ? new Date(Date.UTC(1980, 0, 2)) : generatedAt;
  const zippable: Zippable = {};
  for (const f of files) zippable[f.path] = [f.data, { mtime }];
  return zipSync(zippable, { level: 6 });
}
