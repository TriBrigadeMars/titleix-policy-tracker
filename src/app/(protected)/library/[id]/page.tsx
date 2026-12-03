import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { getFeatureConfig } from "@/lib/feature-config";
import { hasRole, isUserRole } from "@/lib/roles";
import { DocumentDetailView, type DocumentTextPage } from "@/components/document-detail-view";
import { libraryVisibleWhere, type LibraryVersionSummary } from "@/components/library-shell";

export const metadata: Metadata = {
  title: "Library Document",
};

export const dynamic = "force-dynamic";

/** Cap on extracted chunks sent to the client in one render. */
const CHUNK_LIMIT = 400;

export default async function LibraryDocumentPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ v?: string | string[] }>;
}) {
  const session = await auth();
  const user = session?.user;
  if (!user?.id) redirect("/sign-in");
  const role = isUserRole(user.role) ? user.role : "READER";

  const features = await getFeatureConfig();
  if (!features.libraryEnabled) {
    return (
      <div className="container mx-auto px-4 py-10">
        <div role="status" className="mx-auto max-w-xl space-y-2 rounded-md border p-6">
          <h1 className="text-xl font-semibold">The document library is turned off</h1>
          <p className="text-sm text-muted-foreground">
            An administrator can enable the Library module in the feature settings.
          </p>
          {hasRole(role, "ADMIN") && (
            <Link href="/admin" className="text-sm underline underline-offset-4">
              Open admin settings
            </Link>
          )}
        </div>
      </div>
    );
  }

  const [{ id }, query] = await Promise.all([params, searchParams]);
  const requestedVersionId = typeof query.v === "string" ? query.v : undefined;

  // Visibility is enforced in the query itself: INTERNAL is EDITOR+ only, and
  // a PRIVATE document owned by someone else is a 404 (not 403).
  const doc = await prisma.archivedDocument.findFirst({
    where: {
      id,
      ...libraryVisibleWhere(user.id, role),
    },
    select: {
      id: true,
      title: true,
      kind: true,
      visibility: true,
      source: true,
      citation: true,
      publishedAt: true,
      ownerId: true,
      currentVersionId: true,
      versions: {
        orderBy: { versionNumber: "desc" },
        select: {
          id: true,
          versionNumber: true,
          blobSha256: true,
          requestUrl: true,
          finalUrl: true,
          httpStatus: true,
          retrievedAt: true,
          sniffedMime: true,
          extractionStatus: true,
          pageCount: true,
        },
      },
    },
  });
  if (!doc) notFound();

  const versions: LibraryVersionSummary[] = doc.versions.map((v) => ({
    id: v.id,
    versionNumber: v.versionNumber,
    sha256: v.blobSha256,
    requestUrl: v.requestUrl,
    finalUrl: v.finalUrl,
    httpStatus: v.httpStatus,
    retrievedAt: v.retrievedAt.toISOString(),
    sniffedMime: v.sniffedMime,
    extractionStatus: v.extractionStatus,
    pageCount: v.pageCount,
  }));

  const selected =
    (requestedVersionId && versions.find((v) => v.id === requestedVersionId)) ||
    versions.find((v) => v.id === doc.currentVersionId) ||
    versions[0];

  if (!selected) {
    return (
      <div className="container mx-auto space-y-2 px-4 py-6">
        <Link href="/library" className="text-sm text-muted-foreground hover:text-foreground">
          ← Library
        </Link>
        <h1 className="text-2xl font-semibold">{doc.title}</h1>
        <p className="text-sm text-muted-foreground">No version of this document has been captured yet.</p>
      </div>
    );
  }

  const [chunkRows, pinTargets] = await Promise.all([
    // `versionId` comes from the already-authorized document's own versions.
    prisma.documentTextChunk.findMany({
      where: { versionId: selected.id },
      orderBy: { chunkIndex: "asc" },
      take: CHUNK_LIMIT + 1,
      select: { chunkIndex: true, pageNumber: true, content: true },
    }),
    prisma.documentCollection.findMany({
      where: { ownerId: user.id },
      orderBy: { name: "asc" },
      select: { id: true, name: true },
    }),
  ]);

  const pagesTruncated = chunkRows.length > CHUNK_LIMIT;
  const pages: DocumentTextPage[] = chunkRows.slice(0, CHUNK_LIMIT);

  return (
    <DocumentDetailView
      document={{
        id: doc.id,
        title: doc.title,
        kind: doc.kind,
        visibility: doc.visibility,
        source: doc.source,
        citation: doc.citation,
        publishedAt: doc.publishedAt?.toISOString() ?? null,
        isOwner: doc.ownerId === user.id,
        latest: versions[0] ?? null,
      }}
      versions={versions}
      selectedVersion={selected}
      pages={pages}
      pagesTruncated={pagesTruncated}
      pinTargets={pinTargets}
    />
  );
}
