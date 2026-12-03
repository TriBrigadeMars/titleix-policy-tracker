"use client";

import Link from "next/link";
import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { X } from "lucide-react";
import { JurisdictionSelector } from "@/components/jurisdiction-selector";
import { ComparisonMatrix } from "@/components/comparison-matrix";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PublicDataFreshness } from "@/components/public-data-freshness";
import { FilterBar, type FilterOptions } from "@/components/filter-bar";
import { MoreFiltersDrawer } from "@/components/more-filters-drawer";
import { SavedViewsMenu } from "@/components/saved-views-menu";
import type { FilterIssueTag } from "@/lib/filter-tags";
import type { ComparisonFilterSummary, PublicFreshness } from "@/lib/queries";
import {
  activeFilterChips,
  buildViewHref,
  countActiveFilters,
  defaultViewState,
  isDefaultFilters,
  resetFilters,
  type ViewState,
} from "@/lib/view-state";
import type { CellNote, Instrument, IssueTag, Jurisdiction } from "@/types";

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * Active-filter chip bar. Renders nothing when every filter is at its default
 * and nothing was dropped, so unfiltered views look exactly as before.
 */
export function ActiveFilterBar({
  pathname,
  viewState,
  dropped = [],
  issueTags = [],
  shown,
  total,
  jurisdictionCount,
}: {
  pathname: string;
  viewState: ViewState;
  dropped?: string[];
  issueTags?: Pick<IssueTag, "slug" | "label">[];
  /** Instruments matching every filter (summed across jurisdictions). */
  shown?: number;
  /** Instruments before filters (summed across jurisdictions). */
  total?: number;
  jurisdictionCount?: number;
}) {
  const [droppedDismissed, setDroppedDismissed] = useState(false);
  const droppedKey = dropped.join("\0");
  const [dismissedKey, setDismissedKey] = useState(droppedKey);
  if (dismissedKey !== droppedKey) {
    setDismissedKey(droppedKey);
    setDroppedDismissed(false);
  }
  const tagLabels = useMemo(
    () => new Map(issueTags.map((t) => [t.slug, t.label])),
    [issueTags]
  );
  const chips = activeFilterChips(viewState, tagLabels);
  const filtersActive = !isDefaultFilters(viewState);
  const showDropped = dropped.length > 0 && !droppedDismissed;

  if (!filtersActive && dropped.length === 0) return null;

  const activeCount = countActiveFilters(viewState);
  const statusParts: string[] = [];
  if (shown !== undefined && total !== undefined) {
    statusParts.push(
      `Showing ${shown} of ${plural(total, "relevant instrument")}${
        jurisdictionCount !== undefined
          ? ` across ${plural(jurisdictionCount, "jurisdiction")}`
          : ""
      }.`
    );
  }
  if (filtersActive) {
    statusParts.push(`${plural(activeCount, "filter")} active.`);
  }

  return (
    <div className="mb-4 space-y-2">
      {showDropped && (
        <div
          role="status"
          aria-live="polite"
          className="flex items-start justify-between gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100"
        >
          <p>
            {dropped.length === 1
              ? "1 filter in this link isn't available and was ignored"
              : `${dropped.length} filters in this link aren't available and were ignored`}
            : {dropped.join(", ")}
          </p>
          <button
            type="button"
            className="shrink-0 rounded p-0.5 hover:bg-amber-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:hover:bg-amber-900"
            aria-label="Dismiss ignored-filter notice"
            onClick={() => setDroppedDismissed(true)}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      )}

      {filtersActive && (
        <div
          role="group"
          aria-label="Active filters"
          className="flex flex-wrap items-center gap-2"
        >
          <span className="text-sm font-medium text-muted-foreground">
            Filters:
          </span>
          <ul className="flex flex-wrap gap-2">
            {chips.map((chip) => (
              <li key={chip.id}>
                <Link
                  href={buildViewHref(pathname, viewState, chip.patch)}
                  aria-label={`Remove filter: ${chip.description}`}
                  className="inline-flex items-center gap-1 rounded-full border border-border bg-muted px-2.5 py-0.5 text-xs font-medium hover:bg-muted/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {chip.label}
                  <X className="h-3 w-3" aria-hidden="true" />
                </Link>
              </li>
            ))}
          </ul>
          <Link
            href={buildViewHref(pathname, resetFilters(viewState))}
            className="text-xs font-medium underline underline-offset-2 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded"
          >
            Reset all
          </Link>
        </div>
      )}

      <p role="status" aria-live="polite" className={filtersActive ? "text-xs text-muted-foreground" : "sr-only"}>
        {statusParts.join(" ")}
      </p>
    </div>
  );
}

/**
 * Client half of the dashboard. Selection is mirrored into `?j=` so the server
 * page can load comparison data; every other view param is preserved.
 * `canEdit` only decides whether edit affordances render; the API guard
 * authorizes writes.
 */
export function Dashboard({
  canEdit,
  jurisdictions,
  selectedCodes,
  issueTags,
  allIssueTags,
  instruments,
  cellNotes,
  freshness,
  viewState,
  currentViewId,
  dropped = [],
  filterSummary,
  filterTags,
  filterOptions,
}: {
  canEdit: boolean;
  jurisdictions: Jurisdiction[];
  selectedCodes: string[];
  issueTags: IssueTag[];
  /** Full tag catalog, for filter chip labels. Defaults to `issueTags`. */
  allIssueTags?: IssueTag[];
  instruments: Instrument[];
  cellNotes: CellNote[];
  freshness: PublicFreshness;
  /** Parsed URL view. Absent = defaults (legacy callers). */
  viewState?: ViewState;
  /** Saved-view id the URL currently resolves (`?v=<id>`), if any. */
  currentViewId?: string | null;
  /** Params `parseView` ignored, for the dismissible notice. */
  dropped?: string[];
  /** Per-jurisdiction counts; present only when non-default filters are active. */
  filterSummary?: ComparisonFilterSummary[];
  /** Tag tree (all enabled pillars + sub-tags) for the issue selector. */
  filterTags?: FilterIssueTag[];
  /** Feature flags + role for the filter UI. Absent = no filter controls (legacy callers). */
  filterOptions?: FilterOptions;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [selected, setSelected] = useState(selectedCodes);
  const incomingKey = selectedCodes.join(",");
  const [syncedKey, setSyncedKey] = useState(incomingKey);
  const view = viewState ?? defaultViewState();

  // Sync during render so Back/Forward (new codes from the URL) updates the
  // picker before paint. Compare the serialized codes so a new array with the
  // same contents does not clobber an in-progress selection.
  if (syncedKey !== incomingKey) {
    setSyncedKey(incomingKey);
    setSelected(selectedCodes);
  }

  function onChange(codes: string[]) {
    setSelected(codes);
    startTransition(() => {
      router.replace(buildViewHref("/", view, { j: codes }));
    });
  }

  const selectedJurisdictions = selected
    .map((code) => jurisdictions.find((j) => j.code === code))
    .filter((j): j is Jurisdiction => j != null);

  const totals = filterSummary?.reduce(
    (acc, row) => ({ shown: acc.shown + row.shown, total: acc.total + row.total }),
    { shown: 0, total: 0 }
  );
  const resetHref = buildViewHref("/", resetFilters({ ...view, j: selected }));
  const currentView: ViewState = { ...view, j: selected };

  // Filter changes push history entries (Back undoes a filter); every other
  // param, including `j`, is preserved by `buildViewHref`.
  function navigateHref(href: string) {
    startTransition(() => {
      router.push(href, { scroll: false });
    });
  }
  function navigate(patch: Partial<ViewState>) {
    navigateHref(buildViewHref("/", currentView, patch));
  }

  const chipTags = useMemo(() => {
    const base = allIssueTags ?? issueTags;
    const extra = (filterTags ?? []).filter((t) => !base.some((b) => b.slug === t.slug));
    return [...base, ...extra];
  }, [allIssueTags, issueTags, filterTags]);

  return (
    <main id="main-content" tabIndex={-1} className="container mx-auto py-8 px-4 pb-20">
      <h1 className="text-3xl font-bold mb-2">Title IX Policy Tracker</h1>
      <p className="text-muted-foreground mb-8">
        Compare proposed and passed laws impacting Title IX across
        jurisdictions.
      </p>

      <Card className="mb-8">
        <CardHeader>
          <CardTitle>
            <h2>Select Jurisdictions to Compare</h2>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <JurisdictionSelector
            jurisdictions={jurisdictions}
            selected={selected}
            onChange={onChange}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>
            <h2>Comparison Matrix</h2>
          </CardTitle>
        </CardHeader>
        <CardContent>
          {filterOptions && (
            <div className="mb-4 space-y-3" aria-busy={pending}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <FilterBar
                  view={currentView}
                  tags={filterTags ?? []}
                  options={filterOptions}
                  onNavigate={navigate}
                  pending={pending}
                />
                <SavedViewsMenu
                  view={currentView}
                  options={filterOptions}
                  signedIn={filterOptions.viewerRole !== null}
                  currentViewId={currentViewId}
                  onNavigateHref={navigateHref}
                />
              </div>
              <MoreFiltersDrawer
                // Re-mount when applied filters change so the draft matches.
                // `j` is omitted: changing columns must not close the drawer
                // or fire a filter navigation.
                key={buildViewHref("/", { ...currentView, j: [] })}
                view={currentView}
                options={filterOptions}
                onNavigate={navigate}
                pending={pending}
              />
            </div>
          )}
          <ActiveFilterBar
            pathname="/"
            viewState={currentView}
            dropped={dropped}
            issueTags={chipTags}
            shown={totals?.shown}
            total={totals?.total}
            jurisdictionCount={filterSummary?.length}
          />
          <ComparisonMatrix
            jurisdictions={selectedJurisdictions}
            issueTags={issueTags}
            instruments={instruments}
            cellNotes={cellNotes}
            canEdit={canEdit}
            filterSummary={filterSummary}
            resetHref={resetHref}
          />
          <PublicDataFreshness freshness={freshness} />
        </CardContent>
      </Card>
    </main>
  );
}
