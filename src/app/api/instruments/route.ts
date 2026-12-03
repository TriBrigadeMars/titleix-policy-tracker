import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { requireRole, requireUser } from "@/lib/auth-guards";
import {
  getInstrumentsForComparison,
  instrumentWithNotesInclude,
  toInstrument,
} from "@/lib/queries";
import { parseComparisonQuery } from "@/lib/search-params";
import { DEFAULT_PILLAR_ID } from "@/lib/triage";
import { formatIssues, instrumentCreateSchema } from "@/lib/validation";

export async function GET(request: Request) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;

  const parsed = parseComparisonQuery(new URL(request.url).searchParams);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }

  const instruments = await getInstrumentsForComparison(parsed);
  return NextResponse.json(instruments);
}

class CrossPillarTagError extends Error {}

function toDate(value: string | null | undefined): Date | null {
  return value ? new Date(value) : null;
}

/**
 * Manual instrument entry (EDITOR). Creates one `InstrumentPillar` row per
 * requested pillar (default Title IX). The legacy Title IX columns mirror the
 * `title_ix` row when Title IX is among the pillars.
 */
export async function POST(request: Request) {
  const guard = await requireRole("EDITOR");
  if (!guard.ok) return guard.response;

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = instrumentCreateSchema.safeParse(payload);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid request body", issues: formatIssues(parsed.error) },
      { status: 400 }
    );
  }

  const input = parsed.data;
  const pillarIds = input.pillarIds ?? [DEFAULT_PILLAR_ID];
  const triageStatus = input.triageStatus ?? "UNREVIEWED";
  const relevanceConfidence = input.relevanceConfidence ?? null;
  const issueTagIds = [...new Set(input.issueTagIds ?? [])];
  const includesTitleIx = pillarIds.includes(DEFAULT_PILLAR_ID);

  try {
    const created = await prisma.$transaction(async (tx) => {
      if (issueTagIds.length > 0) {
        const foreign = await tx.issueTag.count({
          where: { id: { in: issueTagIds }, pillarId: { notIn: pillarIds } },
        });
        if (foreign > 0) throw new CrossPillarTagError();
      }

      return tx.instrument.create({
        data: {
          jurisdictionId: input.jurisdictionId,
          type: input.type,
          identifier: input.identifier,
          title: input.title,
          status: input.status,
          source: "manual",
          sourceUrl: input.sourceUrl ?? null,
          rawSummary: input.rawSummary ?? null,
          introducedAt: toDate(input.introducedAt),
          passedAt: toDate(input.passedAt),
          effectiveAt: toDate(input.effectiveAt),
          commentsCloseAt: toDate(input.commentsCloseAt),
          settings: input.settings ?? [],
          // Legacy Title IX columns (dropped in Phase 5).
          triageStatus: includesTitleIx ? triageStatus : "UNREVIEWED",
          relevanceConfidence: includesTitleIx ? relevanceConfidence : null,
          ...(includesTitleIx && input.stance ? { stance: input.stance } : {}),
          pillars: {
            create: pillarIds.map((pillarId) => ({
              pillarId,
              triageStatus,
              relevanceConfidence,
              ...(input.stance ? { stance: input.stance } : {}),
            })),
          },
          ...(issueTagIds.length > 0
            ? {
                issueTags: {
                  create: issueTagIds.map((issueTagId) => ({ issueTagId })),
                },
              }
            : {}),
        },
        include: instrumentWithNotesInclude,
      });
    });

    return NextResponse.json(toInstrument(created, pillarIds[0]), {
      status: 201,
    });
  } catch (error) {
    if (error instanceof CrossPillarTagError) {
      return NextResponse.json(
        { error: "Issue tag belongs to a pillar not being created" },
        { status: 400 }
      );
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2002") {
        return NextResponse.json(
          { error: "Instrument already exists" },
          { status: 409 }
        );
      }
      if (error.code === "P2003" || error.code === "P2025") {
        return NextResponse.json(
          { error: "Unknown jurisdiction or issue tag" },
          { status: 400 }
        );
      }
    }
    throw error;
  }
}
