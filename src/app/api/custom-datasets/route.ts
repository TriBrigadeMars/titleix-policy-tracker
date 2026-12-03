import { NextResponse } from "next/server";

import { requireUser } from "@/lib/auth-guards";
import { prisma } from "@/lib/db";
import {
  datasetReadableWhere,
  importsDisabledResponse,
  internalErrorResponse,
  prismaNotFoundResponse,
} from "../imports/_lib/access";

export const dynamic = "force-dynamic";

const MAX_LIMIT = 100;

function clampInt(raw: string | null, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/**
 * GET /api/custom-datasets — datasets the caller may read.
 *
 *   READER  approved PUBLIC + own PRIVATE
 *   EDITOR  the above + INTERNAL
 *   ADMIN   everything
 *
 * A `PUBLIC` dataset still needs `approvedAt` set, so an unapproved row is not
 * readable just because its visibility says PUBLIC.
 */
export async function GET(request: Request) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;

  const disabled = await importsDisabledResponse();
  if (disabled) return disabled;

  try {
    const params = new URL(request.url).searchParams;
    const limit = clampInt(params.get("limit"), 50, 1, MAX_LIMIT);
    const offset = clampInt(params.get("offset"), 0, 0, 10_000);
    const q = params.get("q")?.trim();

    const datasets = await prisma.customDataset.findMany({
      where: {
        AND: [
          datasetReadableWhere(guard.user),
          q ? { name: { contains: q, mode: "insensitive" } } : {},
        ],
      },
      orderBy: { updatedAt: "desc" },
      take: limit,
      skip: offset,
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
        _count: { select: { fields: true, imports: true } },
      },
    });

    return NextResponse.json({
      datasets: datasets.map(({ _count, ...dataset }) => ({
        ...dataset,
        fieldCount: _count.fields,
        importCount: _count.imports,
      })),
      limit,
      offset,
    });
  } catch (error) {
    const missing = prismaNotFoundResponse(error);
    if (missing) return missing;
    return internalErrorResponse("custom-datasets/list", error);
  }
}
