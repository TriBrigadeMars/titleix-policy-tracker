import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth-guards";
import { prisma } from "@/lib/db";
import { findBuiltinPreset, MAX_VIEW_ID_LENGTH } from "@/lib/saved-views";
import {
  canDeleteSavedView,
  canReadSavedView,
  findSavedView,
} from "@/lib/saved-views.server";

interface RouteContext {
  params: Promise<{ id: string }>;
}

/** DELETE /api/views/[id] — the view's owner or an ADMIN. */
export async function DELETE(_request: Request, context: RouteContext) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;

  const { id: rawId } = await context.params;
  const id = rawId?.trim();
  if (!id || id.length > MAX_VIEW_ID_LENGTH) {
    return NextResponse.json({ error: "Missing view id" }, { status: 400 });
  }
  if (findBuiltinPreset(id)) {
    return NextResponse.json(
      { error: "Built-in presets cannot be deleted" },
      { status: 400 }
    );
  }

  let row: Awaited<ReturnType<typeof findSavedView>>;
  try {
    row = await findSavedView(id);
  } catch (error) {
    console.error("[views] lookup failed:", error);
    return NextResponse.json({ error: "Couldn't load the view." }, { status: 500 });
  }
  // Someone else's private view answers 404, not 403, so ids don't leak.
  if (!row || !canReadSavedView(row, guard.user)) {
    return NextResponse.json({ error: "View not found" }, { status: 404 });
  }
  if (!canDeleteSavedView(row, guard.user)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  try {
    await prisma.savedView.deleteMany({ where: { id } });
  } catch (error) {
    console.error("[views] delete failed:", error);
    return NextResponse.json({ error: "Couldn't delete the view." }, { status: 500 });
  }
  return new NextResponse(null, { status: 204 });
}
