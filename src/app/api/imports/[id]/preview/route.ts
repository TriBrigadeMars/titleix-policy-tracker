import { NextResponse } from "next/server";
import { z } from "zod";

import { requireUser } from "@/lib/auth-guards";
import { prisma } from "@/lib/db";
import { getBlobStore } from "@/lib/vault/blob-store";
import { formatIssues } from "@/lib/validation";
import { importsDisabledResponse, internalErrorResponse, prismaNotFoundResponse } from "../../_lib/access";
import { detectGeo, loadTable, previewRows } from "../../_lib/contracts";
import { loadImportForUser, readBlobText } from "../../_lib/load";
import {
  columnMappingSchema,
  readMappingEnvelope,
  toEngineMapping,
  writeMappingEnvelope,
} from "../../_lib/mapping";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface RouteContext {
  params: Promise<{ id: string }>;
}

const previewSchema = z.strictObject({
  mapping: columnMappingSchema,
});

/** Upper bound on the keys pulled from the active import for diffing. */
const MAX_EXISTING_KEYS = 50_000;

/**
 * POST /api/imports/[id]/preview — validate a mapping against the stored raw
 * payload and return the insert / replace / reject diff before anything is
 * written to `CustomDatasetRow`.
 *
 * When rows are rejected the report is stored as a content-addressed
 * `errors.csv` blob and the route reports `hasErrorsCsv` so the wizard can link
 * `GET /api/imports/[id]/errors`.
 */
export async function POST(request: Request, context: RouteContext) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;

  const disabled = await importsDisabledResponse();
  if (disabled) return disabled;

  const { id } = await context.params;

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const parsed = previewSchema.safeParse(payload);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid request body", issues: formatIssues(parsed.error) },
      { status: 400 }
    );
  }

  try {
    const loaded = await loadImportForUser(guard.user, id);
    if (!loaded.ok) return loaded.response;
    const record = loaded.value;

    // Re-previewing a committed import would flip its status back to PREVIEWED
    // while the dataset still points at it via `activeImportId`, leaving the
    // published rows described by a stale lifecycle state. Refuse instead.
    if (record.status === "COMMITTED") {
      return NextResponse.json(
        {
          error: "This import has already been committed and can no longer be previewed",
          code: "IMPORT_ALREADY_COMMITTED",
          importId: record.importId,
          datasetId: record.datasetId,
        },
        { status: 409 }
      );
    }

    const envelope = readMappingEnvelope(record.columnMapping);
    const text = await readBlobText(record.rawBlobSha256);
    if (text === null) {
      return NextResponse.json(
        { error: "The stored upload is no longer available" },
        { status: 409 }
      );
    }

    const table = await loadTable(text, envelope.filename ?? "import.csv");
    // Re-detect from the stored bytes rather than trusting a stale envelope, so
    // a re-preview after an engine update reflects what detection says now.
    const detection = await detectGeo(table.headers, table.rows);

    const existingKeys = record.dataset.activeImportId
      ? (
          await prisma.customDatasetRow.findMany({
            where: { datasetId: record.datasetId, importId: record.dataset.activeImportId },
            select: { geoKey: true },
            take: MAX_EXISTING_KEYS,
          })
        ).flatMap((row) => (row.geoKey ? [row.geoKey] : []))
      : [];

    const engineMapping = toEngineMapping({
      mapping: parsed.data.mapping,
      rows: table.rows,
      detection,
    });
    const outcome = await previewRows(table.rows, engineMapping, existingKeys);

    let errorsBlobSha256: string | null = null;
    if (outcome.errorsCsv) {
      const blob = await getBlobStore().put(Buffer.from(outcome.errorsCsv, "utf8"));
      const now = new Date();
      await prisma.storedBlob.upsert({
        where: { sha256: blob.sha256 },
        create: {
          sha256: blob.sha256,
          sizeBytes: blob.sizeBytes,
          mimeType: "text/csv",
          storageKind: blob.storageKind,
          storageKey: blob.storageKey,
          lastReferencedAt: now,
        },
        update: { lastReferencedAt: now, deletedAt: null },
      });
      errorsBlobSha256 = blob.sha256;
    }

    await prisma.customDatasetImport.update({
      where: { id: record.importId },
      data: {
        status: "PREVIEWED",
        columnMapping: writeMappingEnvelope({
          filename: envelope.filename,
          mapping: parsed.data.mapping,
          detection,
        }) as never,
        rowCount: table.rows.length,
        insertedCount: outcome.insertedCount,
        rejectedCount: outcome.rejectedCount,
        errorsBlobSha256,
      },
    });

    return NextResponse.json({
      importId: record.importId,
      datasetId: record.datasetId,
      status: "PREVIEWED",
      detection,
      rowCount: table.rows.length,
      validCount: outcome.validCount,
      insertedCount: outcome.insertedCount,
      replacedCount: outcome.replacedCount,
      rejectedCount: outcome.rejectedCount,
      hasErrorsCsv: errorsBlobSha256 !== null,
      warnings: table.warnings,
      preview: {
        sampleRows: outcome.sampleRows,
        insertedCount: outcome.insertedCount,
        replacedCount: outcome.replacedCount,
        rejectedCount: outcome.rejectedCount,
      },
    });
  } catch (error) {
    // `assertMapping` rejects an unusable mapping with a RangeError whose
    // message is written for the user, not a stack trace.
    if (error instanceof RangeError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    const missing = prismaNotFoundResponse(error);
    if (missing) return missing;
    return internalErrorResponse("imports/preview", error);
  }
}
