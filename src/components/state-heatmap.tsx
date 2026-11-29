"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { ArrowRight } from "lucide-react";
import { Card } from "@astryxdesign/core/Card";
import { Heading } from "@astryxdesign/core/Heading";
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@/components/ui/button";
import { PublicDataFreshness } from "@/components/public-data-freshness";
import type { PublicFreshness } from "@/lib/queries";
import type { HeatmapSummary } from "@/types";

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

const GRID_COLS = 12;
const GRID_ROWS = 8;

function heatColor(count: number, maxCount: number): string {
  if (count === 0) return "hsl(var(--muted))";
  const t = Math.min(count / Math.max(maxCount, 1), 1);
  const hue = 42 - t * 40;
  const sat = 65 + t * 17;
  const light = 76 - t * 36;
  return `hsl(${hue}, ${sat}%, ${light}%)`;
}

function tileTextColor(count: number, maxCount: number): string {
  if (count === 0) return "hsl(var(--foreground))";
  const t = Math.min(count / Math.max(maxCount, 1), 1);
  return t > 0.83 ? "hsl(0, 0%, 100%)" : "hsl(0, 0%, 10%)";
}

interface StateTileProps {
  summary: HeatmapSummary;
  maxCount: number;
  onHover: (summary: HeatmapSummary | null) => void;
}

function StateTile({ summary, maxCount, onHover }: StateTileProps) {
  const pos = STATE_GRID_POSITIONS[summary.jurisdiction.code];
  if (!pos) return null;

  const bg = heatColor(summary.relevantCount, maxCount);
  const fg = tileTextColor(summary.relevantCount, maxCount);
  const isFederal = summary.jurisdiction.level === "FEDERAL";
  const compareUrl =
    summary.jurisdiction.code === "US"
      ? "/?j=US,CA"
      : `/?j=US,${summary.jurisdiction.code}`;

  return (
    <Link
      href={compareUrl}
      aria-label={`${summary.jurisdiction.name} (${summary.jurisdiction.code}): ${summary.relevantCount} relevant instrument${summary.relevantCount === 1 ? "" : "s"}. Compare with federal policy.`}
      className="group block rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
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
          rounded-lg aspect-square p-1 border border-border/60
          transition-all duration-200 ease-out motion-reduce:transition-none motion-reduce:transform-none
          group-hover:scale-110 group-hover:shadow-lg group-hover:z-10
          group-focus-visible:scale-105 group-focus-visible:shadow-lg
          ${isFederal ? "ring-2 ring-primary/70" : ""}
        `}
        style={{ backgroundColor: bg, color: fg }}
      >
        <span className="text-xs font-bold leading-none">
          {summary.jurisdiction.code}
        </span>
        {summary.relevantCount > 0 && (
          <span className="text-[10px] font-medium leading-none mt-0.5">
            {summary.relevantCount}
          </span>
        )}
      </div>
    </Link>
  );
}

function TooltipPanel({ summary }: { summary: HeatmapSummary | null }) {
  if (!summary) {
    return (
      <div className="py-4 text-sm text-muted-foreground" aria-live="polite">
        Hover or focus any tile on the map to inspect its legislative activity, or click a state to compare it with Federal policy.
      </div>
    );
  }

  const compareUrl =
    summary.jurisdiction.code === "US"
      ? "/?j=US,CA"
      : `/?j=US,${summary.jurisdiction.code}`;

  return (
    <div className="space-y-4" aria-live="polite">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-base text-foreground">
          {summary.jurisdiction.name}
        </span>
        <Badge
          variant={summary.jurisdiction.level === "FEDERAL" ? "blue" : "neutral"}
          label={summary.jurisdiction.level === "FEDERAL" ? "Federal" : summary.jurisdiction.code}
        />
      </div>
      <dl className="space-y-2 text-sm">
        <div className="flex items-center justify-between border-b border-border/60 pb-1.5">
          <dt className="text-muted-foreground">Relevant instruments</dt>
          <dd className="font-semibold text-foreground">{summary.relevantCount}</dd>
        </div>
        <div className="flex items-center justify-between border-b border-border/60 pb-1.5">
          <dt className="text-muted-foreground">Pending (proposed)</dt>
          <dd className="font-semibold text-foreground">{summary.pendingCount}</dd>
        </div>
        <div className="flex items-center justify-between border-b border-border/60 pb-1.5">
          <dt className="text-muted-foreground">Issue areas covered</dt>
          <dd className="font-semibold text-foreground">
            {summary.issueTagCount} of {summary.totalIssueTags}
          </dd>
        </div>
        <div className="flex items-center justify-between">
          <dt className="text-muted-foreground">Editor notes</dt>
          <dd className="font-semibold text-foreground">{summary.cellNoteCount}</dd>
        </div>
      </dl>
      <Button asChild variant="outline" size="sm" className="w-full gap-1.5">
        <Link href={compareUrl}>
          Compare with Federal
          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
        </Link>
      </Button>
    </div>
  );
}

function Legend({ maxCount }: { maxCount: number }) {
  const steps = 5;
  const labels = Array.from({ length: steps + 1 }, (_, i) =>
    Math.round((maxCount * i) / steps)
  );

  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground">
      <span>0</span>
      <div className="flex h-3 rounded-md overflow-hidden border border-border/60">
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
}: {
  summaries: HeatmapSummary[];
  freshness: PublicFreshness;
}) {
  const [hovered, setHovered] = useState<HeatmapSummary | null>(null);

  const maxCount = useMemo(
    () => Math.max(...summaries.map((s) => s.relevantCount), 1),
    [summaries]
  );

  const kpis = useMemo(() => {
    let totalRelevant = 0;
    let activeJurisdictions = 0;
    let totalPending = 0;
    let totalNotes = 0;
    for (const s of summaries) {
      totalRelevant += s.relevantCount;
      if (s.relevantCount > 0) activeJurisdictions += 1;
      totalPending += s.pendingCount;
      totalNotes += s.cellNoteCount;
    }
    return { totalRelevant, activeJurisdictions, totalPending, totalNotes };
  }, [summaries]);

  const positioned = summaries.filter(
    (s) => STATE_GRID_POSITIONS[s.jurisdiction.code] != null
  );

  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="mx-auto max-w-[1440px] px-4 py-6 pb-16 sm:px-6 space-y-6"
    >
      <div className="space-y-1">
        <Heading level={1}>National Heatmap</Heading>
        <p className="paragraph-text text-sm text-muted-foreground">
          Title IX legislative activity across all 50 states and the federal government. Click any tile to compare it with federal policy.
        </p>
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Card padding={4}>
          <div className="text-xs font-medium text-muted-foreground">Relevant Instruments</div>
          <div className="mt-1 text-2xl font-bold text-foreground">{kpis.totalRelevant}</div>
        </Card>
        <Card padding={4}>
          <div className="text-xs font-medium text-muted-foreground">Active Jurisdictions</div>
          <div className="mt-1 text-2xl font-bold text-foreground">{kpis.activeJurisdictions}</div>
        </Card>
        <Card padding={4}>
          <div className="text-xs font-medium text-muted-foreground">Pending Proposals</div>
          <div className="mt-1 text-2xl font-bold text-foreground">{kpis.totalPending}</div>
        </Card>
        <Card padding={4}>
          <div className="text-xs font-medium text-muted-foreground">Editor Notes</div>
          <div className="mt-1 text-2xl font-bold text-foreground">{kpis.totalNotes}</div>
        </Card>
      </div>

      <div className="grid gap-6 lg:grid-cols-[1fr_300px]">
        <Card padding={6}>
          <div
            role="region"
            aria-label="United States Title IX legislative activity tile map"
            className="grid gap-1.5 mx-auto"
            style={{
              gridTemplateColumns: `repeat(${GRID_COLS}, minmax(0, 1fr))`,
              gridTemplateRows: `repeat(${GRID_ROWS}, minmax(0, 1fr))`,
              maxWidth: "740px",
            }}
          >
            {positioned.map((summary) => (
              <StateTile
                key={summary.jurisdictionId}
                summary={summary}
                maxCount={maxCount}
                onHover={setHovered}
              />
            ))}
          </div>

          <div className="mt-6 flex justify-center">
            <Legend maxCount={maxCount} />
          </div>
        </Card>

        <Card padding={5} className="h-fit lg:sticky lg:top-20">
          <div className="space-y-3">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Jurisdiction Details
            </h2>
            <TooltipPanel summary={hovered} />
          </div>
        </Card>
      </div>

      <PublicDataFreshness freshness={freshness} />
    </main>
  );
}
