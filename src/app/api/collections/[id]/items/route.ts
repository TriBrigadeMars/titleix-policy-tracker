import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { z } from "zod";

import { parseValidatedJson } from "@/lib/api-helpers";
import { requireUser } from "@/lib/auth-guards";
import { prisma } from "@/lib/db";
import { canManage, canRead, internalErrorResponse, libraryDisabledResponse, notFound } from "../../../documents/_lib/access";

export const dynamic = "force-dynamic";

const MAX_ITEMS_PER_COLLECTION = 1000;

interface RouteContext {
  params: Promise<{ id: string }>;
}

async function loadManageable(id: string, user: Parameters<typeof canRead>[0]) {
  const collection = await prisma.documentCollection.findUnique({
    where: { id },
    select: { id: true, visibility: true, ownerId: true },
  });
  if (!collection || !canRead(user, collection)) return { error: notFound("Collection") };
  if (!canManage(user, collection)) {
    return {
      error: NextResponse.json(
        { error: "Only the owner can change this collection" },
        { status: 403 }
      ),
    };
  }
  return { collection };
}

const addItemSchema = z.object({
  documentId: z.string().trim().min(1).max(64),
  /** Exact version to pin; defaults to the document's current version. */
  versionId: z.string().trim().min(1).max(64).optional(),
  note: z.string().trim().max(2000).optional(),
  sortOrder: z.number().int().min(0).max(1_000_000).optional(),
});

/**
 * POST /api/collections/[id]/items — pin an exact document version. The
 * caller must manage the collection AND be able to read the document.
 */
export async function POST(request: Request, context: RouteContext) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;
  const disabled = await libraryDisabledResponse();
  if (disabled) return disabled;
  const { user } = guard;
  const { id } = await context.params;

  const body = await parseValidatedJson(request, addItemSchema);
  if (!body.ok) return body.response;

  const loaded = await loadManageable(id, user);
  if (loaded.error) return loaded.error;

  const doc = await prisma.archivedDocument.findUnique({
    where: { id: body.data.documentId },
    select: { id: true, visibility: true, ownerId: true, currentVersionId: true },
  });
  if (!doc || !canRead(user, doc)) return notFound("Document");

  const versionId = body.data.versionId ?? doc.currentVersionId;
  if (!versionId) {
    return NextResponse.json({ error: "Document has no stored version" }, { status: 409 });
  }
  const version = await prisma.documentVersion.findFirst({
    where: { id: versionId, documentId: doc.id },
    select: { id: true, versionNumber: true },
  });
  if (!version) return notFound("Version");

  const count = await prisma.documentCollectionItem.count({ where: { collectionId: id } });
  if (count >= MAX_ITEMS_PER_COLLECTION) {
    return NextResponse.json({ error: "Collection item limit reached" }, { status: 409 });
  }

  try {
    const item = await prisma.documentCollectionItem.create({
      data: {
        collectionId: id,
        documentId: doc.id,
        versionId: version.id,
        note: body.data.note ?? null,
        sortOrder: body.data.sortOrder ?? count,
      },
      select: {
        id: true,
        collectionId: true,
        documentId: true,
        versionId: true,
        note: true,
        sortOrder: true,
        addedAt: true,
      },
    });
    await prisma.documentCollection.update({ where: { id }, data: { updatedAt: new Date() } });
    return NextResponse.json({ ...item, versionNumber: version.versionNumber }, { status: 201 });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      return NextResponse.json(
        { error: "That version is already pinned in this collection" },
        { status: 409 }
      );
    }
    return internalErrorResponse("collections/add-item", error);
  }
}

/** DELETE /api/collections/[id]/items?itemId=... — unpin one item. */
export async function DELETE(request: Request, context: RouteContext) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;
  const disabled = await libraryDisabledResponse();
  if (disabled) return disabled;
  const { id } = await context.params;
  const itemId = new URL(request.url).searchParams.get("itemId")?.trim();
  if (!itemId) return NextResponse.json({ error: "Missing itemId" }, { status: 400 });

  const loaded = await loadManageable(id, guard.user);
  if (loaded.error) return loaded.error;

  try {
    const result = await prisma.documentCollectionItem.deleteMany({
      where: { id: itemId, collectionId: id },
    });
    if (result.count === 0) return notFound("Item");
  } catch (error) {
    return internalErrorResponse("collections/remove-item", error);
  }
  return new NextResponse(null, { status: 204 });
}
