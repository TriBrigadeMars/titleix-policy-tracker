import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/auth-guards";
import { getFeatureConfig } from "@/lib/feature-config";
import { getLongitudinalSeries } from "@/lib/geo/longitudinal";

const ID = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_:.-]+$/);

const QuerySchema = z.object({
  dataset: ID,
  metric: ID,
  geoid: ID,
});

const NOT_FOUND: Record<"dataset" | "metric" | "geo", string> = {
  dataset: "Dataset not found",
  metric: "Metric not found",
  geo: "Geography not found",
};

/**
 * GET /api/geo/longitudinal?dataset=<slug>&metric=<code>&geoid=<geoid>
 *
 * One point per dataset release (current + historical), ordered
 * chronologically, with suppressed / missing years as explicit gaps
 * (`value: null`, never 0) and pre-broken line segments.
 *
 * Same auth and feature-flag posture as `/api/geo/state-summary`;
 * `nibrsCoverageFloor` applies to `REPORTED_INCIDENT` metrics.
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
    dataset: params.get("dataset") ?? undefined,
    metric: params.get("metric") ?? undefined,
    geoid: params.get("geoid") ?? undefined,
  });
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid query parameters" }, { status: 400 });
  }

  try {
    const result = await getLongitudinalSeries({
      datasetKey: parsed.data.dataset,
      metricCode: parsed.data.metric,
      geoid: parsed.data.geoid,
      nibrsCoverageFloor: featureConfig.nibrsCoverageFloor,
    });
    if (!result.ok) {
      return NextResponse.json({ error: NOT_FOUND[result.reason] }, { status: 404 });
    }
    return NextResponse.json(result.series, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    console.error("[geo/longitudinal] failed", error);
    return NextResponse.json({ error: "Unable to load longitudinal series" }, { status: 500 });
  }
}
