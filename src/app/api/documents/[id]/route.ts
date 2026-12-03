import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";

import { requireUser } from "@/lib/auth-guards";
import { prisma } from "@/lib/db";
import {
  canManage,
  canRead,
  internalErrorResponse,
  libraryDisabledResponse,
  notFound,
} from "../_lib/access";

export const dynamic = "force-dynamic";

interface RouteContext {
  params: Promise<{ id: string }>;
}

/** GET /api/documents/[id] — document metadata + version provenance. */
export async function GET(_request: Request, context: RouteContext) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;
  const disabled = await libraryDisabledResponse();
  if (disabled) return disabled;
  const { id } = await context.params;

  try {
    const doc = await prisma.archivedDocument.findUnique({
      where: { id },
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
        metadata: true,
        createdAt: true,
        updatedAt: true,
        instruments: { select: { instrumentId: true } },
        jurisdictions: { select: { jurisdictionId: true } },
        versions: {
          orderBy: { versionNumber: "desc" },
          select: {
            id: true,
            versionNumber: true,
            blobSha256: true,
            requestUrl: true,
            finalUrl: true,
            httpStatus: true,
            etag: true,
            retrievedAt: true,
            sniffedMime: true,
            upstreamHash: true,
            extractionStatus: true,
            pageCount: true,
            wordCount: true,
            createdAt: true,
            blob: { select: { sizeBytes: true } },
          },
        },
      },
    });
    // 404 (not 403) so private documents are not discoverable by id.
    if (!doc || !canRead(guard.user, doc)) return notFound();

    return NextResponse.json({
      ...doc,
      instrumentIds: doc.instruments.map((i) => i.instrumentId),
      jurisdictionIds: doc.jurisdictions.map((j) => j.jurisdictionId),
      instruments: undefined,
      jurisdictions: undefined,
      versions: doc.versions.map(({ blob, ...v }) => ({ ...v, sizeBytes: blob.sizeBytes })),
  });
  } catch (error) {
    return internalErrorResponse("documents/get", error);
  }
}

/** DELETE /api/documents/[id] — owner or ADMIN. Blobs are reclaimed by GC. */
export async function DELETE(_request: Request, context: RouteContext) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;
  const disabled = await libraryDisabledResponse();
  if (disabled) return disabled;
  const { id } = await context.params;

  const doc = await prisma.archivedDocument.findUnique({
    where: { id },
    select: { id: true, visibility: true, ownerId: true },
  });
  if (!doc || !canRead(guard.user, doc)) return notFound();
  if (!canManage(guard.user, doc)) {
    return NextResponse.json(
      { error: "Only the owner or an admin can delete this document" },
      { status: 403 }
    );
  }

  try {
    await prisma.archivedDocument.delete({ where: { id } });
  } catch (error) {
    // Deleted concurrently between the check and the delete.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
      return notFound();
    }
    return internalErrorResponse("documents/delete", error);
  }
  return new NextResponse(null, { status: 204 });
}
