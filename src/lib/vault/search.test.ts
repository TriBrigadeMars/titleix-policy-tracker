import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";

/**
 * Real FTS against in-memory PGlite with the checked-in migrations (generated
 * tsvector + GIN), including visibility authorization.
 */
const { holder } = vi.hoisted(() => ({
  holder: { prisma: null as unknown as PrismaClient },
}));

vi.mock("@/lib/db", () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, key) {
        const client = holder.prisma as unknown as Record<string | symbol, unknown>;
        const value = client[key];
        return typeof value === "function" ? value.bind(client) : value;
      },
    }
  ),
}));

import {
  bootstrapLocalPGlite,
  type LocalDatabaseHandle,
} from "@/lib/local-runtime/pglite-bootstrap";
import { extractDocumentText } from "./extract";
import { renderSnippet, searchVaultDocuments, visibilityFilter } from "./search";

let handle: LocalDatabaseHandle;
let db: PrismaClient;
const ids: Record<string, string> = {};

async function addDoc(opts: {
  key: string;
  title: string;
  kind: "STATUTE" | "GUIDANCE" | "REPORT";
  visibility: "PUBLIC" | "INTERNAL" | "PRIVATE";
  ownerId?: string;
  text: string;
  citation?: string;
  oldVersionText?: string;
}) {
  const sha = (n: number) => `${opts.key}${n}`.padEnd(64, "0").replace(/[^0-9a-f]/g, "a");
  const doc = await db.archivedDocument.create({
    data: {
      title: opts.title,
      kind: opts.kind,
      visibility: opts.visibility,
      ownerId: opts.ownerId,
      citation: opts.citation,
    },
  });
  let versionNumber = 0;
  let currentId = "";
  for (const text of [opts.oldVersionText, opts.text]) {
    if (text === undefined) continue;
    versionNumber += 1;
    const blob = sha(versionNumber);
    await db.storedBlob.create({
      data: { sha256: blob, sizeBytes: text.length, mimeType: "text/plain", storageKey: `objects/${blob.slice(0, 2)}/${blob}` },
    });
    const v = await db.documentVersion.create({
      data: { documentId: doc.id, versionNumber, blobSha256: blob, sniffedMime: "text/plain" },
    });
    const ex = await extractDocumentText(Buffer.from(text), "text/plain");
    await db.documentTextChunk.createMany({
      data: ex.chunks.map((c) => ({ versionId: v.id, chunkIndex: c.chunkIndex, pageNumber: c.pageNumber, content: c.content })),
    });
    currentId = v.id;
  }
  await db.archivedDocument.update({ where: { id: doc.id }, data: { currentVersionId: currentId } });
  ids[opts.key] = doc.id;
}

beforeAll(async () => {
  handle = await bootstrapLocalPGlite({ inMemory: true, seedOnFirstRun: false });
  db = handle.prisma;
  holder.prisma = db;

  const alice = await db.user.create({ data: { email: "alice@example.test", role: "READER" } });
  const bob = await db.user.create({ data: { email: "bob@example.test", role: "EDITOR" } });
  ids.alice = alice.id;
  ids.bob = bob.id;

  await addDoc({
    key: "a1", title: "Public statute", kind: "STATUTE", visibility: "PUBLIC",
    citation: "20 U.S.C. § 1681",
    oldVersionText: "Superseded athletics language about scholarships.",
    text: "No person shall, on the basis of sex, be excluded from participation in athletics programs.",
  });
  await addDoc({
    key: "b2", title: "Internal guidance memo", kind: "GUIDANCE", visibility: "INTERNAL",
    text: "Athletics compliance checklist for <script>alert(1)</script> coaches.",
  });
  await addDoc({
    key: "c3", title: "Alice private notes", kind: "REPORT", visibility: "PRIVATE", ownerId: alice.id,
    text: "Alice's athletics research notes.",
  });
  await addDoc({
    key: "d4", title: "Bob private notes", kind: "REPORT", visibility: "PRIVATE", ownerId: bob.id,
    text: "Bob's athletics research notes.",
  });
}, 120_000);

afterAll(async () => {
  await handle?.close();
});

const titles = (hits: Array<{ title: string }>) => hits.map((h) => h.title).sort();

describe("searchVaultDocuments", () => {
  it("anonymous users see PUBLIC documents only", async () => {
    const hits = await searchVaultDocuments({ query: "athletics" });
    expect(titles(hits)).toEqual(["Public statute"]);
    const hit = hits[0];
    expect(hit.documentId).toBe(ids.a1);
    expect(hit.kind).toBe("STATUTE");
    expect(hit.citation).toBe("20 U.S.C. § 1681");
    expect(hit.pageNumber).toBeNull();
    expect(hit.rank).toBeGreaterThan(0);
    expect(hit.snippet).toContain("<mark>athletics</mark>");
  });

  it("an EDITOR/ADMIN role without a user id is treated as anonymous", async () => {
    const hits = await searchVaultDocuments({ query: "athletics", userRole: "ADMIN" });
    expect(titles(hits)).toEqual(["Public statute"]);
  });

  it("READER sees PUBLIC plus their own PRIVATE documents", async () => {
    const hits = await searchVaultDocuments({ query: "athletics", userId: ids.alice, userRole: "READER" });
    expect(titles(hits)).toEqual(["Alice private notes", "Public statute"]);
  });

  it("EDITOR sees PUBLIC, INTERNAL and only their own PRIVATE documents", async () => {
    const hits = await searchVaultDocuments({ query: "athletics", userId: ids.bob, userRole: "EDITOR" });
    expect(titles(hits)).toEqual(["Bob private notes", "Internal guidance memo", "Public statute"]);
  });

  it("ADMIN sees everything", async () => {
    const hits = await searchVaultDocuments({ query: "athletics", userId: "admin-id", userRole: "ADMIN" });
    expect(hits).toHaveLength(4);
  });

  it("only searches the current version of a document", async () => {
    const hits = await searchVaultDocuments({ query: "scholarships", userId: "admin-id", userRole: "ADMIN" });
    expect(hits).toEqual([]);
  });

  it("supports websearch syntax, kind filters and pagination", async () => {
    const admin = { userId: "admin-id", userRole: "ADMIN" };
    const phrase = await searchVaultDocuments({ ...admin, query: '"research notes" -bob' });
    expect(titles(phrase)).toEqual(["Alice private notes"]);
    const reports = await searchVaultDocuments({ ...admin, query: "athletics", kind: "report" });
    expect(titles(reports)).toEqual(["Alice private notes", "Bob private notes"]);
    expect(await searchVaultDocuments({ ...admin, query: "athletics", kind: "NOT_A_KIND" })).toEqual([]);
    const page1 = await searchVaultDocuments({ ...admin, query: "athletics", limit: 2 });
    const page2 = await searchVaultDocuments({ ...admin, query: "athletics", limit: 2, offset: 2 });
    expect(page1).toHaveLength(2);
    expect(page2).toHaveLength(2);
    expect(new Set([...page1, ...page2].map((h) => h.documentId)).size).toBe(4);
  });

  it("escapes HTML in snippets and treats hostile input as data", async () => {
    const hits = await searchVaultDocuments({ query: "compliance", userId: ids.bob, userRole: "EDITOR" });
    expect(hits).toHaveLength(1);
    expect(hits[0].snippet).not.toContain("<script>");
    // ts_headline's parser drops tag tokens; any markup that survives is
    // escaped by renderSnippet (unit-tested below).
    expect(hits[0].snippet.replace(/<\/?mark>/g, "")).not.toMatch(/[<>]/);
    expect(
      await searchVaultDocuments({ query: "'); DROP TABLE archived_documents; --" })
    ).toEqual([]);
    expect(await db.archivedDocument.count()).toBe(4);
    expect(await searchVaultDocuments({ query: "   " })).toEqual([]);
    expect(await searchVaultDocuments({ query: "athletics", userId: ids.alice, userRole: "READER", limit: -5 })).toHaveLength(1);
    expect(
      await searchVaultDocuments({
        query: "athletics",
        userId: ids.alice,
        userRole: "READER",
        limit: 10_000,
        offset: -3,
      })
    ).toHaveLength(2);
  });

  it("returns [] cleanly for blank and punctuation-only queries", async () => {
    const admin = { userId: "admin-id", userRole: "ADMIN" };
    for (const q of ["", "   ", "\u00a0", "!!!", "--", '""', "...", ".", "(", ")", "'", "\\", "a OR"]) {
      expect(await searchVaultDocuments({ ...admin, query: q })).toEqual([]);
    }
    // Sanity: a real word still matches after those no-ops.
    expect((await searchVaultDocuments({ ...admin, query: "athletics" })).length).toBe(4);
  });

  it("does not leak INTERNAL documents to a READER", async () => {
    const hits = await searchVaultDocuments({
      query: "compliance",
      userId: ids.alice,
      userRole: "READER",
    });
    expect(hits).toEqual([]);
  });
});

describe("helpers", () => {
  it("renderSnippet escapes markup before inserting highlights", () => {
    expect(renderSnippet("a <b>x</b> & 'q'")).toBe(
      "a &lt;b&gt;<mark>x</mark>&lt;/b&gt; &amp; &#39;q&#39;"
    );
  });

  it("visibilityFilter binds the user id as a parameter", () => {
    const sql = visibilityFilter("x' OR 1=1 --", "READER");
    expect(sql.sql).not.toContain("OR 1=1");
    expect(sql.values).toEqual(["x' OR 1=1 --"]);
  });
});
