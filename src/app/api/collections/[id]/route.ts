import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { z } from "zod";

import { parseValidatedJson } from "@/lib/api-helpers";
import { requireUser } from "@/lib/auth-guards";
import { prisma } from "@/lib/db";
import {
  VISIBILITIES,
  canCreateWithVisibility,
  canManage,
  canRead,
  internalErrorResponse,
  libraryDisabledResponse,
  notFound,
  type Visibility,
} from "../../documents/_lib/access";

export const dynamic = "force-dynamic";

interface RouteContext {
  params: Promise<{ id: string }>;
}

/**
 * GET /api/collections/[id] — collection + pinned items. Items whose
 * document the caller may not read are omitted (counted in `hiddenItemCount`),
 * so sharing a collection never leaks someone's PRIVATE documents.
 */
export async function GET(_request: Request, context: RouteContext) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;
  const disabled = await libraryDisabledResponse();
  if (disabled) return disabled;
  const { user } = guard;
  const { id } = await context.params;

  try {
    const collection = await prisma.documentCollection.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        description: true,
        visibility: true,
        ownerId: true,
        createdAt: true,
        updatedAt: true,
        items: {
          orderBy: [{ sortOrder: "asc" }, { addedAt: "asc" }],
          select: {
            id: true,
            documentId: true,
            versionId: true,
            note: true,
            sortOrder: true,
            addedAt: true,
            document: {
              select: { id: true, title: true, kind: true, citation: true, visibility: true, ownerId: true },
            },
            version: {
              select: { versionNumber: true, sniffedMime: true, retrievedAt: true, blobSha256: true },
            },
          },
        },
      },
    });
    if (!collection || !canRead(user, collection)) return notFound("Collection");

    const visible = collection.items.filter((item) => canRead(user, item.document));
    return NextResponse.json({
      ...collection,
      items: visible.map((item) => ({
        ...item,
        document: {
          id: item.document.id,
          title: item.document.title,
          kind: item.document.kind,
          citation: item.document.citation,
        },
      })),
      hiddenItemCount: collection.items.length - visible.length,
      canManage: canManage(user, collection),
    });
  } catch (error) {
    return internalErrorResponse("collections/get", error);
  }
}

const collectionUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    visibility: z.enum(VISIBILITIES as unknown as [Visibility, ...Visibility[]]).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "Nothing to update" });

/** PATCH /api/collections/[id] — owner or ADMIN; INTERNAL/PUBLIC need EDITOR+. */
export async function PATCH(request: Request, context: RouteContext) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;
  const disabled = await libraryDisabledResponse();
  if (disabled) return disabled;
  const { user } = guard;
  const { id } = await context.params;

  const body = await parseValidatedJson(request, collectionUpdateSchema);
  if (!body.ok) return body.response;

  const collection = await prisma.documentCollection.findUnique({
    where: { id },
    select: { id: true, visibility: true, ownerId: true },
  });
  if (!collection || !canRead(user, collection)) return notFound("Collection");
  if (!canManage(user, collection)) {
    return NextResponse.json({ error: "Only the owner can edit this collection" }, { status: 403 });
  }
  if (body.data.visibility && !canCreateWithVisibility(user, body.data.visibility)) {
    return NextResponse.json(
      { error: `Only editors can make a collection ${body.data.visibility}` },
      { status: 403 }
    );
  }

  let updated;
  try {
    updated = await prisma.documentCollection.update({
      where: { id },
      data: body.data,
      select: {
        id: true,
        name: true,
        description: true,
        visibility: true,
        ownerId: true,
        updatedAt: true,
      },
    });
  } catch (error) {
    // Deleted concurrently between the check and the update.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
      return notFound("Collection");
    }
    return internalErrorResponse("collections/update", error);
  }
  return NextResponse.json(updated);
}

/** DELETE /api/collections/[id] — owner or ADMIN. Documents are kept. */
export async function DELETE(_request: Request, context: RouteContext) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;
  const disabled = await libraryDisabledResponse();
  if (disabled) return disabled;
  const { user } = guard;
  const { id } = await context.params;

  const collection = await prisma.documentCollection.findUnique({
    where: { id },
    select: { id: true, visibility: true, ownerId: true },
  });
  if (!collection || !canRead(user, collection)) return notFound("Collection");
  if (!canManage(user, collection)) {
    return NextResponse.json({ error: "Only the owner can delete this collection" }, { status: 403 });
  }
  try {
    await prisma.documentCollection.delete({ where: { id } });
  } catch (error) {
    // Deleted concurrently between the check and the delete.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
      return notFound("Collection");
    }
    return internalErrorResponse("collections/delete", error);
  }
  return new NextResponse(null, { status: 204 });
}
