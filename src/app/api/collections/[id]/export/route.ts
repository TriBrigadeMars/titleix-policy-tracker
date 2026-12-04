import { NextResponse } from "next/server";

import { requireUser } from "@/lib/auth-guards";
import { prisma } from "@/lib/db";
import { canRead, internalErrorResponse, libraryDisabledResponse, notFound } from "../../../documents/_lib/access";
import {
  citableDocumentSelect,
  citableVersionSelect,
  parseExportFormat,
  renderExport,
} from "../../../documents/_lib/citation";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface RouteContext {
  params: Promise<{ id: string }>;
}

/**
 * GET /api/collections/[id]/export?format=zip|bibtex|csl|bluebook
 *
 * Exports every pinned version (exact `versionId`, so the packet is
 * reproducible). Items whose document the caller may not read are left out;
 * the count is reported in `X-Omitted-Items`.
 */
export async function GET(request: Request, context: RouteContext) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;
  const disabled = await libraryDisabledResponse();
  if (disabled) return disabled;
  const { user } = guard;
  const { id } = await context.params;

  const format = parseExportFormat(new URL(request.url).searchParams.get("format") ?? "zip");
  if (!format) {
    return NextResponse.json(
      { error: "format must be one of zip, bibtex, csl, bluebook" },
      { status: 400 }
    );
  }

  try {
    const collection = await prisma.documentCollection.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        visibility: true,
        ownerId: true,
        items: {
          orderBy: [{ sortOrder: "asc" }, { addedAt: "asc" }],
          select: {
            document: { select: citableDocumentSelect },
            version: { select: citableVersionSelect },
          },
        },
      },
    });
    if (!collection || !canRead(user, collection)) return notFound("Collection");

    const readable = collection.items.filter((item) => canRead(user, item.document));
    const omitted = collection.items.length - readable.length;

    const response = await renderExport(
      format,
      readable.map((item) => ({ doc: item.document, version: item.version })),
      collection.name
    );
    response.headers.set("X-Omitted-Items", String(omitted));
    return response;
  } catch (error) {
    // ZIP export reads blobs from disk; fs errors carry paths.
    return internalErrorResponse("collections/export", error);
  }
}
