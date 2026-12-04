import { NextResponse } from "next/server";

import { requireUser } from "@/lib/auth-guards";
import { prisma } from "@/lib/db";
import { getBlobStore } from "@/lib/vault/blob-store";
import {
  canRead,
  internalErrorResponse,
  libraryDisabledResponse,
  notFound,
} from "../../../../_lib/access";
import { downloadFilename } from "../../../../_lib/citation";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface RouteContext {
  params: Promise<{ id: string; versionId: string }>;
}

/** RFC 6266 filename + filename* so non-ASCII titles survive. */
function contentDisposition(kind: "attachment" | "inline", filename: string): string {
  // Drop CR/LF/NUL and quote/semicolon so neither parameter can inject headers.
  const safe = filename.replace(/[\r\n\0]+/g, "").replace(/[";\\]/g, "_");
  const ascii = safe.replace(/[^\x20-\x7e]/g, "_");
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`;
}

/**
 * GET /api/documents/[id]/versions/[versionId]/download
 *
 * Always an attachment under `Content-Security-Policy: sandbox; default-src
 * 'none'` + `nosniff`, so archived HTML/SVG can never run script on our
 * origin. `?inline=pdf` returns the bytes inline ONLY for sniffed PDFs, for
 * the in-app pdf.js canvas viewer (it reads them with `fetch()`).
 */
export async function GET(request: Request, context: RouteContext) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;
  const disabled = await libraryDisabledResponse();
  if (disabled) return disabled;
  const { id, versionId } = await context.params;

  let version;
  try {
    version = await prisma.documentVersion.findFirst({
      where: { id: versionId, documentId: id },
      select: {
        id: true,
        versionNumber: true,
        blobSha256: true,
        sniffedMime: true,
        finalUrl: true,
        requestUrl: true,
        retrievedAt: true,
        document: { select: { id: true, title: true, visibility: true, ownerId: true } },
      },
    });
  } catch (error) {
    return internalErrorResponse("documents/download", error);
  }
  if (!version || !canRead(guard.user, version.document)) return notFound("Version");

  const inline = new URL(request.url).searchParams.get("inline");
  if (inline !== null && !(inline === "pdf" && version.sniffedMime === "application/pdf")) {
    return NextResponse.json(
      { error: "Inline viewing is only available for PDF documents" },
      { status: 400 }
    );
  }

  let data: Buffer | null;
  try {
    data = await getBlobStore().get(version.blobSha256);
  } catch (error) {
    // Blob-store errors carry filesystem paths; never surface them.
    return internalErrorResponse("documents/download", error);
  }
  if (!data) {
    return NextResponse.json({ error: "Stored file is missing" }, { status: 410 });
  }

  const filename = downloadFilename(version.document, version);
  const isInlinePdf = inline === "pdf";
  const headers: Record<string, string> = {
    "Content-Type": isInlinePdf ? "application/pdf" : "application/octet-stream",
    "Content-Length": String(data.byteLength),
    "Content-Disposition": contentDisposition(isInlinePdf ? "inline" : "attachment", filename),
    "X-Content-Type-Options": "nosniff",
    // Kept on the inline PDF too: pdf.js reads the bytes via fetch(), which
    // CSP does not affect, and a direct navigation stays script-free.
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "Cache-Control": "private, no-store",
    "Cross-Origin-Resource-Policy": "same-origin",
    ETag: `"${version.blobSha256}"`,
  };

  return new Response(new Uint8Array(data), { status: 200, headers });
}
