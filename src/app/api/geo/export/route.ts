import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/auth-guards";
import { getFeatureConfig } from "@/lib/feature-config";
import { getStateSummary } from "@/lib/geo/queries";
import {
  BIVARIATE_SCALES,
  BivariateEligibilityError,
  DRILLDOWN_SCALES,
  bivariateExport,
  drilldownExport,
  getBivariate,
  getDrilldown,
  parseBaseline,
  resolvePillarParam,
  resolveStateParam,
  summaryExport,
  toCsv,
  toGeoJson,
  type ExportBundle,
} from "@/lib/geo/bivariate";

const ID = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_:.-]+$/);
const SLUG = z.string().trim().min(1).max(64).regex(/^[a-z0-9][a-z0-9_-]*$/);

const QuerySchema = z.object({
  format: z.enum(["geojson", "csv"]),
  view: z.enum(["summary", "drilldown", "bivariate"]).default("summary"),
  metric: ID,
  release: ID.optional(),
  state: z.string().trim().min(1).max(8).optional(),
  scale: z.string().trim().max(16).optional(),
  domain: SLUG.optional(),
});

function download(bundle: ExportBundle, format: "geojson" | "csv"): Response {
  const body = format === "csv" ? toCsv(bundle) : toGeoJson(bundle);
  const ext = format === "csv" ? "csv" : "geojson";
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": format === "csv" ? "text/csv; charset=utf-8" : "application/geo+json; charset=utf-8",
      "Content-Disposition": `attachment; filename="${bundle.name}.${ext}"`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    },
  });
}

/**
 * GET /api/geo/export?format=geojson|csv&view=summary|drilldown|bivariate&metric=<id>
 *   summary:   [&release]
 *   drilldown: &state=CA&scale=COUNTY[&baseline][&pillar][&domain]
 *   bivariate: &domain=<slug>[&pillar][&baseline][&scale][&state]
 *
 * Exports the current view for QGIS / ArcGIS Pro / spreadsheets. Suppressed
 * observations export `value = null` with an explicit suppression reason;
 * dataset provenance travels in GeoJSON `metadata` and per-row CSV columns.
 * CSV text cells are formula-injection-safe.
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
    format: params.get("format") ?? undefined,
    view: params.get("view") ?? undefined,
    metric: params.get("metric") ?? undefined,
    release: params.get("release") ?? undefined,
    state: params.get("state") ?? undefined,
    scale: params.get("scale") ?? undefined,
    domain: params.get("domain") ?? undefined,
  });
  const baseline = parseBaseline(params.get("baseline"));
  if (!parsed.success || !baseline) {
    return NextResponse.json({ error: "Invalid query parameters" }, { status: 400 });
  }
  const q = parsed.data;
  const pillarId = resolvePillarParam(params.get("pillar"), featureConfig.enabledPillars);
  const state = q.state ? resolveStateParam(q.state) : null;
  if (q.state && !state) {
    return NextResponse.json({ error: "Unknown state" }, { status: 400 });
  }

  try {
    let bundle: ExportBundle | null = null;
    if (q.view === "summary") {
      const summary = await getStateSummary({
        metricId: q.metric,
        releaseId: q.release,
        nibrsCoverageFloor: featureConfig.nibrsCoverageFloor,
      });
      bundle = summary ? summaryExport(summary) : null;
    } else if (q.view === "drilldown") {
      const scale = DRILLDOWN_SCALES.find((s) => s === (q.scale ?? "COUNTY"));
      if (!state || !scale || !pillarId) {
        return NextResponse.json({ error: "drilldown export requires a valid state, scale and pillar" }, { status: 400 });
      }
      const d = await getDrilldown({
        state,
        scale,
        baseline,
        metricId: q.metric,
        releaseId: q.release,
        pillarId,
        domain: q.domain,
        nibrsCoverageFloor: featureConfig.nibrsCoverageFloor,
      });
      bundle = d ? drilldownExport(d) : null;
    } else {
      const scale = BIVARIATE_SCALES.find((s) => s === (q.scale ?? "STATE"));
      if (!q.domain || !scale || !pillarId) {
        return NextResponse.json({ error: "bivariate export requires a domain, scale and pillar" }, { status: 400 });
      }
      const b = await getBivariate({
        pillarId,
        domain: q.domain,
        metricId: q.metric,
        releaseId: q.release,
        baseline,
        scale,
        state,
      });
      bundle = b ? bivariateExport(b) : null;
    }
    if (!bundle) {
      return NextResponse.json({ error: "Metric or release not found" }, { status: 404 });
    }
    return download(bundle, q.format);
  } catch (error) {
    if (error instanceof BivariateEligibilityError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: 400 });
    }
    console.error("[geo/export] failed", error);
    return NextResponse.json({ error: "Unable to export geographic data" }, { status: 500 });
  }
}
