import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/auth-guards";
import { getFeatureConfig } from "@/lib/feature-config";
import {
  BIVARIATE_SCALES,
  BivariateEligibilityError,
  getBivariate,
  getBivariateOptions,
  parseBaseline,
  resolvePillarParam,
  resolveStateParam,
} from "@/lib/geo/bivariate";

const ID = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_:.-]+$/);
const SLUG = z.string().trim().min(1).max(64).regex(/^[a-z0-9][a-z0-9_-]*$/);

const QuerySchema = z.object({
  metric: ID.optional(),
  release: ID.optional(),
  domain: SLUG.optional(),
  scale: z.enum(BIVARIATE_SCALES).optional(),
  state: z.string().trim().max(8).optional(),
});

/**
 * GET /api/geo/bivariate
 *   ?pillar=ix                       → eligible Y metrics + coded domains
 *   ?pillar&domain&metric[&baseline=nation|state][&scale][&state][&release]
 *                                    → A1–C3 grid, per-unit cells, scatter points
 *
 * Requires a session and the geo module. `REPORTED_INCIDENT` metrics (and
 * metrics from incident-reporting systems) are refused with 400: the pairing
 * would imply a "risk" ranking the data cannot support.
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
    domain: params.get("domain") ?? undefined,
    scale: params.get("scale") ?? undefined,
    state: params.get("state") ?? undefined,
  });
  const baseline = parseBaseline(params.get("baseline"));
  const pillarId = resolvePillarParam(params.get("pillar"), featureConfig.enabledPillars);
  if (!parsed.success || !baseline) {
    return NextResponse.json({ error: "Invalid query parameters" }, { status: 400 });
  }
  if (!pillarId) {
    return NextResponse.json({ error: "Unknown or disabled pillar" }, { status: 400 });
  }

  const { metric, release, domain, scale, state } = parsed.data;
  const stateRef = state ? resolveStateParam(state) : null;
  if (state && !stateRef) {
    return NextResponse.json({ error: "Unknown state" }, { status: 400 });
  }

  try {
    if (!metric) {
      if (release || domain) {
        return NextResponse.json({ error: "domain and release require metric" }, { status: 400 });
      }
      return NextResponse.json(await getBivariateOptions(pillarId));
    }
    if (!domain) {
      return NextResponse.json({ error: "domain is required with metric" }, { status: 400 });
    }

    const result = await getBivariate({
      pillarId,
      domain,
      metricId: metric,
      releaseId: release,
      baseline,
      scale,
      state: stateRef,
    });
    if (!result) {
      return NextResponse.json({ error: "Metric or release not found" }, { status: 404 });
    }
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof BivariateEligibilityError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: 400 });
    }
    console.error("[geo/bivariate] failed", error);
    return NextResponse.json({ error: "Unable to load bivariate view" }, { status: 500 });
  }
}
