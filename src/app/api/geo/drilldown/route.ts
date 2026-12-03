import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/auth-guards";
import { getFeatureConfig } from "@/lib/feature-config";
import {
  DRILLDOWN_SCALES,
  getDrilldown,
  parseBaseline,
  resolvePillarParam,
  resolveStateParam,
} from "@/lib/geo/bivariate";

const ID = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_:.-]+$/);
const SLUG = z.string().trim().min(1).max(64).regex(/^[a-z0-9][a-z0-9_-]*$/);

const QuerySchema = z.object({
  state: z.string().trim().min(1).max(8),
  scale: z.enum(DRILLDOWN_SCALES).default("COUNTY"),
  metric: ID.optional(),
  release: ID.optional(),
  domain: SLUG.optional(),
});

/**
 * GET /api/geo/drilldown?state=CA|06&scale=COUNTY[&metric][&baseline=nation|state][&pillar][&domain][&release]
 *
 * Child `GeoUnit`s of one state (with `lat`/`lon`/`bbox`), binned
 * observations against the chosen baseline, suppression labels (never a
 * suppressed number) and the state's `PolicyCoding` rows. Requires a session
 * and the geo module; `nibrsCoverageFloor` applies to reported incidents.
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
    state: params.get("state") ?? undefined,
    scale: params.get("scale") ?? undefined,
    metric: params.get("metric") ?? undefined,
    release: params.get("release") ?? undefined,
    domain: params.get("domain") ?? undefined,
  });
  const baseline = parseBaseline(params.get("baseline"));
  if (!parsed.success || !baseline) {
    return NextResponse.json({ error: "Invalid query parameters" }, { status: 400 });
  }
  const pillarId = resolvePillarParam(params.get("pillar"), featureConfig.enabledPillars);
  if (!pillarId) {
    return NextResponse.json({ error: "Unknown or disabled pillar" }, { status: 400 });
  }
  const state = resolveStateParam(parsed.data.state);
  if (!state) {
    return NextResponse.json({ error: "Unknown state" }, { status: 400 });
  }
  const { scale, metric, release, domain } = parsed.data;
  if (release && !metric) {
    return NextResponse.json({ error: "release requires metric" }, { status: 400 });
  }

  try {
    const result = await getDrilldown({
      state,
      scale,
      baseline,
      metricId: metric,
      releaseId: release,
      pillarId,
      domain,
      nibrsCoverageFloor: featureConfig.nibrsCoverageFloor,
    });
    if (!result) {
      return NextResponse.json({ error: "Metric or release not found" }, { status: 404 });
    }
    return NextResponse.json(result);
  } catch (error) {
    console.error("[geo/drilldown] failed", error);
    return NextResponse.json({ error: "Unable to load drill-down" }, { status: 500 });
  }
}
