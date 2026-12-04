import { NextResponse } from "next/server";
import { z } from "zod";

import { parseValidatedJson } from "@/lib/api-helpers";
import { requireUser } from "@/lib/auth-guards";
import { prisma } from "@/lib/db";
import {
  VISIBILITIES,
  canCreateWithVisibility,
  internalErrorResponse,
  libraryDisabledResponse,
  readableWhere,
  type Visibility,
} from "../documents/_lib/access";

export const dynamic = "force-dynamic";

const MAX_COLLECTIONS_PER_USER = 500;

const collectionCreateSchema = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).optional(),
  visibility: z.enum(VISIBILITIES as unknown as [Visibility, ...Visibility[]]).optional(),
});

const collectionSelect = {
  id: true,
  name: true,
  description: true,
  visibility: true,
  ownerId: true,
  createdAt: true,
  updatedAt: true,
  _count: { select: { items: true } },
} as const;

/** GET /api/collections — collections the caller may read (own first). */
export async function GET() {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;
  const disabled = await libraryDisabledResponse();
  if (disabled) return disabled;
  const { user } = guard;

  try {
    const collections = await prisma.documentCollection.findMany({
      where: readableWhere(user),
      orderBy: { updatedAt: "desc" },
      take: 200,
      select: collectionSelect,
    });
    return NextResponse.json({
      collections: collections
        .map(({ _count, ...c }) => ({ ...c, itemCount: _count.items, isOwner: c.ownerId === user.id }))
        .sort((a, b) => Number(b.isOwner) - Number(a.isOwner)),
    });
  } catch (error) {
    return internalErrorResponse("collections/list", error);
  }
}

/**
 * POST /api/collections — every signed-in account (READER+) may create a
 * PRIVATE collection; INTERNAL and PUBLIC collections require EDITOR+.
 */
export async function POST(request: Request) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;
  const disabled = await libraryDisabledResponse();
  if (disabled) return disabled;
  const { user } = guard;

  const body = await parseValidatedJson(request, collectionCreateSchema);
  if (!body.ok) return body.response;
  const visibility: Visibility = body.data.visibility ?? "PRIVATE";

  if (!canCreateWithVisibility(user, visibility)) {
    return NextResponse.json(
      { error: `Only editors can create ${visibility} collections` },
      { status: 403 }
    );
  }

  const owned = await prisma.documentCollection.count({ where: { ownerId: user.id } });
  if (owned >= MAX_COLLECTIONS_PER_USER) {
    return NextResponse.json({ error: "Collection limit reached" }, { status: 409 });
  }

  try {
    const created = await prisma.documentCollection.create({
      data: {
        name: body.data.name,
        description: body.data.description ?? null,
        visibility,
        ownerId: user.id,
      },
      select: collectionSelect,
    });
    const { _count, ...rest } = created;
    return NextResponse.json({ ...rest, itemCount: _count.items }, { status: 201 });
  } catch (error) {
    return internalErrorResponse("collections/create", error);
  }
}
