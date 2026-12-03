import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { requireRole } from "@/lib/auth-guards";
import {
  instrumentWithNotesInclude,
  toInstrument,
} from "@/lib/queries";
import { DEFAULT_PILLAR_ID, preserveLegacyTitleIxTriage } from "@/lib/triage";
import { formatIssues, instrumentTriageSchema } from "@/lib/validation";

class CrossPillarTagError extends Error {}

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function PATCH(request: Request, context: RouteContext) {
  const guard = await requireRole("EDITOR");
  if (!guard.ok) return guard.response;

  const { id } = await context.params;
  if (!id) {
    return NextResponse.json({ error: "Missing instrument id" }, { status: 400 });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = instrumentTriageSchema.safeParse(payload);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid request body", issues: formatIssues(parsed.error) },
      { status: 400 }
    );
  }

  const {
    triageStatus,
    relevanceConfidence,
    issueTagIds,
    settings,
    stance,
    commentsCloseAt,
  } = parsed.data;
  const pillarId = parsed.data.pillarId ?? DEFAULT_PILLAR_ID;

  // Deduplicate issue tag IDs before syncing
  const uniqueIssueTagIds = [...new Set(issueTagIds)];

  try {
    const updated = await prisma.$transaction(async (tx) => {
      // First ensure the instrument exists
      const existing = await tx.instrument.findUnique({
        where: { id },
        select: { id: true, triageStatus: true, relevanceConfidence: true },
      });
      if (!existing) {
        return null;
      }

      // Every submitted tag must belong to this pillar. Unknown ids fall
      // through to the FK (P2003 → 400) as before.
      if (uniqueIssueTagIds.length > 0) {
        const foreign = await tx.issueTag.count({
          where: { id: { in: uniqueIssueTagIds }, pillarId: { not: pillarId } },
        });
        if (foreign > 0) {
          throw new CrossPillarTagError();
        }
      }

      // Sync issue tags for THIS pillar only; other pillars' tags survive.
      await tx.instrumentIssueTag.deleteMany({
        where: { instrumentId: id, issueTag: { pillarId } },
      });

      if (uniqueIssueTagIds.length > 0) {
        await tx.instrumentIssueTag.createMany({
          data: uniqueIssueTagIds.map((issueTagId) => ({
            instrumentId: id,
            issueTagId,
          })),
        });
      }

      // A legacy row with no pillar state keeps its Title IX decision when a
      // different pillar is triaged first.
      if (pillarId !== DEFAULT_PILLAR_ID) {
        await preserveLegacyTitleIxTriage(tx, existing);
      }

      await tx.instrumentPillar.upsert({
        where: { instrumentId_pillarId: { instrumentId: id, pillarId } },
        create: {
          instrumentId: id,
          pillarId,
          triageStatus,
          relevanceConfidence: relevanceConfidence ?? null,
          ...(stance ? { stance } : {}),
        },
        update: {
          triageStatus,
          relevanceConfidence: relevanceConfidence ?? null,
          ...(stance ? { stance } : {}),
        },
      });

      const instrumentData: Prisma.InstrumentUpdateInput = {};
      // Write-through to the legacy Title IX columns until the Phase 5 cleanup.
      if (pillarId === DEFAULT_PILLAR_ID) {
        instrumentData.triageStatus = triageStatus;
        instrumentData.relevanceConfidence = relevanceConfidence ?? null;
        if (stance) instrumentData.stance = stance;
      }
      if (settings !== undefined) instrumentData.settings = settings;
      if (commentsCloseAt !== undefined) {
        instrumentData.commentsCloseAt = commentsCloseAt ? new Date(commentsCloseAt) : null;
      }

      return tx.instrument.update({
        where: { id },
        data: instrumentData,
        include: instrumentWithNotesInclude,
      });
    });

    if (!updated) {
      return NextResponse.json(
        { error: "Instrument not found" },
        { status: 404 }
      );
    }

    return NextResponse.json(toInstrument(updated, pillarId));
  } catch (error) {
    if (error instanceof CrossPillarTagError) {
      return NextResponse.json(
        { error: "Issue tag belongs to a different pillar" },
        { status: 400 }
      );
    }
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2003"
    ) {
      return NextResponse.json(
        { error: "Unknown issue tag" },
        { status: 400 }
      );
    }
    throw error;
  }
}
