import { NextResponse } from "next/server";
import { z } from "zod";

import { requireUser, type SessionUser } from "@/lib/auth-guards";
import { prisma } from "@/lib/db";
import { hasRole } from "@/lib/roles";
import { formatIssues } from "@/lib/validation";
import { searchVaultDocuments } from "@/lib/vault/search";
import {
  DOCUMENT_KINDS,
  MAX_DOCUMENT_BYTES,
  archiveFetchedFile,
  captureUrl,
  fetchUpstreamDocument,
  fileFromBytes,
  type DocumentKind,
  type UpstreamSource,
} from "@/lib/vault/fetchers";
import {
  VISIBILITIES,
  canCreateWithVisibility,
  internalErrorResponse,
  libraryDisabledResponse,
  readableWhere,
  upstreamErrorResponse,
  type Visibility,
} from "./_lib/access";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_LIMIT = 100;

/** Sniffed types the vault accepts. Executables / unknown binaries are refused. */
const ACCEPTED_MIME = new Set([
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/xml",
  "application/json",
  "text/html",
  "text/csv",
  "text/plain",
]);

function clampInt(raw: string | null, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * GET /api/documents — signed-in users list (or full-text search with `?q=`)
 * the documents they may read. Filters: `kind`, `instrumentId`,
 * `jurisdictionId`, `limit`, `offset`.
 */
export async function GET(request: Request) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;
  const { user } = guard;

  const disabled = await libraryDisabledResponse();
  if (disabled) return disabled;

  try {
    const params = new URL(request.url).searchParams;
    const q = params.get("q")?.trim() ?? "";
    const kindParam = params.get("kind")?.trim().toUpperCase() || undefined;
    if (kindParam && !(DOCUMENT_KINDS as readonly string[]).includes(kindParam)) {
      return NextResponse.json({ error: "Unknown document kind" }, { status: 400 });
    }
    const instrumentId = params.get("instrumentId")?.trim() || undefined;
    const jurisdictionId = params.get("jurisdictionId")?.trim() || undefined;
    const limit = clampInt(params.get("limit"), 25, 1, MAX_LIMIT);
    const offset = clampInt(params.get("offset"), 0, 0, 10_000);

    if (q) {
      let hits = await searchVaultDocuments({
        query: q,
        userId: user.id,
        userRole: user.role,
        kind: kindParam,
        limit: instrumentId || jurisdictionId ? MAX_LIMIT : limit,
        offset: instrumentId || jurisdictionId ? 0 : offset,
      });
      if (instrumentId || jurisdictionId) {
        // Narrow by link tables; visibility is re-applied defensively.
        const allowed = await prisma.archivedDocument.findMany({
          where: {
            id: { in: hits.map((h) => h.documentId) },
            AND: [
              readableWhere(user),
              instrumentId ? { instruments: { some: { instrumentId } } } : {},
              jurisdictionId ? { jurisdictions: { some: { jurisdictionId } } } : {},
            ],
          },
          select: { id: true },
        });
        const ok = new Set(allowed.map((d) => d.id));
        hits = hits.filter((h) => ok.has(h.documentId)).slice(offset, offset + limit);
      }
      return NextResponse.json({ results: hits, query: q });
    }

    const documents = await prisma.archivedDocument.findMany({
      where: {
        AND: [
          readableWhere(user),
          kindParam ? { kind: kindParam as DocumentKind } : {},
          instrumentId ? { instruments: { some: { instrumentId } } } : {},
          jurisdictionId ? { jurisdictions: { some: { jurisdictionId } } } : {},
        ],
      },
      orderBy: { updatedAt: "desc" },
      take: limit,
      skip: offset,
      select: {
        id: true,
        title: true,
        kind: true,
        visibility: true,
        source: true,
        sourceId: true,
        citation: true,
        publishedAt: true,
        ownerId: true,
        currentVersionId: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    return NextResponse.json({ documents, limit, offset });
  } catch (error) {
    return internalErrorResponse("documents/list", error);
  }
}

// ---------------------------------------------------------------------------
// POST
// ---------------------------------------------------------------------------

const commonFields = {
  title: z.string().trim().min(1).max(500).optional(),
  kind: z.enum(DOCUMENT_KINDS as unknown as [DocumentKind, ...DocumentKind[]]).optional(),
  visibility: z.enum(VISIBILITIES as unknown as [Visibility, ...Visibility[]]).optional(),
  citation: z.string().trim().max(500).optional(),
  instrumentIds: z.array(z.string().min(1).max(64)).max(50).optional(),
  jurisdictionIds: z.array(z.string().min(1).max(64)).max(50).optional(),
};

const createSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("url"), url: z.string().trim().min(1).max(2048), ...commonFields }),
  z.object({
    mode: z.literal("upload"),
    filename: z.string().trim().min(1).max(255),
    contentBase64: z.string().min(1),
    ...commonFields,
  }),
  z.object({
    mode: z.literal("upstream"),
    source: z.enum(["legiscan", "congress", "openstates", "federal-register", "courtlistener"]),
    sourceId: z.string().trim().min(1).max(256),
    ...commonFields,
  }),
]);

type CreateBody = z.infer<typeof createSchema>;

function badRequest(error: string, status = 400) {
  return NextResponse.json({ error }, { status });
}

async function readBody(
  request: Request
): Promise<{ ok: true; body: CreateBody; upload?: Buffer } | { ok: false; response: NextResponse }> {
  const declaredLength = Number.parseInt(request.headers.get("content-length") ?? "", 10);
  // base64 inflates by 4/3; allow headroom for multipart/JSON framing.
  if (Number.isFinite(declaredLength) && declaredLength > Math.ceil(MAX_DOCUMENT_BYTES * 1.4) + 64 * 1024) {
    return { ok: false, response: badRequest("Upload exceeds the 25 MB limit", 413) };
  }

  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.toLowerCase().startsWith("multipart/form-data")) {
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return { ok: false, response: badRequest("Invalid multipart body") };
    }
    const file = form.get("file");
    if (!(file instanceof Blob)) {
      return { ok: false, response: badRequest("Multipart upload requires a `file` field") };
    }
    if (file.size > MAX_DOCUMENT_BYTES) {
      return { ok: false, response: badRequest("Upload exceeds the 25 MB limit", 413) };
    }
    const str = (k: string) => {
      const v = form.get(k);
      return typeof v === "string" && v.trim() ? v.trim() : undefined;
    };
    const list = (k: string) => form.getAll(k).filter((v): v is string => typeof v === "string" && !!v);
    const name = (file as File).name || str("filename") || "upload";
    const parsed = createSchema.safeParse({
      mode: "upload",
      filename: name,
      contentBase64: "-",
      title: str("title"),
      kind: str("kind"),
      visibility: str("visibility"),
      citation: str("citation"),
      instrumentIds: list("instrumentIds"),
      jurisdictionIds: list("jurisdictionIds"),
    });
    if (!parsed.success) {
      return {
        ok: false,
        response: NextResponse.json(
          { error: "Invalid request body", issues: formatIssues(parsed.error) },
          { status: 400 }
        ),
      };
    }
    return { ok: true, body: parsed.data, upload: Buffer.from(await file.arrayBuffer()) };
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return { ok: false, response: badRequest("Invalid JSON body") };
  }
  const parsed = createSchema.safeParse(payload);
  if (!parsed.success) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Invalid request body", issues: formatIssues(parsed.error) },
        { status: 400 }
      ),
    };
  }
  if (parsed.data.mode === "upload") {
    const b64 = parsed.data.contentBase64.replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) {
      return { ok: false, response: badRequest("contentBase64 is not valid base64") };
    }
    if (Math.floor((b64.length * 3) / 4) > MAX_DOCUMENT_BYTES + 3) {
      return { ok: false, response: badRequest("Upload exceeds the 25 MB limit", 413) };
    }
    return { ok: true, body: parsed.data, upload: Buffer.from(b64, "base64") };
  }
  return { ok: true, body: parsed.data };
}

async function linkedIdsExist(body: CreateBody): Promise<string | null> {
  if (body.instrumentIds?.length) {
    const n = await prisma.instrument.count({ where: { id: { in: body.instrumentIds } } });
    if (n !== new Set(body.instrumentIds).size) return "Unknown instrumentId";
  }
  if (body.jurisdictionIds?.length) {
    const n = await prisma.jurisdiction.count({ where: { id: { in: body.jurisdictionIds } } });
    if (n !== new Set(body.jurisdictionIds).size) return "Unknown jurisdictionId";
  }
  return null;
}

/**
 * POST /api/documents — archive a document.
 *   mode "url":      capture an https URL allowed by the fetch-host policy
 *   mode "upload":   multipart `file` field or JSON `contentBase64` (25 MB cap)
 *   mode "upstream": fetch from LegiScan / Congress.gov / Open States /
 *                    Federal Register / CourtListener (EDITOR+, quota-charged)
 * Any signed-in account may create PRIVATE documents; INTERNAL / PUBLIC need EDITOR+.
 */
export async function POST(request: Request) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;
  const { user } = guard;

  const disabled = await libraryDisabledResponse();
  if (disabled) return disabled;

  const read = await readBody(request);
  if (!read.ok) return read.response;
  const body = read.body;

  const visibility: Visibility =
    body.visibility ?? (hasRole(user.role, "EDITOR") ? "INTERNAL" : "PRIVATE");
  if (!canCreateWithVisibility(user, visibility)) {
    return NextResponse.json(
      { error: `Only editors can create ${visibility} documents` },
      { status: 403 }
    );
  }
  if (body.mode === "upstream" && !hasRole(user.role, "EDITOR")) {
    return NextResponse.json(
      { error: "Only editors can fetch from upstream legislative APIs" },
      { status: 403 }
    );
  }
  const linkError = await linkedIdsExist(body);
  if (linkError) return badRequest(linkError);

  try {
    if (body.mode === "upload") return await createFromUpload(user, body, visibility, read.upload!);
    if (body.mode === "url") return await createFromUrl(user, body, visibility);
    return await createFromUpstream(user, body, visibility);
  } catch (error) {
    const mapped = upstreamErrorResponse(error);
    if (mapped) return mapped;
    console.error("[documents] create failed:", error);
    return NextResponse.json({ error: "Couldn't archive the document." }, { status: 500 });
  }
}

function newDocumentFields(
  user: SessionUser,
  body: CreateBody,
  visibility: Visibility,
  fallback: { title: string; kind: DocumentKind; citation?: string | null; publishedAt?: Date | null }
) {
  return {
    title: body.title ?? fallback.title,
    kind: body.kind ?? fallback.kind,
    visibility,
    ownerId: user.id,
    citation: body.citation ?? fallback.citation ?? null,
    publishedAt: fallback.publishedAt ?? null,
    instrumentIds: body.instrumentIds,
    jurisdictionIds: body.jurisdictionIds,
  };
}

async function createFromUpload(
  user: SessionUser,
  body: Extract<CreateBody, { mode: "upload" }>,
  visibility: Visibility,
  data: Buffer
) {
  if (data.byteLength === 0) return badRequest("Uploaded file is empty");
  if (data.byteLength > MAX_DOCUMENT_BYTES) return badRequest("Upload exceeds the 25 MB limit", 413);
  const file = fileFromBytes(data, {
    requestUrl: "",
    httpStatus: 0,
    retrievedAt: new Date(),
  });
  if (!ACCEPTED_MIME.has(file.sniffedMime)) {
    return NextResponse.json(
      { error: `Unsupported file type (${file.sniffedMime})` },
      { status: 415 }
    );
  }
  const result = await archiveFetchedFile({
    file,
    newDocument: {
      ...newDocumentFields(user, body, visibility, { title: body.filename, kind: "OTHER" }),
      source: "upload",
      sourceId: null,
      metadata: { originalFilename: body.filename },
    },
  });
  return NextResponse.json(result, { status: 201 });
}

async function createFromUrl(
  user: SessionUser,
  body: Extract<CreateBody, { mode: "url" }>,
  visibility: Visibility
) {
  const captured = await captureUrl(body.url, { title: body.title, kind: body.kind });
  const file = captured.files[0];
  if (!ACCEPTED_MIME.has(file.sniffedMime)) {
    return NextResponse.json(
      { error: `Unsupported file type (${file.sniffedMime})` },
      { status: 415 }
    );
  }
  const result = await archiveFetchedFile({
    file,
    newDocument: {
      ...newDocumentFields(user, body, visibility, {
        title: captured.title,
        kind: captured.kind,
      }),
      source: "url",
      sourceId: captured.sourceId,
      metadata: captured.metadata,
    },
  });
  return NextResponse.json(result, { status: 201 });
}

async function createFromUpstream(
  user: SessionUser,
  body: Extract<CreateBody, { mode: "upstream" }>,
  visibility: Visibility
) {
  const source = body.source as UpstreamSource;
  const existing = await prisma.archivedDocument.findFirst({
    where: { source, sourceId: body.sourceId, AND: [readableWhere(user)] },
    select: { id: true, currentVersionId: true, visibility: true, ownerId: true },
  });
  let existingUpstreamHash: string | null = null;
  if (existing?.currentVersionId) {
    const current = await prisma.documentVersion.findUnique({
      where: { id: existing.currentVersionId },
      select: { upstreamHash: true },
    });
    existingUpstreamHash = current?.upstreamHash ?? null;
  }

  const fetched = await fetchUpstreamDocument(source, body.sourceId, { existingUpstreamHash });
  if (fetched.skipped || fetched.files.length === 0) {
    return NextResponse.json(
      {
        documentId: existing?.id ?? null,
        skipped: true,
        reason: fetched.skipReason ?? "no_text",
        upstreamHash: fetched.upstreamHash,
      },
      { status: existing ? 200 : 422 }
    );
  }

  const [primary, ...extras] = fetched.files;
  const primaryResult = await archiveFetchedFile(
    existing
      ? { file: primary, documentId: existing.id }
      : {
          file: primary,
          newDocument: {
            ...newDocumentFields(user, body, visibility, {
              title: fetched.title,
              kind: fetched.kind,
              citation: fetched.citation,
              publishedAt: fetched.publishedAt,
            }),
            source,
            sourceId: body.sourceId,
            metadata: fetched.metadata,
          },
        }
  );

  // Extra files (PDF twin, fiscal notes) become their own linked documents.
  const extraResults = [];
  for (const [i, file] of extras.entries()) {
    const attachmentSourceId = `${body.sourceId}#${i + 1}`;
    const prior = await prisma.archivedDocument.findFirst({
      where: { source, sourceId: attachmentSourceId, AND: [readableWhere(user)] },
      select: { id: true },
    });
    extraResults.push(
      await archiveFetchedFile(
        prior
          ? { file, documentId: prior.id }
          : {
              file,
              newDocument: {
                ...newDocumentFields(
                  user,
                  body,
                  existing ? (existing.visibility as Visibility) : visibility,
                  {
                    title: `${fetched.title} — ${file.label ?? `attachment ${i + 1}`}`,
                    kind: file.kind ?? fetched.kind,
                    citation: fetched.citation,
                    publishedAt: fetched.publishedAt,
                  }
                ),
                source,
                sourceId: attachmentSourceId,
                metadata: { parentDocumentId: primaryResult.documentId, label: file.label ?? null },
              },
            }
      )
    );
  }

  return NextResponse.json(
    { ...primaryResult, attachments: extraResults },
    { status: existing ? 200 : 201 }
  );
}
