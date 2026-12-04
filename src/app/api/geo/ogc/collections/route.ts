import { NextResponse, type NextRequest } from "next/server";
import { requireUser } from "@/lib/auth-guards";
import { getFeatureConfig } from "@/lib/feature-config";
import { listOgcCollections, resolveOgcOrigin } from "@/lib/geo/ogc-features";

/**
 * GET /api/geo/ogc/collections
 *
 * OGC API – Features Part 1 collections document: one collection per
 * `GeoDataset` that has a current release. Same auth and feature-flag posture
 * as the other `/api/geo/*` routes.
 */
export async function GET(request: NextRequest) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;

  const featureConfig = await getFeatureConfig();
  if (!featureConfig.geoEnabled) {
    return NextResponse.json({ error: "Geo overlays are disabled" }, { status: 404 });
  }

  try {
    const body = await listOgcCollections(resolveOgcOrigin(request));
    return NextResponse.json(body, {
      headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
    });
  } catch (error) {
    console.error("[geo/ogc/collections] failed", error);
    return NextResponse.json({ error: "Unable to list collections" }, { status: 500 });
  }
}
