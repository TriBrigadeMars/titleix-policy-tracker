/**
 * Upstream fetcher dispatch + archiving into the vault.
 *
 * `archiveFetchedFile` is the single write path for new document bytes:
 * blob -> `StoredBlob` upsert -> `ArchivedDocument` (create or reuse) ->
 * immutable `DocumentVersion` (provenance) -> `DocumentTextChunk` rows ->
 * `currentVersionId`. The StoredBlob row is upserted in the same transaction
 * as the version that references it (see `gcUnreferencedBlobs`).
 */
import { prisma } from "@/lib/db";
import { getBlobStore, type BlobStore } from "../blob-store";
import { extractDocumentText } from "../extract";
import { fetchCongressBillText } from "./congress";
import { fetchCourtListenerRecapDocument } from "./courtlistener";
import { fetchFederalRegisterDocument } from "./federal-register";
import { fetchLegiScanBill } from "./legiscan";
import { fetchOpenStatesBill } from "./openstates";
import { captureUrl } from "./url-capture";
import {
  FetcherError,
  type DocumentKind,
  type FetchOptions,
  type FetchedDocumentFile,
  type UpstreamFetchResult,
  type UpstreamSource,
} from "./types";

export * from "./types";
export { fetchLegiScanBill } from "./legiscan";
export { fetchCongressBillText, parseCongressSourceId } from "./congress";
export { fetchOpenStatesBill } from "./openstates";
export { fetchFederalRegisterDocument } from "./federal-register";
export { fetchCourtListenerRecapDocument, getCourtListenerDocket } from "./courtlistener";
export { captureUrl } from "./url-capture";

export const UPSTREAM_SOURCES: readonly Exclude<UpstreamSource, "url">[] = [
  "legiscan",
  "congress",
  "openstates",
  "federal-register",
  "courtlistener",
];

export function fetchUpstreamDocument(
  source: UpstreamSource,
  sourceId: string,
  options: FetchOptions = {}
): Promise<UpstreamFetchResult> {
  switch (source) {
    case "legiscan":
      return fetchLegiScanBill(sourceId, options);
    case "congress":
      return fetchCongressBillText(sourceId, options);
    case "openstates":
      return fetchOpenStatesBill(sourceId, options);
    case "federal-register":
      return fetchFederalRegisterDocument(sourceId, options);
    case "courtlistener":
      return fetchCourtListenerRecapDocument(sourceId, options);
    case "url":
      return captureUrl(sourceId, options);
    default:
      throw new FetcherError("UNKNOWN_SOURCE", `Unknown upstream source "${String(source)}"`, 400);
  }
}

export type DocVisibilityValue = "PRIVATE" | "INTERNAL" | "PUBLIC";

export interface NewDocumentInput {
  title: string;
  kind: DocumentKind;
  visibility: DocVisibilityValue;
  ownerId: string | null;
  source?: string | null;
  sourceId?: string | null;
  citation?: string | null;
  publishedAt?: Date | null;
  metadata?: Record<string, unknown> | null;
  instrumentIds?: string[];
  jurisdictionIds?: string[];
}

export interface ArchiveInput {
  file: FetchedDocumentFile;
  /** Append a version to this document... */
  documentId?: string;
  /** ...or create a new one. */
  newDocument?: NewDocumentInput;
}

export interface ArchiveResult {
  documentId: string;
  versionId: string;
  versionNumber: number;
  sha256: string;
  extractionStatus: string;
  chunkCount: number;
}

export async function archiveFetchedFile(
  input: ArchiveInput,
  deps: { blobStore?: BlobStore } = {}
): Promise<ArchiveResult> {
  if (!input.documentId && !input.newDocument) {
    throw new Error("archiveFetchedFile: documentId or newDocument is required");
  }
  const { file } = input;
  const store = deps.blobStore ?? getBlobStore();
  const blob = await store.put(file.data);
  if (blob.sha256 !== file.sha256) {
    throw new Error("archiveFetchedFile: blob store hash does not match captured bytes");
  }

  let extraction: Awaited<ReturnType<typeof extractDocumentText>>;
  try {
    extraction = await extractDocumentText(file.data, file.sniffedMime);
  } catch {
    extraction = { status: "FAILED", pageCount: null, wordCount: 0, chunks: [] };
  }

  return prisma.$transaction(async (tx) => {
    const now = new Date();
    await tx.storedBlob.upsert({
      where: { sha256: blob.sha256 },
      create: {
        sha256: blob.sha256,
        sizeBytes: blob.sizeBytes,
        mimeType: file.sniffedMime,
        storageKind: blob.storageKind,
        storageKey: blob.storageKey,
        lastReferencedAt: now,
      },
      update: { lastReferencedAt: now, deletedAt: null },
    });

    let documentId = input.documentId;
    if (!documentId) {
      const nd = input.newDocument!;
      const created = await tx.archivedDocument.create({
        data: {
          title: nd.title.slice(0, 500),
          kind: nd.kind,
          visibility: nd.visibility,
          ownerId: nd.ownerId,
          source: nd.source ?? null,
          sourceId: nd.sourceId ?? null,
          citation: nd.citation ?? null,
          publishedAt: nd.publishedAt ?? null,
          metadata: (nd.metadata ?? undefined) as never,
          instruments: nd.instrumentIds?.length
            ? { create: nd.instrumentIds.map((instrumentId) => ({ instrumentId })) }
            : undefined,
          jurisdictions: nd.jurisdictionIds?.length
            ? { create: nd.jurisdictionIds.map((jurisdictionId) => ({ jurisdictionId })) }
            : undefined,
        },
        select: { id: true },
      });
      documentId = created.id;
    }

    const last = await tx.documentVersion.findFirst({
      where: { documentId },
      orderBy: { versionNumber: "desc" },
      select: { versionNumber: true },
    });
    const versionNumber = (last?.versionNumber ?? 0) + 1;

    const version = await tx.documentVersion.create({
      data: {
        documentId,
        versionNumber,
        blobSha256: blob.sha256,
        requestUrl: file.requestUrl || null,
        finalUrl: file.finalUrl || null,
        httpStatus: file.httpStatus || null,
        etag: file.etag,
        retrievedAt: file.retrievedAt,
        sniffedMime: file.sniffedMime,
        upstreamHash: file.upstreamHash,
        extractionStatus: extraction.status,
        pageCount: extraction.pageCount,
        wordCount: extraction.wordCount,
      },
      select: { id: true },
    });

    if (extraction.chunks.length > 0) {
      await tx.documentTextChunk.createMany({
        data: extraction.chunks.map((c) => ({
          versionId: version.id,
          chunkIndex: c.chunkIndex,
          pageNumber: c.pageNumber,
          content: c.content,
        })),
      });
    }

    await tx.archivedDocument.update({
      where: { id: documentId },
      data: { currentVersionId: version.id },
    });

    return {
      documentId,
      versionId: version.id,
      versionNumber,
      sha256: blob.sha256,
      extractionStatus: extraction.status,
      chunkCount: extraction.chunks.length,
    };
  });
}
