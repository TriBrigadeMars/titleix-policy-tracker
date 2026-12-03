/**
 * Access rules and gating shared by the custom data piping routes
 * (`/api/imports/**` and `/api/custom-datasets/**`).
 *
 * Visibility mirrors the vault (`src/app/api/documents/_lib/access.ts`) with one
 * extra rule that only applies to datasets: a `PUBLIC` dataset is readable only
 * once an ADMIN has approved it (`approvedAt` is set). Requesting `PUBLIC`
 * without ADMIN therefore stores `INTERNAL` (editors) or `PRIVATE` (readers)
 * until approval — never silently publishes.
 *
 *   PRIVATE  -> owner only (and ADMIN)
 *   INTERNAL -> EDITOR and above, once created
 *   PUBLIC   -> every signed-in account, after ADMIN approval
 */
import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import type { SessionUser } from "@/lib/auth-guards";
import { getFeatureConfig } from "@/lib/feature-config";
import { hasRole } from "@/lib/roles";
import { isSafeFetchError } from "@/lib/net/safe-fetch";

export type DatasetVisibility = "PRIVATE" | "INTERNAL" | "PUBLIC";
export const DATASET_VISIBILITIES = ["PRIVATE", "INTERNAL", "PUBLIC"] as const;

/** Mirrors the `CustomGeoKind` enum in prisma/schema.prisma. */
export const GEO_KINDS = [
  "NONE",
  "STATE",
  "COUNTY",
  "TRACT",
  "BLOCK_GROUP",
  "ZCTA",
  "CAMPUS",
  "BILL",
] as const;
export type GeoKind = (typeof GEO_KINDS)[number];

/** Mirrors the `CustomSourceKind` enum in prisma/schema.prisma. */
export const SOURCE_KINDS = ["FILE", "URL", "ARCGIS", "DATAPACKAGE"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

/** 25 MB, matching the vault's document cap. */
export const MAX_IMPORT_BYTES = 25 * 1024 * 1024;

/** Field `dataType` values validated at import time. */
export const FIELD_DATA_TYPES = ["string", "number", "boolean", "date"] as const;
export type FieldDataType = (typeof FIELD_DATA_TYPES)[number];

export interface DatasetAccessShape {
  visibility: string;
  ownerId: string | null;
  approvedById?: string | null;
  approvedAt?: Date | null;
}

/** `PUBLIC` only counts as readable once an ADMIN approved it. */
export function isApprovedPublic(dataset: DatasetAccessShape): boolean {
  return dataset.visibility === "PUBLIC" && (dataset.approvedAt ?? null) !== null;
}

export function canReadDataset(user: SessionUser, dataset: DatasetAccessShape): boolean {
  if (user.role === "ADMIN") return true;
  if (isApprovedPublic(dataset)) return true;
  if (dataset.visibility === "INTERNAL") return hasRole(user.role, "EDITOR");
  if (dataset.visibility === "PRIVATE") {
    return dataset.ownerId !== null && dataset.ownerId === user.id;
  }
  return false;
}

export function canManageDataset(user: SessionUser, dataset: DatasetAccessShape): boolean {
  return user.role === "ADMIN" || (dataset.ownerId !== null && dataset.ownerId === user.id);
}

/** Prisma `where` fragment selecting the datasets `user` may read. */
export function datasetReadableWhere(user: SessionUser) {
  if (user.role === "ADMIN") return {};
  const visible: Record<string, unknown>[] = [
    { visibility: "PUBLIC", approvedAt: { not: null } },
    { visibility: "PRIVATE", ownerId: user.id },
  ];
  if (hasRole(user.role, "EDITOR")) visible.splice(1, 0, { visibility: "INTERNAL" });
  return { OR: visible };
}

export interface CreateVisibilityDecision {
  visibility: DatasetVisibility;
  approvedById: string | null;
  approvedAt: Date | null;
  /** User-facing explanation when the request was downgraded. */
  notice?: string;
}

/**
 * Turn a requested visibility into what may actually be stored.
 *
 * ADMIN asking for PUBLIC gets PUBLIC and is recorded as the approver.
 * Everyone else asking for PUBLIC is stored as INTERNAL (EDITOR+) or PRIVATE
 * (READER) with a notice, so nothing becomes public without an admin.
 */
export function resolveCreateVisibility(
  user: SessionUser,
  requested: DatasetVisibility | undefined
): CreateVisibilityDecision {
  const wanted: DatasetVisibility = requested ?? "PRIVATE";
  if (wanted === "PUBLIC") {
    if (user.role === "ADMIN") {
      return {
        visibility: "PUBLIC",
        approvedById: user.id,
        approvedAt: new Date(),
      };
    }
    const fallback: DatasetVisibility = hasRole(user.role, "EDITOR") ? "INTERNAL" : "PRIVATE";
    return {
      visibility: fallback,
      approvedById: null,
      approvedAt: null,
      notice: `A PUBLIC dataset needs admin approval, so this one was saved as ${fallback}.`,
    };
  }
  return { visibility: wanted, approvedById: null, approvedAt: null };
}

/** True when the caller may store INTERNAL; READER is limited to PRIVATE. */
export function canCreateInternal(user: SessionUser): boolean {
  return hasRole(user.role, "EDITOR");
}

export function notFound(what = "Dataset"): NextResponse {
  return NextResponse.json({ error: `${what} not found` }, { status: 404 });
}

/**
 * 404 when the imports module is disabled (`customImportsEnabled`), mirroring
 * how the vault gates `libraryEnabled` and the geo routes gate `geoEnabled`.
 * Call after the auth guard so a disabled module answers like a missing route.
 */
export async function importsDisabledResponse(): Promise<NextResponse | null> {
  const featureConfig = await getFeatureConfig();
  if (!featureConfig.customImportsEnabled) {
    return NextResponse.json({ error: "Custom data imports are disabled" }, { status: 404 });
  }
  return null;
}

/**
 * Log the real error server-side and answer with a generic 500 that cannot leak
 * Prisma driver messages, SQL fragments, or blob-store filesystem paths.
 */
export function internalErrorResponse(scope: string, error: unknown): NextResponse {
  console.error(`[${scope}]`, error);
  return NextResponse.json({ error: "Something went wrong on the server." }, { status: 500 });
}

/** Concurrent delete / missing row: never surface the Prisma driver message. */
export function prismaNotFoundResponse(error: unknown): NextResponse | null {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
    return notFound();
  }
  return null;
}

/** Map safe-fetch failures (URL fetch mode) to client-safe responses. */
export function upstreamErrorResponse(error: unknown): NextResponse | null {
  if (!isSafeFetchError(error)) return null;
  const status =
    error.code === "HOST_NOT_ALLOWED" || error.code === "PRIVATE_IP_BLOCKED"
      ? 403
      : error.code === "INVALID_URL"
        ? 400
        : error.code === "RESPONSE_TOO_LARGE"
          ? 413
          : error.code === "TIMEOUT"
            ? 504
            : 502;
  return NextResponse.json({ error: error.message, code: error.code }, { status });
}

/** URL-safe, collision-resistant slug derived from a dataset name. */
export function slugify(name: string, suffix: string): string {
  const base = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return `${base || "dataset"}-${suffix}`;
}
