import { NextResponse } from "next/server";
import { z } from "zod";

import { requireUser } from "@/lib/auth-guards";
import { prisma } from "@/lib/db";
import { formatIssues } from "@/lib/validation";
import {
  DATASET_VISIBILITIES,
  canCreateInternal,
  canManageDataset,
  canReadDataset,
  importsDisabledResponse,
  internalErrorResponse,
  notFound,
  prismaNotFoundResponse,
} from "../../imports/_lib/access";

export const dynamic = "force-dynamic";

interface RouteContext {
  params: Promise<{ id: string }>;
}

const MAX_ROWS = 5_000;

function clampInt(raw: string | null, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/**
 * GET /api/custom-datasets/[id] — metadata, field catalog, and the rows of the
 * currently committed import, which is what `/heatmap` and `/` overlay.
 *
 * A dataset the caller cannot read answers 404 (not 403) so PRIVATE ids stay
 * undiscoverable.
 */
export async function GET(request: Request, context: RouteContext) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;

  const disabled = await importsDisabledResponse();
  if (disabled) return disabled;

  const { id } = await context.params;
  const params = new URL(request.url).searchParams;
  const limit = clampInt(params.get("limit"), 500, 1, MAX_ROWS);
  const offset = clampInt(params.get("offset"), 0, 0, 1_000_000);

  try {
    const dataset = await prisma.customDataset.findUnique({
      where: { id },
      select: {
        id: true,
        slug: true,
        name: true,
        description: true,
        visibility: true,
        sourceKind: true,
        ownerId: true,
        activeImportId: true,
        approvedById: true,
        approvedAt: true,
        geoKind: true,
        createdAt: true,
        updatedAt: true,
        fields: {
          orderBy: { sortOrder: "asc" },
          select: {
            id: true,
            name: true,
            label: true,
            dataType: true,
            isGeoKey: true,
            isMetric: true,
            unit: true,
            sortOrder: true,
          },
        },
      },
    });
    if (!dataset || !canReadDataset(guard.user, dataset)) return notFound();

    const activeImport = dataset.activeImportId
      ? await prisma.customDatasetImport.findUnique({
          where: { id: dataset.activeImportId },
          select: {
            id: true,
            status: true,
            rowCount: true,
            insertedCount: true,
            rejectedCount: true,
            sourceUrl: true,
            committedAt: true,
          },
        })
      : null;

    const rows = dataset.activeImportId
      ? await prisma.customDatasetRow.findMany({
          where: { datasetId: dataset.id, importId: dataset.activeImportId },
          orderBy: { rowIndex: "asc" },
          take: limit,
          skip: offset,
          select: {
            rowIndex: true,
            geoKind: true,
            geoKey: true,
            geoUnitId: true,
            jurisdictionId: true,
            instrumentId: true,
            values: true,
          },
        })
      : [];

    return NextResponse.json({
      dataset: {
        ...dataset,
        fields: undefined,
      },
      fields: dataset.fields,
      activeImport,
      rows,
      limit,
      offset,
      truncated: rows.length === limit,
    });
  } catch (error) {
    const missing = prismaNotFoundResponse(error);
    if (missing) return missing;
    return internalErrorResponse("custom-datasets/get", error);
  }
}

const patchSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(200).optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    visibility: z.enum(DATASET_VISIBILITIES).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: "No fields to update" });

/**
 * PATCH /api/custom-datasets/[id] — owner or ADMIN may rename / re-describe.
 *
 * Publishing is deliberately narrower: only an ADMIN may set
 * `visibility: "PUBLIC"`, and doing so records them as `approvedById` /
 * `approvedAt`. Moving a dataset off PUBLIC clears that approval.
 */
export async function PATCH(request: Request, context: RouteContext) {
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
  const parsed = patchSchema.safeParse(payload);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid request body", issues: formatIssues(parsed.error) },
      { status: 400 }
    );
  }
  const patch = parsed.data;

  if (patch.visibility === "INTERNAL" && !canCreateInternal(guard.user)) {
    return NextResponse.json(
      { error: "Only editors can make a dataset INTERNAL" },
      { status: 403 }
    );
  }
  if (patch.visibility === "PUBLIC" && guard.user.role !== "ADMIN") {
    return NextResponse.json(
      { error: "Only an admin can publish a dataset as PUBLIC" },
      { status: 403 }
    );
  }

  try {
    const dataset = await prisma.customDataset.findUnique({
      where: { id },
      select: { id: true, visibility: true, ownerId: true, approvedAt: true },
    });
    if (!dataset || !canReadDataset(guard.user, dataset)) return notFound();
    if (!canManageDataset(guard.user, dataset)) {
      return NextResponse.json(
        { error: "Only the owner or an admin can edit this dataset" },
        { status: 403 }
      );
    }

    const updated = await prisma.customDataset.update({
      where: { id },
      data: {
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.visibility !== undefined
          ? patch.visibility === "PUBLIC"
            ? {
                visibility: "PUBLIC" as const,
                approvedById: guard.user.id,
                approvedAt: new Date(),
              }
            : {
                visibility: patch.visibility,
                approvedById: null,
                approvedAt: null,
              }
          : {}),
      },
      select: {
        id: true,
        slug: true,
        name: true,
        description: true,
        visibility: true,
        sourceKind: true,
        ownerId: true,
        activeImportId: true,
        approvedById: true,
        approvedAt: true,
        geoKind: true,
        updatedAt: true,
      },
    });

    return NextResponse.json({ dataset: updated });
  } catch (error) {
    const missing = prismaNotFoundResponse(error);
    if (missing) return missing;
    return internalErrorResponse("custom-datasets/patch", error);
  }
}

/** DELETE /api/custom-datasets/[id] — owner or ADMIN. Rows/fields cascade. */
export async function DELETE(_request: Request, context: RouteContext) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;

  const disabled = await importsDisabledResponse();
  if (disabled) return disabled;

  const { id } = await context.params;

  try {
    const dataset = await prisma.customDataset.findUnique({
      where: { id },
      select: { id: true, visibility: true, ownerId: true, approvedAt: true },
    });
    if (!dataset || !canReadDataset(guard.user, dataset)) return notFound();
    if (!canManageDataset(guard.user, dataset)) {
      return NextResponse.json(
        { error: "Only the owner or an admin can delete this dataset" },
        { status: 403 }
      );
    }

    await prisma.customDataset.delete({ where: { id } });
    return new NextResponse(null, { status: 204 });
  } catch (error) {
    const missing = prismaNotFoundResponse(error);
    if (missing) return missing;
    return internalErrorResponse("custom-datasets/delete", error);
  }
}
