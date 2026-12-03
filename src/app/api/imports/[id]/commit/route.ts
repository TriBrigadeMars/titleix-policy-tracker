import { NextResponse } from "next/server";
import { z } from "zod";

import { requireUser } from "@/lib/auth-guards";
import { formatIssues } from "@/lib/validation";
import { CommitImportError } from "@/lib/imports/validator";
import {
  GEO_KINDS,
  importsDisabledResponse,
  internalErrorResponse,
  prismaNotFoundResponse,
} from "../../_lib/access";
import { commitRows, detectGeo, loadTable } from "../../_lib/contracts";
import { loadImportForUser, readBlobText } from "../../_lib/load";
import { columnMappingSchema, readMappingEnvelope, toEngineMapping } from "../../_lib/mapping";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface RouteContext {
  params: Promise<{ id: string }>;
}

const commitSchema = z.strictObject({
  /** Explicit answer to the ZCTA / County FIPS ambiguity prompt. */
  geoKind: z.enum(GEO_KINDS).optional(),
  mapping: columnMappingSchema.optional(),
});

/**
 * POST /api/imports/[id]/commit — validate, write and publish the rows.
 *
 * A 5-digit key can read as either a ZCTA or a County FIPS, so when detection
 * reports `needsDisambiguation` the caller must pass `geoKind` explicitly. The
 * commit is refused (409) rather than guessing, because the guess would attach
 * every row to the wrong geography.
 *
 * `commitCustomImport` swaps `CustomDataset.activeImportId` inside its own
 * transaction, so a failed attempt leaves the previously published rows exactly
 * as readers see them.
 */
export async function POST(request: Request, context: RouteContext) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;

  const disabled = await importsDisabledResponse();
  if (disabled) return disabled;

  const { id } = await context.params;

  let payload: unknown = {};
  const rawBody = await request.text();
  if (rawBody.trim()) {
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }
  }
  const parsed = commitSchema.safeParse(payload);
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

    // A committed import is immutable from the API's point of view: a second
    // POST would re-parse the blob and rewrite published rows, so answer 409
    // instead of silently "re-committing". (The engine also deletes the
    // import's rows before re-inserting, so even a racing double commit cannot
    // duplicate `CustomDatasetRow` entries.)
    if (record.status === "COMMITTED") {
      return NextResponse.json(
        {
          error: "This import has already been committed",
          code: "IMPORT_ALREADY_COMMITTED",
          importId: record.importId,
          datasetId: record.datasetId,
        },
        { status: 409 }
      );
    }

    const text = await readBlobText(record.rawBlobSha256);
    if (text === null) {
      return NextResponse.json(
        { error: "The stored upload is no longer available" },
        { status: 409 }
      );
    }

    const envelope = readMappingEnvelope(record.columnMapping);
    const table = await loadTable(text, envelope.filename ?? "import.csv");
    const detection = await detectGeo(table.headers, table.rows);

    if (detection.needsDisambiguation && !parsed.data.geoKind) {
      return NextResponse.json(
        {
          error:
            "This key reads as both a ZCTA and a County FIPS. Confirm which one before committing.",
          code: "GEO_KIND_AMBIGUOUS",
          candidates: detection.candidates.length
            ? detection.candidates
            : ["ZCTA", "COUNTY"],
        },
        { status: 409 }
      );
    }

    const portable = parsed.data.mapping ?? envelope.mapping;
    if (!portable) {
      return NextResponse.json(
        { error: "Preview the import with a column mapping before committing" },
        { status: 409 }
      );
    }

    // The confirmed choice wins over whatever detection proposed.
    const confirmed = parsed.data.geoKind
      ? { ...portable, geo: portable.geo ? { ...portable.geo, kind: parsed.data.geoKind } : null }
      : portable;

    const engineMapping = toEngineMapping({
      mapping: confirmed,
      rows: table.rows,
      detection,
    });

    const outcome = await commitRows({
      importId: record.importId,
      datasetId: record.datasetId,
      rows: table.rows,
      mapping: engineMapping,
    });

    if (outcome.insertedCount === 0 && outcome.rejectedCount > 0) {
      return NextResponse.json(
        {
          error: `None of the ${outcome.rejectedCount} rows passed validation`,
          code: "NO_VALID_ROWS",
          insertedCount: 0,
          rejectedCount: outcome.rejectedCount,
        },
        { status: 422 }
      );
    }

    return NextResponse.json({
      insertedCount: outcome.insertedCount,
      rejectedCount: outcome.rejectedCount,
      datasetId: record.datasetId,
      importId: record.importId,
      geoKind: engineMapping.geoKind,
    });
  } catch (error) {
    if (error instanceof CommitImportError) {
      const status = error.code === "IMPORT_NOT_FOUND" ? 404 : error.code === "TOO_MANY_ROWS" ? 413 : 422;
      return NextResponse.json({ error: error.message, code: error.code }, { status });
    }
    if (error instanceof RangeError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    const missing = prismaNotFoundResponse(error);
    if (missing) return missing;
    return internalErrorResponse("imports/commit", error);
  }
}
