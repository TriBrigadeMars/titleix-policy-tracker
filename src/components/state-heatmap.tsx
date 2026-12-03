"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PublicDataFreshness } from "@/components/public-data-freshness";
import { ActiveFilterBar } from "@/components/dashboard";
import { publicCellHref } from "@/lib/public-cell";
import type { PublicFreshness } from "@/lib/queries";
import type { ViewState } from "@/lib/view-state";
import type { HeatmapSummary, IssueTag } from "@/types";

/**
 * Grid positions for a tile-based US map.
 * Each state code maps to { row, col } in a 12-column × 8-row grid.
 * Federal (US) goes in the top-left corner.
 */
const STATE_GRID_POSITIONS: Record<string, { row: number; col: number }> = {
  US: { row: 0, col: 0 },
  AK: { row: 0, col: 1 },
  ME: { row: 0, col: 11 },
  WI: { row: 1, col: 6 },
  VT: { row: 1, col: 10 },
  NH: { row: 1, col: 11 },
  WA: { row: 2, col: 1 },
  ID: { row: 2, col: 2 },
  MT: { row: 2, col: 3 },
  ND: { row: 2, col: 4 },
  MN: { row: 2, col: 5 },
  IL: { row: 2, col: 6 },
  MI: { row: 2, col: 7 },
  NY: { row: 2, col: 9 },
  MA: { row: 2, col: 10 },
  CT: { row: 2, col: 11 },
  OR: { row: 3, col: 1 },
  NV: { row: 3, col: 2 },
  WY: { row: 3, col: 3 },
  SD: { row: 3, col: 4 },
  IA: { row: 3, col: 5 },
  IN: { row: 3, col: 6 },
  OH: { row: 3, col: 7 },
  PA: { row: 3, col: 8 },
  NJ: { row: 3, col: 9 },
  RI: { row: 3, col: 10 },
  CA: { row: 4, col: 1 },
  UT: { row: 4, col: 2 },
  CO: { row: 4, col: 3 },
  NE: { row: 4, col: 4 },
  MO: { row: 4, col: 5 },
  KY: { row: 4, col: 6 },
  WV: { row: 4, col: 7 },
  VA: { row: 4, col: 8 },
  MD: { row: 4, col: 9 },
  DE: { row: 4, col: 10 },
  AZ: { row: 5, col: 2 },
  NM: { row: 5, col: 3 },
  KS: { row: 5, col: 4 },
  AR: { row: 5, col: 5 },
  TN: { row: 5, col: 6 },
  NC: { row: 5, col: 7 },
  SC: { row: 5, col: 8 },
  DC: { row: 5, col: 9 },
  OK: { row: 6, col: 4 },
  LA: { row: 6, col: 5 },
  MS: { row: 6, col: 6 },
  AL: { row: 6, col: 7 },
  GA: { row: 6, col: 8 },
  HI: { row: 7, col: 1 },
  TX: { row: 7, col: 4 },
  FL: { row: 7, col: 9 },
};

/** Maximum number of grid columns in the layout */
const GRID_COLS = 12;
/** Maximum number of grid rows in the layout */
const GRID_ROWS = 8;

/**
 * Returns an HSL background color that interpolates from cool gray (0 count)
 * through warm amber to red (high count).
 */
function heatColor(count: number, maxCount: number): string {
  if (count === 0) return "hsl(var(--muted))";
  // Normalize to 0..1, clamped
  const t = Math.min(count / Math.max(maxCount, 1), 1);
  // Hue: 42 (amber) -> 2 (crimson) as intensity increases
  const hue = 42 - t * 40;
  // Saturation: 65% -> 82%
  const sat = 65 + t * 17;
  // Lightness: 76% -> 40% (high contrast steps)
  const light = 76 - t * 36;
  return `hsl(${hue}, ${sat}%, ${light}%)`;
}

function tileTextColor(count: number, maxCount: number): string {
  if (count === 0) return "hsl(var(--foreground))";
  const t = Math.min(count / Math.max(maxCount, 1), 1);
  // Switch to white only once background lightness drops below 46% (t > 0.83)
  return t > 0.83 ? "hsl(0, 0%, 100%)" : "hsl(0, 0%, 10%)";
}

interface StateTileProps {
  summary: HeatmapSummary;
  maxCount: number;
  onHover: (summary: HeatmapSummary | null) => void;
  viewState?: ViewState;
}

/** Instruments that exist but are hidden by the active filters (0 if none). */
function hiddenByFilters(summary: HeatmapSummary): number {
  return summary.unfilteredCount !== undefined &&
    summary.relevantCount === 0 &&
    summary.unfilteredCount > 0
    ? summary.unfilteredCount
    : 0;
}

/** Diagonal hatch so "hidden by filters" is not carried by colour alone. */
const HIDDEN_HATCH =
  "repeating-linear-gradient(45deg, transparent 0 4px, hsl(var(--foreground) / 0.18) 4px 5px)";

function StateTile({ summary, maxCount, onHover, viewState }: StateTileProps) {
  const pos = STATE_GRID_POSITIONS[summary.jurisdiction.code];
  if (!pos) return null;

  const bg = heatColor(summary.relevantCount, maxCount);
  const fg = tileTextColor(summary.relevantCount, maxCount);
  const isFederal = summary.jurisdiction.level === "FEDERAL";
  // Keeps every active non-`j` filter; identical to `/?j=US,XX` by default.
  const compareUrl = publicCellHref(summary.jurisdiction.code, null, viewState);
  const hidden = hiddenByFilters(summary);
  const hiddenText = hidden > 0 ? ` ${hidden} hidden by current filters.` : "";

  return (
    <Link
      href={compareUrl}
      aria-label={`${summary.jurisdiction.name} (${summary.jurisdiction.code}): ${summary.relevantCount} relevant instrument${summary.relevantCount === 1 ? "" : "s"}.${hiddenText} Compare with federal policy.`}
      className="group block rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
      style={{
        gridRow: pos.row + 1,
        gridColumn: pos.col + 1,
      }}
      onMouseEnter={() => onHover(summary)}
      onMouseLeave={() => onHover(null)}
      onFocus={() => onHover(summary)}
      onBlur={() => onHover(null)}
    >
      <div
        className={`
          relative flex flex-col items-center justify-center
          rounded-md aspect-square p-1 border border-border/50
          transition-all duration-200 ease-out motion-reduce:transition-none motion-reduce:transform-none
          group-hover:scale-110 group-hover:shadow-lg group-hover:z-10
          group-focus-visible:scale-105 group-focus-visible:shadow-lg
          ${isFederal ? "ring-2 ring-primary/60" : ""}
        `}
        style={
          hidden > 0
            ? { backgroundColor: bg, color: fg, backgroundImage: HIDDEN_HATCH }
            : { backgroundColor: bg, color: fg }
        }
      >
        <span className="text-xs font-bold leading-none">
          {summary.jurisdiction.code}
        </span>
        {summary.relevantCount > 0 && (
          <span className="text-[10px] font-medium leading-none mt-0.5">
            {summary.relevantCount}
          </span>
        )}
        {hidden > 0 && (
          <span className="text-[10px] font-medium leading-none mt-0.5">
            0 / {hidden}
          </span>
        )}
      </div>
    </Link>
  );
}

interface TooltipPanelProps {
  summary: HeatmapSummary | null;
}

function TooltipPanel({ summary }: TooltipPanelProps) {
  // Deliberately NOT an aria-live region: it repaints on every mouse move, and
  // each tile's link already carries the same counts in its aria-label, so a
  // live region would only add hover noise for screen-reader users.
  if (!summary) {
    return (
      <div className="text-sm text-muted-foreground italic">
        Hover or focus a state to see details
      </div>
    );
  }

  return (
    <div className="space-y-1">
      <div className="font-semibold text-sm">
        {summary.jurisdiction.name}
        {summary.jurisdiction.level === "FEDERAL" && (
          <span className="ml-2 text-xs text-muted-foreground">(Federal)</span>
        )}
      </div>
      <dl className="grid grid-cols-2 gap-x-6 gap-y-0.5 text-sm">
        <dt className="text-muted-foreground">Relevant instruments</dt>
        <dd className="font-medium">{summary.relevantCount}</dd>
        {summary.unfilteredCount !== undefined && (
          <>
            <dt className="text-muted-foreground">Before filters</dt>
            <dd className="font-medium">{summary.unfilteredCount}</dd>
          </>
        )}
        <dt className="text-muted-foreground">Pending (proposed)</dt>
        <dd className="font-medium">{summary.pendingCount}</dd>
        <dt className="text-muted-foreground">Issue areas covered</dt>
        <dd className="font-medium">
          {summary.issueTagCount} of {summary.totalIssueTags}
        </dd>
        <dt className="text-muted-foreground">Editor notes</dt>
        <dd className="font-medium">{summary.cellNoteCount}</dd>
      </dl>
    </div>
  );
}

interface LegendProps {
  maxCount: number;
}

function Legend({ maxCount }: LegendProps) {
  const steps = 5;
  const labels = Array.from({ length: steps + 1 }, (_, i) =>
    Math.round((maxCount * i) / steps)
  );

  return (
    <div
      className="flex items-center gap-2 text-xs text-muted-foreground"
      role="img"
      aria-label={`Color scale from 0 to ${maxCount} relevant instruments. Hatched tiles have instruments hidden by the current filters.`}
    >
      <span>0</span>
      <div className="flex h-3 rounded-sm overflow-hidden" aria-hidden="true">
        {labels.slice(0, -1).map((val, i) => (
          <div
            key={i}
            className="w-8 h-full"
            style={{ backgroundColor: heatColor(val, maxCount) }}
          />
        ))}
      </div>
      <span>{maxCount > 0 ? `${maxCount}+` : "0"}</span>
      <span className="ml-1">relevant instruments</span>
    </div>
  );
}

export function StateHeatmap({
  summaries,
  freshness,
  viewState,
  dropped = [],
  issueTags = [],
}: {
  summaries: HeatmapSummary[];
  freshness: PublicFreshness;
  /** Parsed URL view. Absent = defaults; compare links match the legacy ones. */
  viewState?: ViewState;
  dropped?: string[];
  /** Tag catalog for chip labels (only needed when `t` is set). */
  issueTags?: Pick<IssueTag, "slug" | "label">[];
}) {
  const [hovered, setHovered] = useState<HeatmapSummary | null>(null);

  const maxCount = useMemo(
    () => Math.max(...summaries.map((s) => s.relevantCount), 1),
    [summaries]
  );

  // Only render tiles that have a grid position
  const positioned = summaries.filter(
    (s) => STATE_GRID_POSITIONS[s.jurisdiction.code] != null
  );

  const filteredTotals = summaries.some((s) => s.unfilteredCount !== undefined)
    ? summaries.reduce(
        (acc, s) => ({
          shown: acc.shown + s.relevantCount,
          total: acc.total + (s.unfilteredCount ?? 0),
        }),
        { shown: 0, total: 0 }
      )
    : undefined;

  return (
    <main id="main-content" tabIndex={-1} className="container mx-auto py-8 px-4 pb-20">
      <h1 className="text-3xl font-bold mb-2">National Heatmap</h1>
      <p className="text-muted-foreground mb-8">
        Title IX legislative activity across all 50 states and the federal
        government. Click any state to compare it with federal policy.
      </p>

      {viewState && (
        <ActiveFilterBar
          pathname="/heatmap"
          viewState={viewState}
          dropped={dropped}
          issueTags={issueTags}
          shown={filteredTotals?.shown}
          total={filteredTotals?.total}
          jurisdictionCount={filteredTotals ? summaries.length : undefined}
        />
      )}

      <div className="grid gap-6 lg:grid-cols-[1fr_280px]">
        <Card>
          <CardContent className="pt-6">
            <div
              role="region"
              aria-label="United States Title IX legislative activity tile map"
              className="grid gap-1 mx-auto"
              style={{
                gridTemplateColumns: `repeat(${GRID_COLS}, minmax(0, 1fr))`,
                gridTemplateRows: `repeat(${GRID_ROWS}, minmax(0, 1fr))`,
                maxWidth: "720px",
              }}
            >
              {positioned.map((summary) => (
                <StateTile
                  key={summary.jurisdictionId}
                  summary={summary}
                  maxCount={maxCount}
                  onHover={setHovered}
                  viewState={viewState}
                />
              ))}
            </div>

            <div className="mt-6 flex justify-center">
              <Legend maxCount={maxCount} />
            </div>
          </CardContent>
        </Card>

        <Card className="h-fit lg:sticky lg:top-20">
          <CardHeader className="pb-3">
            <CardTitle className="text-base">
              <h2>State Details</h2>
            </CardTitle>
          </CardHeader>
          <CardContent>
            <TooltipPanel summary={hovered} />
          </CardContent>
        </Card>
      </div>

      <PublicDataFreshness freshness={freshness} />
    </main>
  );
}
