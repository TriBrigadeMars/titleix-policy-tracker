/**
 * Load one `CustomDatasetImport` and the dataset it belongs to, and answer the
 * questions every lifecycle route asks: does it exist, may this user see it, and
 * may this user change it.
 *
 * Reads return 404 (not 403) for datasets the caller cannot see, so a PRIVATE
 * dataset id is not discoverable; a readable dataset the caller does not own is
 * a 403 because there is nothing left to hide.
 */
import { NextResponse } from "next/server";
import type { SessionUser } from "@/lib/auth-guards";
import { prisma } from "@/lib/db";
import { getBlobStore } from "@/lib/vault/blob-store";

import { canManageDataset, canReadDataset, notFound } from "./access";

export interface LoadedImport {
  importId: string;
  datasetId: string;
  status: string;
  rawBlobSha256: string | null;
  errorsBlobSha256: string | null;
  sourceUrl: string | null;
  columnMapping: unknown;
  rowCount: number;
  dataset: {
    id: string;
    slug: string;
    name: string;
    visibility: string;
    ownerId: string;
    approvedAt: Date | null;
    activeImportId: string | null;
    geoKind: string;
  };
}

export async function loadImportForUser(
  user: SessionUser,
  importId: string
): Promise<{ ok: true; value: LoadedImport } | { ok: false; response: NextResponse }> {
  const record = await prisma.customDatasetImport.findUnique({
    where: { id: importId },
    select: {
      id: true,
      datasetId: true,
      status: true,
      rawBlobSha256: true,
      errorsBlobSha256: true,
      sourceUrl: true,
      columnMapping: true,
      rowCount: true,
      dataset: {
        select: {
          id: true,
          slug: true,
          name: true,
          visibility: true,
          ownerId: true,
          approvedAt: true,
          activeImportId: true,
          geoKind: true,
        },
      },
    },
  });
  if (!record) return { ok: false, response: notFound("Import") };

  if (!canReadDataset(user, record.dataset)) {
    return { ok: false, response: notFound("Import") };
  }
  if (!canManageDataset(user, record.dataset)) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Only the dataset owner or an admin can manage this import" },
        { status: 403 }
      ),
    };
  }

  const { dataset, ...rest } = record;
  return {
    ok: true,
    value: {
      importId: rest.id,
      datasetId: rest.datasetId,
      status: rest.status,
      rawBlobSha256: rest.rawBlobSha256,
      errorsBlobSha256: rest.errorsBlobSha256,
      sourceUrl: rest.sourceUrl,
      columnMapping: rest.columnMapping,
      rowCount: rest.rowCount,
      dataset,
    },
  };
}

/** Read a stored blob as UTF-8 text, or null when the object is gone. */
export async function readBlobText(sha256: string | null): Promise<string | null> {
  if (!sha256) return null;
  const bytes = await getBlobStore().get(sha256);
  if (!bytes) return null;
  return new TextDecoder("utf-8").decode(bytes);
}
