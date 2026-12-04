import { NextResponse } from "next/server";

import { requireUser } from "@/lib/auth-guards";
import { prisma } from "@/lib/db";
import {
  canRead,
  internalErrorResponse,
  libraryDisabledResponse,
  notFound,
} from "../../_lib/access";
import {
  citableDocumentSelect,
  citableVersionSelect,
  parseExportFormat,
  renderExport,
} from "../../_lib/citation";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface RouteContext {
  params: Promise<{ id: string }>;
}

/**
 * GET /api/documents/[id]/export?format=bluebook|bibtex|csl|zip[&versionId=]
 * Defaults to the current version.
 */
export async function GET(request: Request, context: RouteContext) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;
  const disabled = await libraryDisabledResponse();
  if (disabled) return disabled;
  const { id } = await context.params;
  const params = new URL(request.url).searchParams;

  const format = parseExportFormat(params.get("format"));
  if (!format) {
    return NextResponse.json(
      { error: "format must be one of bluebook, bibtex, csl, zip" },
      { status: 400 }
    );
  }

  try {
    const doc = await prisma.archivedDocument.findUnique({
      where: { id },
      select: { ...citableDocumentSelect, currentVersionId: true },
    });
    if (!doc || !canRead(guard.user, doc)) return notFound();

    const versionId = params.get("versionId")?.trim() || doc.currentVersionId;
    const version = versionId
      ? await prisma.documentVersion.findFirst({
          where: { id: versionId, documentId: doc.id },
          select: citableVersionSelect,
        })
      : null;
    if (params.get("versionId") && !version) return notFound("Version");
    if (format === "zip" && !version) {
      return NextResponse.json({ error: "Document has no stored version" }, { status: 409 });
    }

    return await renderExport(format, [{ doc, version }], doc.title);
  } catch (error) {
    // ZIP export reads blobs from disk; fs errors carry paths.
    return internalErrorResponse("documents/export", error);
  }
}
