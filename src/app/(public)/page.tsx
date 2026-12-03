import type { Metadata } from "next";
import { auth } from "@/lib/auth";

export const metadata: Metadata = {
  title: "Comparison Matrix",
};
import { Dashboard } from "@/components/dashboard";
import { PublicReadOnlyNote } from "@/components/public-readonly-note";
import {
  getCellNotesForComparison,
  getComparisonFilterSummary,
  getDefaultComparisonCodes,
  getInstrumentsForComparison,
  getIssueTags,
  getJurisdictions,
  getPublicFreshness,
} from "@/lib/queries";
import { canEditRole, isUserRole } from "@/lib/roles";
import {
  DEFAULT_ENABLED_PILLARS,
  isDefaultFilters,
  parseView,
  viewStateToFilter,
} from "@/lib/view-state";

export const dynamic = "force-dynamic";

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await auth();
  const canEdit = canEditRole(session);
  const role = isUserRole(session?.user?.role) ? session.user.role : null;
  const params = await searchParams;

  const [jurisdictions, allIssueTags] = await Promise.all([
    getJurisdictions(),
    getIssueTags(),
  ]);
  const { state: viewState, dropped } = parseView(params, {
    role,
    tagCatalog: allIssueTags.map((t) => t.slug),
    enabledPillars: DEFAULT_ENABLED_PILLARS,
  });
  const filtered = !isDefaultFilters(viewState);
  const filter = filtered
    ? viewStateToFilter(viewState, allIssueTags)
    : undefined;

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

  // Matrix rows: every tag by default; only the selected tags under `t`.
  const visibleTags =
    viewState.t.length > 0
      ? allIssueTags.filter((t) => viewState.t.includes(t.slug))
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
        instruments={instruments}
        cellNotes={cellNotes}
        freshness={freshness}
        viewState={viewState}
        dropped={dropped}
        filterSummary={filterSummary}
      />
    </>
  );
}
