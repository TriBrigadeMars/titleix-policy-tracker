import { NextResponse, type NextRequest } from "next/server";
import { requireUser } from "@/lib/auth-guards";
import { getFeatureConfig } from "@/lib/feature-config";
import {
  GEOJSON_CONTENT_TYPE,
  getOgcCollectionItems,
  isValidCollectionId,
  parseItemsQuery,
  resolveOgcOrigin,
} from "@/lib/geo/ogc-features";

interface RouteContext {
  params: Promise<{ id: string }>;
}

/**
 * GET /api/geo/ogc/collections/{id}/items
 *   ?limit=1..1000 (default 100; larger values are clamped)
 *   &offset=>=0
 *   &bbox=minLon,minLat,maxLon,maxLat (CRS84)
 *   &metric=<metric id or code>&scale=<GeoScale>
 *
 * Returns an RFC 7946 FeatureCollection with OGC paging members. Suppressed
 * observations carry null estimates and an explicit `suppression` reason.
 */
export async function GET(request: NextRequest, context: RouteContext) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;

  const featureConfig = await getFeatureConfig();
  if (!featureConfig.geoEnabled) {
    return NextResponse.json({ error: "Geo overlays are disabled" }, { status: 404 });
  }

  const { id } = await context.params;
  if (!isValidCollectionId(id)) {
    return NextResponse.json({ error: "Collection not found" }, { status: 404 });
  }

  const parsed = parseItemsQuery(request.nextUrl.searchParams);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }

  try {
    const result = await getOgcCollectionItems(id, parsed.value, resolveOgcOrigin(request), {
      nibrsCoverageFloor: featureConfig.nibrsCoverageFloor,
    });
    if (result.status === "not_found") {
      return NextResponse.json({ error: result.error }, { status: 404 });
    }
    return new Response(JSON.stringify(result.body), {
      status: 200,
      headers: {
        "Content-Type": GEOJSON_CONTENT_TYPE,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    console.error("[geo/ogc/items] failed", error);
    return NextResponse.json({ error: "Unable to load features" }, { status: 500 });
  }
}
