import { Prisma, type PrismaClient } from "@prisma/client";
import { prisma as defaultPrisma } from "@/lib/db";

/**
 * Full-text search over vault text chunks using the STORED generated
 * `document_text_chunks.search_vector` (GIN-indexed). All user input is bound
 * as parameters through `Prisma.sql`; only fixed SQL fragments are inlined.
 */

export interface VaultSearchInput {
  query: string;
  userId?: string | null;
  userRole?: string | null;
  kind?: string;
  limit?: number;
  offset?: number;
}

export interface VaultSearchHit {
  documentId: string;
  versionId: string;
  title: string;
  kind: string;
  citation: string | null;
  pageNumber: number | null;
  /** HTML-escaped excerpt; matched terms are wrapped in `<mark>…</mark>`. */
  snippet: string;
  rank: number;
}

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

const MAX_QUERY_LENGTH = 500;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

// Private-use code points as highlight sentinels: they survive ts_headline,
// cannot collide with markup, and are replaced after HTML escaping.
const HL_START = "";
const HL_STOP = "";
const HEADLINE_OPTIONS =
  `StartSel=${HL_START}, StopSel=${HL_STOP}, MaxWords=35, MinWords=15, ` +
  `MaxFragments=2, FragmentDelimiter=" … "`;

/**
 * Visibility predicate for `archived_documents d`:
 * - anonymous (no user id): PUBLIC only
 * - READER (or unknown role): PUBLIC + own PRIVATE
 * - EDITOR: PUBLIC + INTERNAL + own PRIVATE
 * - ADMIN: everything
 */
export function visibilityFilter(
  userId: string | null | undefined,
  userRole: string | null | undefined
): Prisma.Sql {
  const uid = userId?.trim() || null;
  if (!uid) return Prisma.sql`d.visibility = 'PUBLIC'`;
  const role = (userRole ?? "").toUpperCase();
  if (role === "ADMIN") return Prisma.sql`TRUE`;
  if (role === "EDITOR") {
    return Prisma.sql`(d.visibility IN ('PUBLIC', 'INTERNAL') OR (d.visibility = 'PRIVATE' AND d.owner_id = ${uid}))`;
  }
  return Prisma.sql`(d.visibility = 'PUBLIC' OR (d.visibility = 'PRIVATE' AND d.owner_id = ${uid}))`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderSnippet(raw: string): string {
  return escapeHtml(raw)
    .split(HL_START).join("<mark>")
    .split(HL_STOP).join("</mark>");
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

interface RawHit {
  document_id: string;
  version_id: string;
  title: string;
  kind: string;
  citation: string | null;
  page_number: number | null;
  snippet: string;
  rank: number;
}

export async function searchVaultDocuments(
  input: VaultSearchInput,
  db: PrismaClient = defaultPrisma
): Promise<VaultSearchHit[]> {
  const query = (input.query ?? "")
    .replace(/[\u0000]/g, " ")
    .trim()
    .slice(0, MAX_QUERY_LENGTH);
  if (!query) return [];

  const limit = clampInt(input.limit, DEFAULT_LIMIT, 1, MAX_LIMIT);
  const offset = clampInt(input.offset, 0, 0, 10_000);

  let kindFilter = Prisma.empty;
  if (input.kind) {
    const kind = input.kind.toUpperCase();
    if (!(DOCUMENT_KINDS as readonly string[]).includes(kind)) return [];
    kindFilter = Prisma.sql`AND d.kind::text = ${kind}`;
  }

  // Search each document's current version (or, before one is recorded,
  // every version) so superseded text does not produce duplicate hits.
  const rows = await db.$queryRaw<RawHit[]>(Prisma.sql`
    SELECT d.id AS document_id,
           v.id AS version_id,
           d.title,
           d.kind::text AS kind,
           d.citation,
           c.page_number,
           ts_headline('english', c.content, q, ${HEADLINE_OPTIONS}) AS snippet,
           ts_rank(c.search_vector, q)::float8 AS rank
      FROM websearch_to_tsquery('english', ${query}) AS q,
           document_text_chunks c
      JOIN document_versions v ON v.id = c.version_id
      JOIN archived_documents d ON d.id = v.document_id
     WHERE c.search_vector @@ q
       AND (d.current_version_id IS NULL OR d.current_version_id = v.id)
       AND ${visibilityFilter(input.userId, input.userRole)}
       ${kindFilter}
     ORDER BY rank DESC, d.id ASC, c.chunk_index ASC
     LIMIT ${limit} OFFSET ${offset}
  `);

  return rows.map((r) => ({
    documentId: r.document_id,
    versionId: r.version_id,
    title: r.title,
    kind: r.kind,
    citation: r.citation,
    pageNumber: r.page_number === null ? null : Number(r.page_number),
    snippet: renderSnippet(r.snippet ?? ""),
    rank: Number(r.rank),
  }));
}
