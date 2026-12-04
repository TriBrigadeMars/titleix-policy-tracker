import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/auth-guards";
import { getFeatureConfig } from "@/lib/feature-config";
import { getStateSummary, listGeoMetricOptions } from "@/lib/geo/queries";

const ID = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_:.-]+$/);

const QuerySchema = z.object({
  metric: ID.optional(),
  release: ID.optional(),
});

/**
 * GET /api/geo/state-summary
 *   (no params)               → available state-level metric options
 *   ?metric=<id>[&release=<id>] → classified state summary for that metric
 *
 * Same auth posture as `/api/jurisdictions`: a session is required (the
 * public `/heatmap` page renders the same data server-side without this route).
 *
 * Gated by the deployment feature config: when the geo module is disabled the
 * route refuses cleanly, and `nibrsCoverageFloor` is applied to
 * `REPORTED_INCIDENT` metrics so the API and the page bin identically.
 */
export async function GET(request: NextRequest) {
  const guard = await requireUser();
  if (!guard.ok) return guard.response;

  const featureConfig = await getFeatureConfig();
  if (!featureConfig.geoEnabled) {
    return NextResponse.json({ error: "Geo overlays are disabled" }, { status: 404 });
  }

  const params = request.nextUrl.searchParams;
  const parsed = QuerySchema.safeParse({
    metric: params.get("metric") ?? undefined,
    release: params.get("release") ?? undefined,
  });
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid query parameters" }, { status: 400 });
  }

  const { metric, release } = parsed.data;

  try {
    if (!metric) {
      if (release) {
        return NextResponse.json({ error: "release requires metric" }, { status: 400 });
      }
      return NextResponse.json({ metrics: await listGeoMetricOptions() });
    }

    const summary = await getStateSummary({
      metricId: metric,
      releaseId: release,
      nibrsCoverageFloor: featureConfig.nibrsCoverageFloor,
    });
    if (!summary) {
      return NextResponse.json({ error: "Metric or release not found" }, { status: 404 });
    }
    return NextResponse.json(summary);
  } catch (error) {
    console.error("[geo/state-summary] failed", error);
    return NextResponse.json({ error: "Unable to load geographic summary" }, { status: 500 });
  }
}
