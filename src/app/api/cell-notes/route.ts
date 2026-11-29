import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { requireUser, requireRole } from "@/lib/auth-guards";
import { parseComparisonQuery } from "@/lib/search-params";
import {
  cellNoteInclude,
  getCellNotesForComparison,
} from "@/lib/queries";
import { cellNoteUpsertSchema } from "@/lib/validation";
import {
  extractRequiredId,
  isForeignKeyError,
  parseValidatedJson,
} from "@/lib/api-helpers";

export async function GET(request: Request) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;

  const parsed = parseComparisonQuery(new URL(request.url).searchParams);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }

  const cellNotes = await getCellNotesForComparison(parsed);
  return NextResponse.json(cellNotes);
}

/**
 * Create or replace the note for one (jurisdiction, issue tag) cell.
 *
 * `CellNote` is unique on that pair, so this is an upsert rather than a
 * create/update split. `authorId` always comes from the session and never from
 * the request body.
 */
export async function PUT(request: Request) {
  const guard = await requireRole("EDITOR");
  if (!guard.ok) return guard.response;

  const parsed = await parseValidatedJson(request, cellNoteUpsertSchema);
  if (!parsed.ok) return parsed.response;

  const { jurisdictionId, issueTagId, body } = parsed.data;

  try {
    const cellNote = await prisma.cellNote.upsert({
      where: { jurisdictionId_issueTagId: { jurisdictionId, issueTagId } },
      create: { jurisdictionId, issueTagId, body, authorId: guard.user.id },
      // authorId is deliberately absent: the cell keeps crediting whoever first
      // wrote it, and updatedAt is what signals a later revision.
      update: { body },
      include: cellNoteInclude,
    });

    return NextResponse.json(cellNote);
  } catch (error) {
    if (isForeignKeyError(error)) {
      return NextResponse.json(
        { error: "Unknown jurisdiction or issue tag" },
        { status: 400 }
      );
    }
    throw error;
  }
}

/** Remove a cell note. Requires EDITOR. */
export async function DELETE(request: Request) {
  const guard = await requireRole("EDITOR");
  if (!guard.ok) return guard.response;

  const id = extractRequiredId(request);
  if (!id) {
    return NextResponse.json({ error: "Missing id" }, { status: 400 });
  }

  // deleteMany rather than delete: it reports a count instead of throwing when
  // the id is already gone.
  const { count } = await prisma.cellNote.deleteMany({ where: { id } });
  if (count === 0) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  return new NextResponse(null, { status: 204 });
}
