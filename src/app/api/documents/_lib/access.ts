/**
 * Vault access rules shared by the documents and collections routes.
 *
 * Visibility (matches `visibilityFilter` in src/lib/vault/search.ts):
 *   PRIVATE  -> owner only (and ADMIN)
 *   INTERNAL -> EDITOR and above
 *   PUBLIC   -> every signed-in account
 * Creating INTERNAL/PUBLIC records needs EDITOR+; any signed-in account may
 * create PRIVATE ones. Only the owner or an ADMIN may modify/delete.
 */
import { NextResponse } from "next/server";
import type { SessionUser } from "@/lib/auth-guards";
import { getFeatureConfig } from "@/lib/feature-config";
import { hasRole } from "@/lib/roles";
import { isSafeFetchError } from "@/lib/net/safe-fetch";
import { isQuotaExceededError } from "@/lib/vault/quota";
import { isFetcherError } from "@/lib/vault/fetchers/types";

export type Visibility = "PRIVATE" | "INTERNAL" | "PUBLIC";
export const VISIBILITIES: readonly Visibility[] = ["PRIVATE", "INTERNAL", "PUBLIC"];

export interface OwnedResource {
  visibility: Visibility | string;
  ownerId: string | null;
}

export function canRead(user: SessionUser, resource: OwnedResource): boolean {
  if (user.role === "ADMIN") return true;
  switch (resource.visibility) {
    case "PUBLIC":
      return true;
    case "INTERNAL":
      return hasRole(user.role, "EDITOR");
    case "PRIVATE":
      return resource.ownerId !== null && resource.ownerId === user.id;
    default:
      return false;
  }
}

export function canManage(user: SessionUser, resource: OwnedResource): boolean {
  return user.role === "ADMIN" || (resource.ownerId !== null && resource.ownerId === user.id);
}

export function canCreateWithVisibility(user: SessionUser, visibility: Visibility): boolean {
  return visibility === "PRIVATE" || hasRole(user.role, "EDITOR");
}

/** Prisma `where` fragment selecting the records `user` may read. */
export function readableWhere(user: SessionUser) {
  if (user.role === "ADMIN") return {};
  if (hasRole(user.role, "EDITOR")) {
    return {
      OR: [
        { visibility: { in: ["PUBLIC", "INTERNAL"] as Visibility[] } },
        { visibility: "PRIVATE" as Visibility, ownerId: user.id },
      ],
    };
  }
  return {
    OR: [
      { visibility: "PUBLIC" as Visibility },
      { visibility: "PRIVATE" as Visibility, ownerId: user.id },
    ],
  };
}

export function notFound(what = "Document") {
  return NextResponse.json({ error: `${what} not found` }, { status: 404 });
}

/**
 * 404 when the library module is disabled (`libraryEnabled`), mirroring how
 * the geo routes gate `geoEnabled`. Call after the auth guard so a disabled
 * vault answers like a missing resource, consistently on every route.
 */
export async function libraryDisabledResponse(): Promise<NextResponse | null> {
  const featureConfig = await getFeatureConfig();
  if (!featureConfig.libraryEnabled) {
    return NextResponse.json({ error: "The document vault is disabled" }, { status: 404 });
  }
  return null;
}

/**
 * Log the real error server-side and answer with a generic 500 that cannot
 * leak Prisma driver messages or blob-store filesystem paths.
 */
export function internalErrorResponse(scope: string, error: unknown): NextResponse {
  console.error(`[${scope}]`, error);
  return NextResponse.json({ error: "Something went wrong on the server." }, { status: 500 });
}

/** Map fetch/quota/fetcher failures to client-safe responses. */
export function upstreamErrorResponse(error: unknown): NextResponse | null {
  if (isQuotaExceededError(error)) {
    return NextResponse.json({ error: error.message, code: "QUOTA_EXCEEDED" }, { status: 429 });
  }
  if (isSafeFetchError(error)) {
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
  if (isFetcherError(error)) {
    return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
  }
  return null;
}
