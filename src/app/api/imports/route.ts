import { NextResponse } from "next/server";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";

import { requireUser, type SessionUser } from "@/lib/auth-guards";
import { prisma } from "@/lib/db";
import { getBlobStore } from "@/lib/vault/blob-store";
import { safeFetchWithPolicy } from "@/lib/vault/fetch-policy";
import { isSafeFetchError } from "@/lib/net/safe-fetch";
import { formatIssues } from "@/lib/validation";
import {
  DATASET_VISIBILITIES,
  MAX_IMPORT_BYTES,
  canCreateInternal,
  canManageDataset,
  importsDisabledResponse,
  internalErrorResponse,
  notFound,
  prismaNotFoundResponse,
  resolveCreateVisibility,
  slugify,
  upstreamErrorResponse,
  type CreateVisibilityDecision,
  type DatasetVisibility,
  type SourceKind,
} from "./_lib/access";
import { detectGeo, loadArcgisTable, loadTable, type ParsedTable } from "./_lib/contracts";
import { fieldsFromHeaders, writeMappingEnvelope } from "./_lib/mapping";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const REMOTE_MODES = ["url", "arcgis", "datapackage"] as const;
type RemoteMode = (typeof REMOTE_MODES)[number];

const REMOTE_SOURCE_KINDS: Record<RemoteMode, SourceKind> = {
  url: "URL",
  arcgis: "ARCGIS",
  datapackage: "DATAPACKAGE",
};

const remoteSchema = z.strictObject({
  mode: z.enum(REMOTE_MODES),
  url: z.string().trim().min(1).max(2048),
  name: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().max(2000).optional(),
  visibility: z.enum(DATASET_VISIBILITIES).optional(),
  datasetId: z.string().trim().min(1).max(64).optional(),
});

type RemoteBody = z.infer<typeof remoteSchema>;

interface UploadBody {
  filename: string;
  name?: string;
  description?: string;
  visibility?: DatasetVisibility;
  datasetId?: string;
}

function badRequest(error: string, status = 400) {
  return NextResponse.json({ error }, { status });
}

/** How many fresh random suffixes to try when a generated slug collides. */
const SLUG_COLLISION_ATTEMPTS = 5;

/**
 * P2002 on the `slug` unique index: the random 8-char suffix happened to hit
 * an existing slug. `meta.target` is the column list (or the index name,
 * depending on the connector), so accept either spelling.
 */
function isSlugCollision(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") {
    return false;
  }
  const target = (error.meta as { target?: unknown } | undefined)?.target;
  if (Array.isArray(target)) {
    return target.some((entry) => String(entry).toLowerCase() === "slug");
  }
  if (typeof target === "string") return target.toLowerCase().includes("slug");
  // Unknown target: retry anyway — a retried create is harmless.
  return true;
}

/** The payload could not be decoded as a table (bad CSV/JSON/ArcGIS reply). */
class UnparseableSource extends Error {}

class PayloadTooLarge extends Error {}

async function readCapped(body: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_IMPORT_BYTES) throw new PayloadTooLarge();
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

/** Filename for a remote payload: picks the parser and labels the import. */
function filenameFor(sourceUrl: string, contentType: string | undefined): string {
  try {
    const base = new URL(sourceUrl).pathname.split("/").filter(Boolean).pop();
    if (base) return decodeURIComponent(base).slice(0, 255);
  } catch {
    // Not a parseable URL; fall through to the content-type guess.
  }
  if (contentType?.includes("json")) return "source.json";
  if (contentType?.includes("tab-separated")) return "source.tsv";
  return "source.csv";
}

async function fetchText(
  url: string
): Promise<{ text: string; filename: string }> {
  // Every remote import goes through the host policy: private / loopback /
  // link-local ranges stay blocked even on a desktop build, so a dataset URL
  // can never be used to reach the user's LAN.
  const response = await safeFetchWithPolicy(url, { maxBytes: MAX_IMPORT_BYTES });
  if (response.status < 200 || response.status >= 300) {
    throw Object.assign(new Error(`Upstream responded ${response.status}`), {
      upstreamStatus: response.status,
    });
  }
  const bytes = await readCapped(response.body);
  return {
    text: new TextDecoder("utf-8").decode(bytes),
    filename: filenameFor(response.finalUrl || url, response.headers["content-type"]),
  };
}

async function readBody(
  request: Request
): Promise<
  | { ok: true; kind: "upload"; body: UploadBody; bytes: Buffer }
  | { ok: true; kind: "remote"; body: RemoteBody }
  | { ok: false; response: NextResponse }
> {
  const declared = Number.parseInt(request.headers.get("content-length") ?? "", 10);
  if (Number.isFinite(declared) && declared > MAX_IMPORT_BYTES + 64 * 1024) {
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
    if (file.size > MAX_IMPORT_BYTES) {
      return { ok: false, response: badRequest("Upload exceeds the 25 MB limit", 413) };
    }
    if (file.size === 0) {
      return { ok: false, response: badRequest("Uploaded file is empty") };
    }
    const str = (key: string) => {
      const value = form.get(key);
      return typeof value === "string" && value.trim() ? value.trim() : undefined;
    };
    const rawVisibility = str("visibility");
    const parsedVisibility = z.enum(DATASET_VISIBILITIES).safeParse(rawVisibility);
    if (rawVisibility && !parsedVisibility.success) {
      return {
        ok: false,
        response: badRequest("visibility must be PRIVATE, INTERNAL or PUBLIC"),
      };
    }
    const filename = (file instanceof File && file.name) || str("filename") || "upload.csv";
    const bytes = Buffer.from(await file.arrayBuffer());
    if (bytes.byteLength > MAX_IMPORT_BYTES) {
      return { ok: false, response: badRequest("Upload exceeds the 25 MB limit", 413) };
    }
    return {
      ok: true,
      kind: "upload",
      body: {
        filename: filename.slice(0, 255),
        name: str("name"),
        description: str("description"),
        visibility: parsedVisibility.success ? parsedVisibility.data : undefined,
        datasetId: str("datasetId"),
      },
      bytes,
    };
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return { ok: false, response: badRequest("Invalid JSON body") };
  }
  const parsed = remoteSchema.safeParse(payload);
  if (!parsed.success) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Invalid request body", issues: formatIssues(parsed.error) },
        { status: 400 }
      ),
    };
  }
  return { ok: true, kind: "remote", body: parsed.data };
}

/** Resolve the target dataset, creating a PRIVATE one when none is named. */
async function resolveDataset(
  user: SessionUser,
  input: {
    datasetId?: string;
    name?: string;
    description?: string;
    sourceKind: SourceKind;
    filename: string;
    visibility: CreateVisibilityDecision;
  }
): Promise<{ ok: true; datasetId: string } | { ok: false; response: NextResponse }> {
  if (input.datasetId) {
    const existing = await prisma.customDataset.findUnique({
      where: { id: input.datasetId },
      select: { id: true, visibility: true, ownerId: true, approvedAt: true },
    });
    if (!existing) return { ok: false, response: notFound() };
    if (!canManageDataset(user, existing)) {
      return {
        ok: false,
        response: NextResponse.json(
          { error: "Only the owner or an admin can add imports to this dataset" },
          { status: 403 }
        ),
      };
    }
    return { ok: true, datasetId: existing.id };
  }

  const name = (input.name ?? input.filename ?? "Untitled dataset").slice(0, 200);
  // The 8-char random suffix makes a collision vanishingly rare, but a P2002
  // on `slug` would otherwise surface as a raw 500. Retry with a fresh suffix.
  let created: { id: string } | null = null;
  for (let attempt = 0; attempt < SLUG_COLLISION_ATTEMPTS; attempt++) {
    try {
      created = await prisma.customDataset.create({
        data: {
          slug: slugify(name, randomUUID().slice(0, 8)),
          name,
          description: input.description ?? null,
          visibility: input.visibility.visibility,
          approvedById: input.visibility.approvedById,
          approvedAt: input.visibility.approvedAt,
          sourceKind: input.sourceKind,
          ownerId: user.id,
        },
        select: { id: true },
      });
      break;
    } catch (error) {
      if (!isSlugCollision(error) || attempt === SLUG_COLLISION_ATTEMPTS - 1) throw error;
    }
  }
  return { ok: true, datasetId: created!.id };
}

function mimeTypeFor(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".geojson")) return "application/geo+json";
  if (lower.endsWith(".topojson")) return "application/topo+json";
  if (lower.endsWith(".tsv")) return "text/tab-separated-values";
  return "text/csv";
}

/**
 * POST /api/imports — open a new import attempt.
 *
 *   multipart `file`         -> csv / tsv / json / geojson / topojson
 *   JSON mode "url"          -> a file fetched through the host policy
 *   JSON mode "arcgis"       -> an ArcGIS FeatureServer table
 *   JSON mode "datapackage"  -> a Frictionless datapackage.json
 *
 * Stores the raw payload as a content-addressed blob, parses it, and runs geo
 * detection so the wizard can render its mapping step. No
 * `CustomDatasetRow` is written here — rows only land on commit.
 */
export async function POST(request: Request) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;
  const { user } = guard;

  const disabled = await importsDisabledResponse();
  if (disabled) return disabled;

  const read = await readBody(request);
  if (!read.ok) return read.response;

  if (read.body.visibility === "INTERNAL" && !canCreateInternal(user)) {
    return NextResponse.json(
      { error: "Only editors can create INTERNAL datasets" },
      { status: 403 }
    );
  }
  const visibility = resolveCreateVisibility(user, read.body.visibility);

  try {
    let table: ParsedTable;
    let bytes: Buffer;
    let filename: string;
    let sourceUrl: string | null = null;
    let sourceKind: SourceKind;

    if (read.kind === "upload") {
      bytes = read.bytes;
      filename = read.body.filename;
      sourceKind = "FILE";
      try {
        table = await loadTable(bytes.toString("utf8"), filename);
      } catch (error) {
        if (isSafeFetchError(error)) throw error;
        throw new UnparseableSource();
      }
    } else {
      sourceKind = REMOTE_SOURCE_KINDS[read.body.mode];
      sourceUrl = read.body.url;
      if (read.body.mode === "arcgis") {
        filename = filenameFor(read.body.url, "application/json");
        try {
          table = await loadArcgisTable(read.body.url);
        } catch (error) {
          if (isSafeFetchError(error)) throw error;
          throw new UnparseableSource();
        }
        // The engine fetched the table; keep what it returned as the raw blob so
        // a rejected import is still reproducible byte-for-byte.
        bytes = Buffer.from(JSON.stringify({ headers: table.headers, rows: table.rows }));
      } else {
        const fetched = await fetchText(read.body.url);
        filename = fetched.filename;
        bytes = Buffer.from(fetched.text, "utf8");
        try {
          table = await loadTable(fetched.text, filename);
        } catch (error) {
          if (isSafeFetchError(error)) throw error;
          throw new UnparseableSource();
        }
      }
    }

    if (table.headers.length === 0 || table.rows.length === 0) {
      return NextResponse.json(
        { error: "No data rows were found in this source" },
        { status: 422 }
      );
    }

    const detection = await detectGeo(table.headers, table.rows);

    const dataset = await resolveDataset(user, {
      datasetId: read.body.datasetId,
      name: read.body.name,
      description: read.body.description,
      sourceKind,
      filename,
      visibility,
    });
    if (!dataset.ok) return dataset.response;

    const blob = await getBlobStore().put(bytes);

    const importRecord = await prisma.$transaction(async (tx) => {
      const now = new Date();
      await tx.storedBlob.upsert({
        where: { sha256: blob.sha256 },
        create: {
          sha256: blob.sha256,
          sizeBytes: blob.sizeBytes,
          mimeType: mimeTypeFor(filename),
          storageKind: blob.storageKind,
          storageKey: blob.storageKey,
          lastReferencedAt: now,
        },
        update: { lastReferencedAt: now, deletedAt: null },
      });

      // Seed the field catalog once per dataset; later imports reuse it.
      const fieldCount = await tx.customDatasetField.count({
        where: { datasetId: dataset.datasetId },
      });
      if (fieldCount === 0) {
        await tx.customDatasetField.createMany({
          data: fieldsFromHeaders(table.headers, table.rows, {
            geoColumn: detection.geoColumn,
          }).map((field) => ({ ...field, datasetId: dataset.datasetId })),
        });
      }

      return tx.customDatasetImport.create({
        data: {
          datasetId: dataset.datasetId,
          status: "UPLOADED",
          rawBlobSha256: blob.sha256,
          sourceUrl,
          rowCount: table.rows.length,
          createdById: user.id,
          columnMapping: writeMappingEnvelope({ filename, detection }) as never,
        },
        select: { id: true },
      });
    });

    return NextResponse.json(
      {
        datasetId: dataset.datasetId,
        importId: importRecord.id,
        sourceKind,
        visibility: visibility.visibility,
        headers: table.headers,
        rowCount: table.rows.length,
        detection,
        warnings: table.warnings,
        ...(visibility.notice ? { notice: visibility.notice } : {}),
      },
      { status: 201 }
    );
  } catch (error) {
    if (error instanceof PayloadTooLarge) {
      return badRequest("Upload exceeds the 25 MB limit", 413);
    }
    if (error instanceof UnparseableSource) {
      return badRequest("This source could not be parsed as a supported dataset", 422);
    }
    const mapped = upstreamErrorResponse(error);
    if (mapped) return mapped;
    const missing = prismaNotFoundResponse(error);
    if (missing) return missing;
    return internalErrorResponse("imports/create", error);
  }
}
