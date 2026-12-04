import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { requireRole } from "@/lib/auth-guards";
import { parseValidatedJson } from "@/lib/api-helpers";
import { prisma } from "@/lib/db";
import { getFeatureConfig } from "@/lib/feature-config";
import { hasRole, isUserRole } from "@/lib/roles";
import {
  MAX_DB_VIEWS_PER_USER,
  canonicalizeViewQuery,
  savedViewCreateSchema,
} from "@/lib/saved-views";
import {
  listSavedViews,
  savedViewSelect,
  toSavedViewSummary,
  type SavedViewRow,
  type ViewerIdentity,
} from "@/lib/saved-views.server";

export const dynamic = "force-dynamic";

/**
 * GET /api/views — built-in presets, DB presets and public views for
 * everyone, plus the signed-in viewer's own views.
 */
export async function GET() {
  const session = await auth();
  const user = session?.user;
  const viewer: ViewerIdentity | null =
    user?.id && isUserRole(user.role) ? { id: user.id, role: user.role } : null;
  const config = await getFeatureConfig();
  let views: Awaited<ReturnType<typeof listSavedViews>>;
  try {
    views = await listSavedViews(viewer, config.enabledPillarTokens);
  } catch (error) {
    // Prisma errors never reach the client; the menu shows its own notice.
    console.error("[views] list failed:", error);
    return NextResponse.json({ error: "Couldn't load views." }, { status: 500 });
  }
  return NextResponse.json({ views });
}

/**
 * POST /api/views — any signed-in user (READER+) saves a private view.
 * Sharing (`isPublic`) needs EDITOR; curated presets (`isPreset`) need ADMIN.
 */
export async function POST(request: Request) {
  const guard = await requireRole("READER");
  if (!guard.ok) return guard.response;
  const { user } = guard;

  const body = await parseValidatedJson(request, savedViewCreateSchema);
  if (!body.ok) return body.response;
  const { name, description, isPublic = false, isPreset = false } = body.data;

  if (isPreset && !hasRole(user.role, "ADMIN")) {
    return NextResponse.json(
      { error: "Only admins can create curated presets" },
      { status: 403 }
    );
  }
  if (isPublic && !hasRole(user.role, "EDITOR")) {
    return NextResponse.json(
      { error: "Only editors can share views publicly" },
      { status: 403 }
    );
  }

  const query = canonicalizeViewQuery(body.data.query);
  if (query === null) {
    return NextResponse.json({ error: "View query is too long" }, { status: 400 });
  }

  // Count, duplicate check and insert run as one transaction so two racing
  // requests cannot both pass the cap check (the cap stays advisory without
  // a DB constraint, but the check-then-insert window is closed as far as the
  // client connection allows).
  let row: SavedViewRow | null = null;
  let conflict: "cap" | "duplicate" | null = null;
  try {
    await prisma.$transaction(async (tx) => {
      const owned = await tx.savedView.count({ where: { ownerId: user.id } });
      if (owned >= MAX_DB_VIEWS_PER_USER) {
        conflict = "cap";
        return;
      }
      const existing = await tx.savedView.findFirst({
        where: { ownerId: user.id, name, query },
        select: { id: true },
      });
      if (existing) {
        conflict = "duplicate";
        return;
      }
      row = await tx.savedView.create({
        data: {
          name,
          description: description || null,
          query,
          // A preset is always visible to everyone.
          isPreset,
          isPublic: isPublic || isPreset,
          ownerId: user.id,
        },
        select: savedViewSelect,
      });
    });
  } catch (error) {
    console.error("[views] create failed:", error);
    return NextResponse.json(
      { error: "Couldn't save the view. Try again." },
      { status: 500 }
    );
  }

  if (conflict === "cap") {
    return NextResponse.json(
      { error: `You can save up to ${MAX_DB_VIEWS_PER_USER} views. Delete one first.` },
      { status: 409 }
    );
  }
  if (conflict === "duplicate") {
    return NextResponse.json(
      { error: "You already saved this exact view." },
      { status: 409 }
    );
  }
  if (row === null) {
    // Unreachable: the transaction always sets `conflict` or `row`.
    console.error("[views] create produced no row");
    return NextResponse.json(
      { error: "Couldn't save the view. Try again." },
      { status: 500 }
    );
  }

  return NextResponse.json(
    { view: toSavedViewSummary(row, { id: user.id, role: user.role }) },
    { status: 201 }
  );
}
