import type { Metadata } from "next";
import { auth } from "@/lib/auth";

export const metadata: Metadata = {
  title: "Comparison Matrix",
};
import { Dashboard, type CustomContextRow } from "@/components/dashboard";
import { PublicReadOnlyNote } from "@/components/public-readonly-note";
import { getFeatureConfig } from "@/lib/feature-config";
import { getFilterIssueTags } from "@/lib/filter-tags";
import {
  customContextCells,
  loadCustomOverlay,
  overlayDroppedLabel,
} from "@/lib/geo/custom-overlay";
import {
  getCellNotesForComparison,
  getComparisonFilterSummary,
  getDefaultComparisonCodes,
  getInstrumentsForComparison,
  getIssueTags,
  getJurisdictions,
  getPublicFreshness,
  viewStateToFilter,
} from "@/lib/queries";
import { canEditRole, isUserRole } from "@/lib/roles";
import { mergeViewQuery, readViewId } from "@/lib/saved-views";
import { resolveSavedViewQuery } from "@/lib/saved-views.server";
import { isDefaultFilters, parseView } from "@/lib/view-state";

export const dynamic = "force-dynamic";

type PageParams = Record<string, string | string[] | undefined>;

/**
 * Expand `?v=<id>` into the saved view's params (explicit URL params win).
 * An unknown, unreadable or private-to-someone-else id is reported in
 * `dropped` and the rest of the URL still applies.
 */
async function resolveViewParams(
  params: PageParams,
  viewer: { id: string; role: "READER" | "EDITOR" | "ADMIN" } | null
): Promise<{ params: PageParams; dropped: string[]; viewId: string | null }> {
  if (params.v === undefined) return { params, dropped: [], viewId: null };
  const rest = { ...params };
  delete rest.v;
  const id = readViewId(params);
  if (!id) return { params: rest, dropped: ["v (invalid saved view)"], viewId: null };
  try {
    const query = await resolveSavedViewQuery(id, viewer);
    if (query === null) return { params: rest, dropped: [`v=${id}`], viewId: null };
    return { params: mergeViewQuery(query, rest), dropped: [], viewId: id };
  } catch (error) {
    console.error("[page] saved view lookup failed:", error);
    return { params: rest, dropped: [`v=${id}`], viewId: null };
  }
}

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<PageParams>;
}) {
  const session = await auth();
  const canEdit = canEditRole(session);
  const role = isUserRole(session?.user?.role) ? session.user.role : null;
  const viewer = session?.user?.id && role ? { id: session.user.id, role } : null;
  const rawParams = await searchParams;

  const config = await getFeatureConfig();
  const [jurisdictions, allIssueTags, filterTags, resolved] = await Promise.all([
    getJurisdictions(),
    getIssueTags(),
    getFilterIssueTags(config.enabledPillars),
    resolveViewParams(rawParams, viewer),
  ]);

  // Tag catalog: matrix rows plus every enabled pillar's tags and sub-tags.
  const catalogTags = [
    ...filterTags,
    ...allIssueTags.filter((t) => !filterTags.some((f) => f.slug === t.slug)),
  ];
  const { state: viewState, dropped: parseDropped } = parseView(resolved.params, {
    role,
    tagCatalog: catalogTags.map((t) => t.slug),
    enabledPillars: config.enabledPillarTokens,
    stanceEnabled: config.stanceEnabled,
  });
  const dropped = [...resolved.dropped, ...parseDropped];

  // Optional custom-data context row (`?l=user:<id>`): gated by
  // `customImportsEnabled` and dataset visibility inside `loadCustomOverlay`.
  let customContext: CustomContextRow | null = null;
  if (viewState.l) {
    const result = await loadCustomOverlay(viewState.l, viewer, {
      customImportsEnabled: config.customImportsEnabled,
    });
    if (result.status === "ok") {
      const { overlay } = result;
      customContext = {
        layer: overlay.layer,
        datasetName: overlay.dataset.name,
        fieldLabel: overlay.field.label,
        unit: overlay.field.unit,
        visibility: overlay.dataset.visibility,
        cells: customContextCells(overlay, jurisdictions),
      };
    } else {
      // Never carry an unusable layer into links (or leak that it exists).
      delete viewState.l;
      dropped.push(overlayDroppedLabel(result));
    }
  }
  const filtered = !isDefaultFilters(viewState);
  const filter = filtered ? viewStateToFilter(viewState, catalogTags) : undefined;

  const byCode = new Map(jurisdictions.map((j) => [j.code, j]));

  const effectiveCodes =
    viewState.j.length > 0
      ? viewState.j
      : filter
        ? await getDefaultComparisonCodes(jurisdictions, filter)
        : await getDefaultComparisonCodes(jurisdictions);

  const selected = effectiveCodes.flatMap((code) => {
    const match = byCode.get(code);
    return match ? [match] : [];
  });

  const canCompare = selected.length >= 2;
  const selectedIds = selected.map((j) => j.id);

  // Matrix rows: every tag by default; under `t`, the selected rows plus the
  // parent row of any selected sub-tag (sub-tags have no row of their own).
  const parentOf = new Map(filterTags.map((t) => [t.slug, t.parentSlug]));
  const rowSlugs = new Set(viewState.t.map((slug) => parentOf.get(slug) ?? slug));
  const visibleTags =
    viewState.t.length > 0
      ? allIssueTags.filter((t) => rowSlugs.has(t.slug))
      : allIssueTags;

  const freshness = await getPublicFreshness();

  const [instruments, cellNotes, filterSummary] = canCompare
    ? await Promise.all([
        filter
          ? getInstrumentsForComparison({ jurisdictionIds: selectedIds, filter })
          : getInstrumentsForComparison({ jurisdictionIds: selectedIds }),
        viewState.t.length > 0
          ? getCellNotesForComparison({
              jurisdictionIds: selectedIds,
              issueTagIds: visibleTags.map((t) => t.id),
            })
          : getCellNotesForComparison({ jurisdictionIds: selectedIds }),
        filter
          ? getComparisonFilterSummary(selectedIds, filter)
          : Promise.resolve(undefined),
      ])
    : [[], [], undefined];

  return (
    <>
      {!session?.user && <PublicReadOnlyNote />}
      <Dashboard
        canEdit={canEdit}
        jurisdictions={jurisdictions}
        selectedCodes={selected.map((j) => j.code)}
        issueTags={canCompare ? visibleTags : []}
        allIssueTags={allIssueTags}
        filterTags={filterTags}
        instruments={instruments}
        cellNotes={cellNotes}
        freshness={freshness}
        viewState={viewState}
        currentViewId={resolved.viewId}
        dropped={dropped}
        filterSummary={filterSummary}
        customContext={customContext}
        filterOptions={{
          enabledPillars: config.enabledPillarTokens,
          stanceEnabled: config.stanceEnabled,
          canSeeAllReviewStates: role === "EDITOR" || role === "ADMIN",
          viewerRole: role,
        }}
      />
    </>
  );
}
