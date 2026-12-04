import type { Metadata } from "next";
import { auth } from "@/lib/auth";
import {
  DEFAULT_STORED_FEATURE_CONFIG,
  getFeatureConfig,
  type FeatureConfig,
} from "@/lib/feature-config";
import { PublicReadOnlyNote } from "@/components/public-readonly-note";
import { getFilterIssueTags } from "@/lib/filter-tags";
import {
  getHeatmapSummaries,
  getIssueTags,
  getPublicFreshness,
  viewStateToFilter,
} from "@/lib/queries";
import { POLICY_MODE, StateHeatmap } from "@/components/state-heatmap";
import {
  getStateSummary,
  listGeoMetricOptions,
  type GeoMetricOption,
  type GeoStateSummary,
} from "@/lib/geo/queries";
import {
  listCustomOverlayOptions,
  loadCustomOverlay,
  overlayDroppedLabel,
  type CustomOverlay,
  type CustomOverlayOption,
  type OverlayViewer,
} from "@/lib/geo/custom-overlay";
import { resolveSelection } from "@/lib/geo/us-states-svg";
import { isUserRole } from "@/lib/roles";
import { DEFAULT_ENABLED_PILLARS, isDefaultFilters, parseView } from "@/lib/view-state";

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

/**
 * Custom-dataset overlay (`?l=user:<id>`) plus the datasets the viewer may
 * pick. Gated by `customImportsEnabled` and dataset visibility inside
 * `custom-overlay.ts`; failures degrade to "no custom layer".
 */
async function loadCustom(
  layer: string | undefined,
  viewer: OverlayViewer | null,
  customImportsEnabled: boolean
): Promise<{ options: CustomOverlayOption[]; overlay: CustomOverlay | null; dropped: string | null }> {
  const gate = { customImportsEnabled };
  const [options, result] = await Promise.all([
    Promise.resolve()
      .then(() => listCustomOverlayOptions(viewer, gate))
      .catch((error: unknown) => {
        console.error("[heatmap] custom overlay options unavailable", error);
        return [] as CustomOverlayOption[];
      }),
    layer ? loadCustomOverlay(layer, viewer, gate) : Promise.resolve(null),
  ]);
  if (!result) return { options, overlay: null, dropped: null };
  if (result.status === "ok") return { options, overlay: result.overlay, dropped: null };
  return { options, overlay: null, dropped: overlayDroppedLabel(result) };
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
  const viewer: OverlayViewer | null = session?.user?.id && role ? { id: session.user.id, role } : null;
  const params = (await searchParams) ?? {};

  // Pillars, stance and the tag catalog follow the deployment config exactly
  // as on `/`, so `?p=ix,vi,vii,ada` filters the map the same way.
  const featureConfig = await loadFeatureConfig();
  const enabledPillars = featureConfig?.enabledPillarTokens ?? DEFAULT_ENABLED_PILLARS;

  // The tag catalog only matters when the link filters by issue (`t`): matrix
  // rows plus every enabled pillar's tags and sub-tags (same order as `/`).
  const [matrixTags, filterTags] =
    params.t !== undefined
      ? await Promise.all([
          getIssueTags(),
          featureConfig
            ? Promise.resolve()
                .then(() => getFilterIssueTags(featureConfig.enabledPillars))
                .then((tags) => tags ?? [])
                .catch((error: unknown) => {
                  console.error("[heatmap] filter tags unavailable:", error);
                  return [];
                })
            : Promise.resolve([]),
        ])
      : [[], []];
  const issueTags = [
    ...filterTags.map((t) => ({ id: t.id, slug: t.slug, label: t.label })),
    ...matrixTags.filter((t) => !filterTags.some((f) => f.slug === t.slug)),
  ];
  const { state: viewState, dropped } = parseView(params, {
    role,
    tagCatalog: issueTags.map((t) => t.slug),
    enabledPillars,
    stanceEnabled: featureConfig?.stanceEnabled ?? false,
  });
  const filter = isDefaultFilters(viewState)
    ? undefined
    : viewStateToFilter(viewState, issueTags);

  const [summaries, freshness, custom] = await Promise.all([
    filter ? getHeatmapSummaries(filter) : getHeatmapSummaries(),
    getPublicFreshness(),
    loadCustom(viewState.l, viewer, featureConfig?.customImportsEnabled ?? false),
  ]);
  if (custom.dropped) {
    // Never carry an unusable layer into links (or leak that it exists).
    delete viewState.l;
    dropped.push(custom.dropped);
  }

  // With the geo module disabled, overlays are ignored cleanly: no metric
  // selector, no `?m=` resolution, just the legislative policy map.
  // A custom layer (`l`) takes the map's single overlay slot, so `m` is not
  // resolved while one is shown.
  const geo = (featureConfig?.geoEnabled ?? true)
    ? await loadGeo(
        custom.overlay ? null : scalar(params.m),
        featureConfig?.nibrsCoverageFloor ?? DEFAULT_STORED_FEATURE_CONFIG.nibrsCoverageFloor
      )
    : { metricOptions: [] as GeoMetricOption[], geoSummary: null as GeoStateSummary | null };

  const selected = resolveSelection(scalar(params.sel));
  // The federal tile has no spatial value; drop it from overlay selections.
  const overlayActive = geo.geoSummary !== null || custom.overlay !== null;
  const selectedCode =
    selected && !(overlayActive && selected.kind === "federal") ? selected.code : null;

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
        customOptions={custom.options}
        customOverlay={custom.overlay}
      />
    </>
  );
}
