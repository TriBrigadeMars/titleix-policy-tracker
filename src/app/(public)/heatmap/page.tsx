import type { Metadata } from "next";
import { auth } from "@/lib/auth";
import {
  DEFAULT_STORED_FEATURE_CONFIG,
  getFeatureConfig,
  type FeatureConfig,
} from "@/lib/feature-config";
import { PublicReadOnlyNote } from "@/components/public-readonly-note";
import {
  getHeatmapSummaries,
  getIssueTags,
  getPublicFreshness,
} from "@/lib/queries";
import { POLICY_MODE, StateHeatmap } from "@/components/state-heatmap";
import {
  getStateSummary,
  listGeoMetricOptions,
  type GeoMetricOption,
  type GeoStateSummary,
} from "@/lib/geo/queries";
import { resolveSelection } from "@/lib/geo/us-states-svg";
import { isUserRole } from "@/lib/roles";
import {
  DEFAULT_ENABLED_PILLARS,
  isDefaultFilters,
  parseView,
  viewStateToFilter,
} from "@/lib/view-state";

export const metadata: Metadata = {
  title: "National Heatmap",
};

export const dynamic = "force-dynamic";

const METRIC_ID_PATTERN = /^[A-Za-z0-9_:.-]{1,64}$/;

function scalar(value: string | string[] | undefined): string | null {
  const v = Array.isArray(value) ? value[0] : value;
  return typeof v === "string" ? v : null;
}

/**
 * Spatial overlays are optional: a database without geo releases (or one not
 * yet migrated) must still render the legislative map. `nibrsCoverageFloor`
 * (deployment feature config) is applied by `getStateSummary` only to
 * `REPORTED_INCIDENT` metrics, where coverage tracks NIBRS reporting.
 */
async function loadGeo(metricParam: string | null, nibrsCoverageFloor: number): Promise<{
  metricOptions: GeoMetricOption[];
  geoSummary: GeoStateSummary | null;
}> {
  try {
    const metricOptions = await listGeoMetricOptions();
    const requested =
      metricParam && metricParam !== POLICY_MODE && METRIC_ID_PATTERN.test(metricParam)
        ? metricOptions.find((o) => o.metricId === metricParam)
        : undefined;
    const geoSummary = requested
      ? await getStateSummary({ metricId: requested.metricId, nibrsCoverageFloor })
      : null;
    return { metricOptions, geoSummary };
  } catch (error) {
    console.error("[heatmap] spatial overlay unavailable", error);
    return { metricOptions: [], geoSummary: null };
  }
}

/**
 * `getFeatureConfig()` never throws in production (it falls back to the
 * schema defaults when the row is unreadable), but keep the page resilient
 * anyway: an unavailable config falls back to the stored defaults rather
 * than failing the heatmap.
 */
async function loadFeatureConfig(): Promise<FeatureConfig | null> {
  try {
    return await getFeatureConfig();
  } catch (error) {
    console.error("[heatmap] feature config unavailable:", error);
    return null;
  }
}

export default async function HeatmapPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
} = {}) {
  // The heatmap is read-only for everyone: the session decides whether to
  // explain that to a signed-out visitor and clamps `rv`. No editor controls.
  const session = await auth();
  const role = isUserRole(session?.user?.role) ? session.user.role : null;
  const params = (await searchParams) ?? {};

  // The tag catalog only matters when the link filters by issue (`t`).
  const issueTags = params.t !== undefined ? await getIssueTags() : [];
  const { state: viewState, dropped } = parseView(params, {
    role,
    tagCatalog: issueTags.map((t) => t.slug),
    enabledPillars: DEFAULT_ENABLED_PILLARS,
  });
  const filter = isDefaultFilters(viewState)
    ? undefined
    : viewStateToFilter(viewState, issueTags);

  const [summaries, freshness, featureConfig] = await Promise.all([
    filter ? getHeatmapSummaries(filter) : getHeatmapSummaries(),
    getPublicFreshness(),
    loadFeatureConfig(),
  ]);

  // With the geo module disabled, overlays are ignored cleanly: no metric
  // selector, no `?m=` resolution, just the legislative policy map.
  const geo = (featureConfig?.geoEnabled ?? true)
    ? await loadGeo(
        scalar(params.m),
        featureConfig?.nibrsCoverageFloor ?? DEFAULT_STORED_FEATURE_CONFIG.nibrsCoverageFloor
      )
    : { metricOptions: [] as GeoMetricOption[], geoSummary: null as GeoStateSummary | null };

  const selected = resolveSelection(scalar(params.sel));
  // The federal tile has no spatial value; drop it from overlay selections.
  const selectedCode =
    selected && !(geo.geoSummary && selected.kind === "federal") ? selected.code : null;

  return (
    <>
      {!session?.user && <PublicReadOnlyNote />}
      <StateHeatmap
        summaries={summaries}
        freshness={freshness}
        viewState={viewState}
        dropped={dropped}
        issueTags={issueTags}
        metricOptions={geo.metricOptions}
        geoSummary={geo.geoSummary}
        selected={selectedCode}
      />
    </>
  );
}
