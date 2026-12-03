import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { getFeatureConfig } from "@/lib/feature-config";
import { hasRole, isUserRole } from "@/lib/roles";
import {
  LibraryShell,
  libraryVisibleWhere,
  type LibraryCollectionSummary,
  type LibraryDocumentSummary,
  type LibraryRole,
  type LibraryVersionSummary,
} from "@/components/library-shell";

export const metadata: Metadata = {
  title: "Document Library",
};

export const dynamic = "force-dynamic";

const DOCUMENT_LIMIT = 100;

const versionSelect = {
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
} as const;

type VersionRow = {
  id: string;
  versionNumber: number;
  blobSha256: string;
  requestUrl: string | null;
  finalUrl: string | null;
  httpStatus: number | null;
  retrievedAt: Date;
  sniffedMime: string;
  extractionStatus: LibraryVersionSummary["extractionStatus"];
  pageCount: number | null;
};

function toVersion(v: VersionRow): LibraryVersionSummary {
  return {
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
  };
}

function LibraryDisabledNotice({ isAdmin }: { isAdmin: boolean }) {
  return (
    <div className="container mx-auto px-4 py-10">
      <div role="status" className="mx-auto max-w-xl space-y-2 rounded-md border p-6">
        <h1 className="text-xl font-semibold">The document library is turned off</h1>
        <p className="text-sm text-muted-foreground">
          This deployment has not enabled the Library module. An administrator can turn it on in the
          feature settings (it must also be allowed by the deployment&apos;s <code>TITLEIX_MODULES</code>{" "}
          setting, if one is set).
        </p>
        {isAdmin && (
          <p className="text-sm">
            <Link href="/admin" className="underline underline-offset-4">
              Open admin settings
            </Link>
          </p>
        )}
      </div>
    </div>
  );
}

export default async function LibraryPage() {
  // The (protected) layout already redirects anonymous visitors; re-check here
  // because every query below is scoped to this user.
  const session = await auth();
  const user = session?.user;
  if (!user?.id) redirect("/sign-in");
  const role: LibraryRole = isUserRole(user.role) ? user.role : "READER";

  const features = await getFeatureConfig();
  if (!features.libraryEnabled) {
    return <LibraryDisabledNotice isAdmin={hasRole(role, "ADMIN")} />;
  }

  const visibleWhere = libraryVisibleWhere(user.id, role);

  const [docRows, collectionRows] = await Promise.all([
    prisma.archivedDocument.findMany({
      where: visibleWhere,
      orderBy: { updatedAt: "desc" },
      take: DOCUMENT_LIMIT,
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
        versions: { orderBy: { versionNumber: "desc" }, take: 1, select: versionSelect },
      },
    }),
    prisma.documentCollection.findMany({
      // Own collections (any visibility, including PRIVATE) plus shared ones.
      where: visibleWhere,
      orderBy: [{ updatedAt: "desc" }],
      select: {
        id: true,
        name: true,
        description: true,
        visibility: true,
        ownerId: true,
        items: {
          // Only pins whose document this viewer may see.
          where: { document: visibleWhere },
          orderBy: [{ sortOrder: "asc" }, { addedAt: "asc" }],
          select: {
            id: true,
            documentId: true,
            versionId: true,
            document: { select: { title: true } },
            version: { select: { versionNumber: true, blobSha256: true } },
          },
        },
      },
    }),
  ]);

  const documents: LibraryDocumentSummary[] = docRows.map((d) => ({
    id: d.id,
    title: d.title,
    kind: d.kind,
    visibility: d.visibility,
    source: d.source,
    citation: d.citation,
    publishedAt: d.publishedAt?.toISOString() ?? null,
    isOwner: d.ownerId === user.id,
    latest: d.versions[0] ? toVersion(d.versions[0]) : null,
  }));

  const collections: LibraryCollectionSummary[] = collectionRows.map((c) => ({
    id: c.id,
    name: c.name,
    description: c.description,
    visibility: c.visibility,
    isOwner: c.ownerId === user.id,
    items: c.items.map((i) => ({
      id: i.id,
      documentId: i.documentId,
      versionId: i.versionId,
      documentTitle: i.document.title,
      versionNumber: i.version.versionNumber,
      sha256: i.version.blobSha256,
    })),
  }));

  return (
    <LibraryShell
      documents={documents}
      collections={collections}
      role={role}
      customImportsEnabled={features.customImportsEnabled}
    />
  );
}
