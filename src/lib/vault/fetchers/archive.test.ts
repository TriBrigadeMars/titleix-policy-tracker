import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  transaction: vi.fn(),
  tx: {
    storedBlob: { upsert: vi.fn() },
    archivedDocument: { create: vi.fn(), update: vi.fn() },
    documentVersion: { findFirst: vi.fn(), create: vi.fn() },
    documentTextChunk: { createMany: vi.fn() },
  },
  put: vi.fn(),
  extract: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: { $transaction: m.transaction } }));
vi.mock("../blob-store", () => ({ getBlobStore: () => ({ put: m.put }) }));
vi.mock("../extract", () => ({ extractDocumentText: m.extract }));

import { archiveFetchedFile, type FetchedDocumentFile } from "./index";

const PDF = Buffer.from("%PDF-1.7\n%%EOF\n");
const SHA = createHash("sha256").update(PDF).digest("hex");

function file(overrides: Partial<FetchedDocumentFile> = {}): FetchedDocumentFile {
  return {
    data: PDF,
    sha256: SHA,
    sizeBytes: PDF.byteLength,
    sniffedMime: "application/pdf",
    declaredMime: "application/pdf",
    requestUrl: "https://www.ed.gov/dcl.pdf",
    finalUrl: "https://www.ed.gov/dcl.pdf",
    httpStatus: 200,
    etag: '"v1"',
    retrievedAt: new Date("2026-12-03T00:00:00Z"),
    upstreamHash: "up-1",
    ...overrides,
  };
}

const EXTRACTION = {
  status: "EXTRACTED",
  pageCount: 2,
  wordCount: 10,
  chunks: [
    { chunkIndex: 0, pageNumber: 1, content: "Title IX" },
    { chunkIndex: 1, pageNumber: 2, content: "Nondiscrimination" },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  m.put.mockResolvedValue({
    sha256: SHA,
    sizeBytes: PDF.byteLength,
    storageKind: "FS",
    storageKey: `sha256/${SHA.slice(0, 2)}/${SHA}`,
  });
  m.extract.mockResolvedValue(EXTRACTION);
  m.transaction.mockImplementation(async (cb: (tx: unknown) => unknown) => cb(m.tx));
  m.tx.archivedDocument.create.mockResolvedValue({ id: "doc-1" });
  m.tx.archivedDocument.update.mockResolvedValue({ id: "doc-1" });
  m.tx.documentVersion.findFirst.mockResolvedValue(null);
  m.tx.documentVersion.create.mockResolvedValue({ id: "ver-1" });
  m.tx.documentTextChunk.createMany.mockResolvedValue({ count: 2 });
});

describe("archiveFetchedFile", () => {
  it("writes blob, document, provenance, chunks and currentVersionId in one transaction", async () => {
    const result = await archiveFetchedFile({
      file: file(),
      newDocument: {
        title: "Dear Colleague Letter",
        kind: "GUIDANCE",
        visibility: "INTERNAL",
        ownerId: "editor-1",
        source: "url",
        sourceId: "https://www.ed.gov/dcl.pdf",
        citation: "DCL 2024",
        instrumentIds: ["inst-1"],
        jurisdictionIds: ["jur-1"],
      },
    });

    expect(result).toEqual({
      documentId: "doc-1",
      versionId: "ver-1",
      versionNumber: 1,
      sha256: SHA,
      extractionStatus: "EXTRACTED",
      chunkCount: 2,
    });
    expect(m.put).toHaveBeenCalledWith(PDF);
    expect(m.transaction).toHaveBeenCalledTimes(1);

    const blobUpsert = m.tx.storedBlob.upsert.mock.calls[0][0];
    expect(blobUpsert).toMatchObject({
      where: { sha256: SHA },
      create: { sha256: SHA, mimeType: "application/pdf" },
      update: { deletedAt: null },
    });
    expect(blobUpsert.create.lastReferencedAt).toBeInstanceOf(Date);

    const docCreate = m.tx.archivedDocument.create.mock.calls[0][0].data;
    expect(docCreate).toMatchObject({
      title: "Dear Colleague Letter",
      kind: "GUIDANCE",
      visibility: "INTERNAL",
      ownerId: "editor-1",
      source: "url",
      sourceId: "https://www.ed.gov/dcl.pdf",
      citation: "DCL 2024",
    });
    expect(docCreate.instruments.create).toEqual([{ instrumentId: "inst-1" }]);
    expect(docCreate.jurisdictions.create).toEqual([{ jurisdictionId: "jur-1" }]);

    const versionCreate = m.tx.documentVersion.create.mock.calls[0][0].data;
    expect(versionCreate).toMatchObject({
      documentId: "doc-1",
      versionNumber: 1,
      blobSha256: SHA,
      requestUrl: "https://www.ed.gov/dcl.pdf",
      finalUrl: "https://www.ed.gov/dcl.pdf",
      httpStatus: 200,
      etag: '"v1"',
      sniffedMime: "application/pdf",
      upstreamHash: "up-1",
      extractionStatus: "EXTRACTED",
      pageCount: 2,
      wordCount: 10,
    });
    expect(m.tx.documentTextChunk.createMany.mock.calls[0][0].data).toEqual([
      { versionId: "ver-1", chunkIndex: 0, pageNumber: 1, content: "Title IX" },
      { versionId: "ver-1", chunkIndex: 1, pageNumber: 2, content: "Nondiscrimination" },
    ]);
    expect(m.tx.archivedDocument.update.mock.calls[0][0]).toEqual({
      where: { id: "doc-1" },
      data: { currentVersionId: "ver-1" },
    });
  });

  it("appends the next version number when a document already exists", async () => {
    m.tx.documentVersion.findFirst.mockResolvedValue({ versionNumber: 3 });
    const result = await archiveFetchedFile({ file: file(), documentId: "doc-9" });
    expect(result.versionNumber).toBe(4);
    expect(m.tx.archivedDocument.create).not.toHaveBeenCalled();
    expect(m.tx.documentVersion.create.mock.calls[0][0].data.documentId).toBe("doc-9");
  });

  it("records a FAILED extraction without chunks instead of aborting the archive", async () => {
    m.extract.mockRejectedValue(new Error("PDF is encrypted"));
    const result = await archiveFetchedFile({
      file: file(),
      newDocument: { title: "x", kind: "OTHER", visibility: "PRIVATE", ownerId: "reader-1" },
    });
    expect(result).toMatchObject({ extractionStatus: "FAILED", chunkCount: 0 });
    expect(m.tx.documentTextChunk.createMany).not.toHaveBeenCalled();
    expect(m.tx.documentVersion.create.mock.calls[0][0].data.extractionStatus).toBe("FAILED");
  });

  it("refuses bytes whose hash the blob store did not produce", async () => {
    m.put.mockResolvedValue({
      sha256: "0".repeat(64),
      sizeBytes: PDF.byteLength,
      storageKind: "FS",
      storageKey: "sha256/x",
    });
    await expect(
      archiveFetchedFile({
        file: file(),
        newDocument: { title: "x", kind: "OTHER", visibility: "PRIVATE", ownerId: "reader-1" },
      })
    ).rejects.toThrow(/hash does not match/);
    expect(m.transaction).not.toHaveBeenCalled();
  });

  it("requires a target document", async () => {
    await expect(archiveFetchedFile({ file: file() })).rejects.toThrow(/documentId or newDocument/);
  });
});
