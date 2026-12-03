import { NextResponse } from "next/server";

import { requireUser } from "@/lib/auth-guards";
import { getBlobStore } from "@/lib/vault/blob-store";
import { importsDisabledResponse, internalErrorResponse, prismaNotFoundResponse } from "../../_lib/access";
import { loadImportForUser } from "../../_lib/load";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface RouteContext {
  params: Promise<{ id: string }>;
}

const DOWNLOAD_HEADERS = {
  "Content-Type": "text/csv; charset=utf-8",
  "Content-Disposition": 'attachment; filename="import-errors.csv"',
  // The file is user-supplied-row content: never let a browser sniff it into
  // HTML and never let it render as anything but a download.
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "sandbox; default-src 'none'",
  "Cache-Control": "no-store",
} as const;

/**
 * GET /api/imports/[id]/errors — download the rejected rows from the last
 * preview as `errors.csv`.
 *
 * Served as an attachment with `nosniff`, so a dataset containing HTML in a
 * cell can never execute in the app's origin.
 */
export async function GET(_request: Request, context: RouteContext) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;

  const disabled = await importsDisabledResponse();
  if (disabled) return disabled;

  const { id } = await context.params;

  try {
    const loaded = await loadImportForUser(guard.user, id);
    if (!loaded.ok) return loaded.response;
    const { errorsBlobSha256 } = loaded.value;

    if (!errorsBlobSha256) {
      return NextResponse.json(
        { error: "This import has no rejected rows" },
        { status: 404 }
      );
    }

    const bytes = await getBlobStore().get(errorsBlobSha256);
    if (!bytes) {
      return NextResponse.json(
        { error: "The error report is no longer available" },
        { status: 404 }
      );
    }

    return new NextResponse(new Uint8Array(bytes), {
      status: 200,
      headers: DOWNLOAD_HEADERS,
    });
  } catch (error) {
    const missing = prismaNotFoundResponse(error);
    if (missing) return missing;
    return internalErrorResponse("imports/errors", error);
  }
}
