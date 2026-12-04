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

/** Serializable custom-dataset context for `?l=user:<id>` (built on the server). */
export interface CustomContextRow {
  /** Canonical `l` value, e.g. `user:ck123`. */
  layer: string;
  datasetName: string;
  fieldLabel: string;
  unit: string | null;
  visibility: string;
  /** Per jurisdiction code: visible value, or "No data" / a suppression label. */
  cells: Record<string, { valueText: string; kind: "ZERO" | "NO_DATA" | "SUPPRESSED" | "CLASS" }>;
}

/**
 * Optional "Custom Data Context" band under the comparison matrix. Same
 * column order and widths as the matrix so values line up with the compared
 * jurisdictions; it never adds rows to the matrix itself.
 */
export function CustomDataContext({
  context,
  jurisdictions,
  heatmapHref,
  removeHref,
}: {
  context: CustomContextRow;
  jurisdictions: Pick<Jurisdiction, "id" | "code" | "name">[];
  heatmapHref: string;
  removeHref: string;
}) {
  const fieldLabel = context.unit ? `${context.fieldLabel} (${context.unit})` : context.fieldLabel;
  return (
    <section aria-labelledby="custom-data-context-heading" className="mt-6" data-testid="custom-data-context">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h3 id="custom-data-context-heading" className="text-base font-semibold">
          Custom Data Context
        </h3>
        <div className="flex flex-wrap gap-3 text-xs">
          <Link
            href={heatmapHref}
            className="font-medium underline underline-offset-2 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded"
          >
            Show on heatmap
          </Link>
          <Link
            href={removeHref}
            className="font-medium underline underline-offset-2 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded"
          >
            Remove custom data row
          </Link>
        </div>
      </div>
      <p className="mb-2 text-xs text-muted-foreground">
        From the {context.visibility.toLowerCase()} custom dataset “{context.datasetName}”. Imported data, not
        reviewed by the tracker.
      </p>
      <div
        role="region"
        aria-labelledby="custom-data-context-heading"
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Scrollable table region must be keyboard-focusable (WCAG 2.1.1)
        tabIndex={0}
        className="overflow-x-auto rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <table className="w-full caption-bottom text-sm">
          <caption className="sr-only">
            {fieldLabel} from the custom dataset {context.datasetName}, for each compared jurisdiction.
          </caption>
          <thead>
            <tr className="border-b">
              <th scope="col" className="h-10 w-[200px] px-2 text-left align-middle font-medium text-muted-foreground sticky left-0 bg-background">
                Custom data
              </th>
              {jurisdictions.map((j) => (
                <th key={j.id} scope="col" className="h-10 min-w-[200px] px-2 text-center align-middle font-medium text-muted-foreground">
                  {j.name}
                  <span className="sr-only"> ({j.code})</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr className="border-b">
              <th scope="row" className="p-2 text-left align-top font-medium sticky left-0 bg-background">
                <div>{fieldLabel}</div>
                <div className="mt-1 text-xs font-normal text-muted-foreground">{context.datasetName}</div>
              </th>
              {jurisdictions.map((j) => {
                const cell = context.cells[j.code] ?? { valueText: "No data", kind: "NO_DATA" as const };
                const muted = cell.kind === "NO_DATA" || cell.kind === "SUPPRESSED";
                return (
                  <td
                    key={j.id}
                    data-code={j.code}
                    className={`p-2 text-center align-top ${muted ? "italic text-muted-foreground" : "font-medium"}`}
                  >
                    {cell.valueText}
                  </td>
                );
              })}
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  );
}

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
  customContext = null,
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
  /** Optional custom-dataset context row for `?l=user:<id>` (access-checked on the server). */
  customContext?: CustomContextRow | null;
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
          {customContext && selectedJurisdictions.length >= 2 && (
            <CustomDataContext
              context={customContext}
              jurisdictions={selectedJurisdictions}
              heatmapHref={buildViewHref("/heatmap", { ...currentView, l: customContext.layer })}
              removeHref={buildViewHref("/", currentView, { l: undefined })}
            />
          )}
          <PublicDataFreshness freshness={freshness} />
        </CardContent>
      </Card>
    </main>
  );
}
