import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { requireRole } from "@/lib/auth-guards";
import { instrumentNoteCreateSchema } from "@/lib/validation";
import {
  extractRequiredId,
  isForeignKeyError,
  parseValidatedJson,
} from "@/lib/api-helpers";

export async function POST(request: Request) {
  const guard = await requireRole("EDITOR");
  if (!guard.ok) return guard.response;

  const parsed = await parseValidatedJson(request, instrumentNoteCreateSchema);
  if (!parsed.ok) return parsed.response;

  const { instrumentId, body } = parsed.data;

  try {
    const note = await prisma.instrumentNote.create({
      data: {
        instrumentId,
        body,
        authorId: guard.user.id,
      },
      include: {
        author: { select: { id: true, name: true } },
      },
    });

    return NextResponse.json(
      {
        id: note.id,
        instrumentId: note.instrumentId,
        authorId: note.authorId,
        body: note.body,
        createdAt: note.createdAt.toISOString(),
        updatedAt: note.updatedAt.toISOString(),
        author: note.author ? { id: note.author.id, name: note.author.name } : null,
      },
      { status: 201 }
    );
  } catch (error) {
    if (isForeignKeyError(error)) {
      return NextResponse.json(
        { error: "Unknown instrument" },
        { status: 400 }
      );
    }
    throw error;
  }
}

export async function DELETE(request: Request) {
  const guard = await requireRole("EDITOR");
  if (!guard.ok) return guard.response;

  const id = extractRequiredId(request);
  if (!id) {
    return NextResponse.json({ error: "Missing id" }, { status: 400 });
  }

  const { count } = await prisma.instrumentNote.deleteMany({
    where: { id },
  });

  if (count === 0) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  return new NextResponse(null, { status: 204 });
}
