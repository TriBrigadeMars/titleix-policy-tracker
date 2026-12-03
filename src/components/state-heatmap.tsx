"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { PublicDataFreshness } from "@/components/public-data-freshness";
import { ActiveFilterBar } from "@/components/dashboard";
import { GeoDataTable, type GeoTableColumn, type GeoTableRow } from "@/components/geo-data-table";
import { GeoDetailDrawer } from "@/components/geo-detail-drawer";
import { MapPaletteScope, UsSvgMap, useMapPatternIds, HATCH_CROSS_ID, HATCH_DIAG_ID, type MapDatum } from "@/components/us-svg-map";
import { SEQUENTIAL_CLASS_COUNT } from "@/lib/appearance/map-palettes";
import {
  REPORTED_INCIDENT_NOTICE,
  classRangeLabels,
  classifyValue,
  computeClassBreaks,
  formatCi,
  formatGeoValue,
  isReportedIncident,
  type GeoMetricOption,
  type GeoStateSummary,
} from "@/lib/geo/queries";
import { US_MAP_SHAPES, shapeByCode } from "@/lib/geo/us-states-svg";
import { publicCellHref } from "@/lib/public-cell";
import type { PublicFreshness } from "@/lib/queries";
import { serializeView, type ViewState } from "@/lib/view-state";
import type { HeatmapSummary, IssueTag } from "@/types";

export const POLICY_MODE = "policy";
const TABLE_ID = "geo-data-table";

// ── Pure view-model builders (exported for tests) ───────────────────────

/** `/heatmap` URL keeping every active view filter plus `m` (metric) and `sel`. */
export function heatmapHref(
  viewState: ViewState | undefined,
  extra: { m?: string | null; sel?: string | null }
): string {
  const parts: string[] = [];
  const base = viewState ? serializeView(viewState) : "";
  if (base) parts.push(base);
  if (extra.m && extra.m !== POLICY_MODE) parts.push(`m=${encodeURIComponent(extra.m)}`);
  if (extra.sel) parts.push(`sel=${encodeURIComponent(extra.sel)}`);
  return parts.length > 0 ? `/heatmap?${parts.join("&")}` : "/heatmap";
}

/** Instruments that exist but are hidden by the active filters (0 if none). */
export function hiddenByFilters(summary: HeatmapSummary): number {
  return summary.unfilteredCount !== undefined &&
    summary.relevantCount === 0 &&
    summary.unfilteredCount > 0
    ? summary.unfilteredCount
    : 0;
}

const seqFill = (i: number) => `var(--map-seq-${i})`;
const seqLabel = (i: number) => `var(--map-seq-${i}-label)`;
const neuFill = (i: number) => `var(--map-neu-${i})`;
const neuLabel = (i: number) => `var(--map-neu-${i}-label)`;

export interface MapModel {
  data: Map<string, MapDatum>;
  rows: GeoTableRow[];
  columns: GeoTableColumn[];
  valueLabel: string;
  legend: LegendItem[];
}

export interface LegendItem {
  label: string;
  fill: string;
  pattern?: "diagonal" | "cross";
}

export function buildPolicyModel(
  summaries: readonly HeatmapSummary[],
  viewState: ViewState | undefined
): MapModel {
  const byCode = new Map(summaries.map((s) => [s.jurisdiction.code, s]));
  const breaks = computeClassBreaks(summaries.map((s) => s.relevantCount));
  const data = new Map<string, MapDatum>();
  const rows: GeoTableRow[] = [];

  for (const shape of US_MAP_SHAPES) {
    const s = byCode.get(shape.code);
    const href = heatmapHref(viewState, { sel: shape.code });
    if (!s) {
      data.set(shape.code, {
        code: shape.code,
        fill: "var(--map-nodata-fill)",
        labelColor: "var(--map-nodata-label)",
        pattern: "diagonal",
        shortLabel: "—",
        ariaLabel: `${shape.name} (${shape.code}): not tracked in the policy matrix.`,
        tooltip: ["Not tracked"],
      });
      rows.push({
        code: shape.code,
        geoId: shape.geoId,
        name: shape.name,
        sortValue: null,
        valueText: "Not tracked",
        cells: { pending: "—", tags: "—", notes: "—" },
        href,
      });
      continue;
    }
    const hidden = hiddenByFilters(s);
    const n = s.relevantCount;
    const cls = n === 0 ? 0 : classifyValue(n, breaks);
    const plural = n === 1 ? "" : "s";
    const hiddenText = hidden > 0 ? ` ${hidden} hidden by current filters.` : "";
    data.set(shape.code, {
      code: shape.code,
      fill: hidden > 0 ? "var(--map-supp-fill)" : seqFill(cls),
      labelColor: hidden > 0 ? "var(--map-supp-label)" : seqLabel(cls),
      pattern: hidden > 0 ? "cross" : "none",
      shortLabel: hidden > 0 ? `0 / ${hidden}` : String(n),
      ariaLabel: `${shape.name} (${shape.code}): ${n} relevant instrument${plural}.${hiddenText}`,
      tooltip: [
        `${n} relevant instrument${plural}`,
        `${s.pendingCount} pending`,
        ...(hidden > 0 ? [`${hidden} hidden by filters`] : []),
      ],
    });
    rows.push({
      code: shape.code,
      geoId: shape.geoId,
      name: shape.name,
      sortValue: n,
      valueText: hidden > 0 ? `0 (${hidden} hidden by filters)` : String(n),
      cells: {
        pending: String(s.pendingCount),
        tags: `${s.issueTagCount} of ${s.totalIssueTags}`,
        notes: String(s.cellNoteCount),
      },
      href,
    });
  }

  const ranges = classRangeLabels(breaks);
  return {
    data,
    rows,
    columns: [
      { id: "pending", label: "Pending" },
      { id: "tags", label: "Issue areas" },
      { id: "notes", label: "Editor notes" },
    ],
    valueLabel: "Relevant instruments",
    legend: [
      { label: "0", fill: seqFill(0) },
      ...ranges.map((label, i) => ({ label, fill: seqFill(Math.min(i, SEQUENTIAL_CLASS_COUNT - 1)) })),
      { label: "0 / N: hidden by current filters", fill: "var(--map-supp-fill)", pattern: "cross" as const },
      { label: "Not tracked", fill: "var(--map-nodata-fill)", pattern: "diagonal" as const },
    ],
  };
}

export function buildGeoModel(summary: GeoStateSummary, viewState: ViewState | undefined): MapModel {
  const neutral = summary.paletteKind === "neutral" || isReportedIncident(summary.metric.measureType);
  const fillFor = neutral ? neuFill : seqFill;
  const labelFor = neutral ? neuLabel : seqLabel;
  const unit = summary.metric.unit;
  const data = new Map<string, MapDatum>();
  const rows: GeoTableRow[] = [];
  const usedReasons = new Set<string>();
  let anyNoData = false;

  for (const r of summary.rows) {
    const bin = r.bin;
    const exposeNumeric = bin.kind === "CLASS" || bin.kind === "ZERO";
    const valueText =
      bin.kind === "CLASS" && r.value !== null ? formatGeoValue(r.value, unit) : bin.label;
    const ci = exposeNumeric ? formatCi(r.ciLow, r.ciHigh, unit) : null;
    let datum: MapDatum;
    if (bin.kind === "NO_DATA") {
      anyNoData = true;
      datum = {
        code: r.code,
        fill: "var(--map-nodata-fill)",
        labelColor: "var(--map-nodata-label)",
        pattern: "diagonal",
        shortLabel: "—",
        ariaLabel: `${r.name} (${r.code}): ${bin.label}.`,
        tooltip: [bin.label],
      };
    } else if (bin.kind === "SUPPRESSED") {
      usedReasons.add(bin.label);
      datum = {
        code: r.code,
        fill: "var(--map-supp-fill)",
        labelColor: "var(--map-supp-label)",
        pattern: "cross",
        shortLabel: bin.suppression === "PH" || bin.suppression === "GQ" ? bin.label : "S",
        ariaLabel: `${r.name} (${r.code}): ${bin.label}.`,
        tooltip: [bin.label, ...(r.footnote ? [r.footnote] : [])],
      };
    } else {
      const cls = bin.classIndex ?? 0;
      datum = {
        code: r.code,
        fill: fillFor(cls),
        labelColor: labelFor(cls),
        pattern: "none",
        shortLabel: bin.kind === "ZERO" ? "0" : formatGeoValue(r.value ?? 0),
        ariaLabel: `${r.name} (${r.code}): ${valueText}${ci ? `, ${ci}` : ""}.`,
        tooltip: [valueText, ...(ci ? [ci] : []), ...(r.footnote ? [r.footnote] : [])],
      };
    }
    data.set(r.code, datum);
    rows.push({
      code: r.code,
      geoId: r.geoId,
      name: r.name,
      sortValue: bin.kind === "CLASS" ? r.value : bin.kind === "ZERO" ? 0 : null,
      valueText,
      cells: { ci: ci ?? "—", note: r.footnote ?? "" },
      href: heatmapHref(viewState, { m: summary.metric.id, sel: r.code }),
    });
  }

  const legend: LegendItem[] = [
    { label: "0", fill: fillFor(0) },
    ...summary.classLabels.map((label, i) => ({
      label,
      fill: fillFor(Math.min(i, SEQUENTIAL_CLASS_COUNT - 1)),
    })),
  ];
  if (anyNoData) legend.push({ label: "No data", fill: "var(--map-nodata-fill)", pattern: "diagonal" });
  if (usedReasons.size > 0) {
    legend.push({ label: [...usedReasons].join(" / "), fill: "var(--map-supp-fill)", pattern: "cross" });
  }

  return {
    data,
    rows,
    columns: [
      { id: "ci", label: "95% CI" },
      { id: "note", label: "Footnote" },
    ],
    valueLabel: unit ? `${summary.metric.label} (${unit})` : summary.metric.label,
    legend,
  };
}

// ── Components ──────────────────────────────────────────────────────────

function Legend({ items, title }: { items: LegendItem[]; title: string }) {
  const { pid } = useMapPatternIds();
  return (
    <div className="mt-4">
      <p className="mb-1 text-xs font-medium text-muted-foreground">{title}</p>
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
        {items.map((item) => (
          <li key={item.label} className="flex items-center gap-1.5">
            <svg width="18" height="12" aria-hidden="true" className="geo-swatch shrink-0">
              <rect
                width="18"
                height="12"
                rx="2"
                style={{
                  fill:
                    item.pattern === "diagonal"
                      ? `url(#${pid}-${HATCH_DIAG_ID})`
                      : item.pattern === "cross"
                        ? `url(#${pid}-${HATCH_CROSS_ID})`
                        : item.fill,
                  stroke: "var(--map-stroke)",
                }}
              />
            </svg>
            <span>{item.label}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** One debounced polite status node: announces committed selections only. */
function useAnnouncer(delay = 300) {
  const [message, setMessage] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  const announce = useCallback(
    (text: string) => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setMessage(text), delay);
    },
    [delay]
  );
  return { message, announce };
}

export function StateHeatmap({
  summaries,
  freshness,
  viewState,
  dropped = [],
  issueTags = [],
  metricOptions = [],
  geoSummary = null,
  selected = null,
}: {
  summaries: HeatmapSummary[];
  freshness: PublicFreshness;
  /** Parsed URL view. Absent = defaults; compare links match the legacy ones. */
  viewState?: ViewState;
  dropped?: string[];
  /** Tag catalog for chip labels (only needed when `t` is set). */
  issueTags?: Pick<IssueTag, "slug" | "label">[];
  /** State-level spatial metrics available as overlays. */
  metricOptions?: GeoMetricOption[];
  /** Classified overlay for the selected metric (`?m=`), or null for policy mode. */
  geoSummary?: GeoStateSummary | null;
  /** USPS code resolved from `?sel=` on the server. */
  selected?: string | null;
}) {
  const router = useRouter();
  const modeSelectId = useId();
  const [selectedCode, setSelectedCode] = useState<string | null>(selected);
  const [scrollTable, setScrollTable] = useState(false);
  const { message, announce } = useAnnouncer();
  const metricId = geoSummary?.metric.id ?? null;

  useEffect(() => setSelectedCode(selected), [selected]);

  const model = useMemo(
    () => (geoSummary ? buildGeoModel(geoSummary, viewState) : buildPolicyModel(summaries, viewState)),
    [geoSummary, summaries, viewState]
  );
  const policyByCode = useMemo(
    () => new Map(summaries.map((s) => [s.jurisdiction.code, s])),
    [summaries]
  );

  const filteredTotals = summaries.some((s) => s.unfilteredCount !== undefined)
    ? summaries.reduce(
        (acc, s) => ({ shown: acc.shown + s.relevantCount, total: acc.total + (s.unfilteredCount ?? 0) }),
        { shown: 0, total: 0 }
      )
    : undefined;

  const select = useCallback(
    (code: string, origin: "map" | "table") => {
      const shape = shapeByCode(code);
      if (!shape) return;
      setSelectedCode(shape.code);
      setScrollTable(origin === "map");
      // Same page, same data: update the URL without a server round trip.
      window.history.replaceState(null, "", heatmapHref(viewState, { m: metricId, sel: shape.code }));
      const row = model.rows.find((r) => r.code === shape.code);
      announce(`Selected ${shape.name}${row ? `: ${row.valueText}` : ""}. Details panel open.`);
    },
    [announce, metricId, model.rows, viewState]
  );

  const clearSelection = useCallback(() => {
    const code = selectedCode;
    setSelectedCode(null);
    window.history.replaceState(null, "", heatmapHref(viewState, { m: metricId }));
    announce("Details closed.");
    // Return focus to the shape that opened the panel.
    if (code) {
      requestAnimationFrame(() => {
        document.querySelector<SVGGElement>(`.geo-shape-g[data-code="${code}"]`)?.focus();
      });
    }
  }, [announce, metricId, selectedCode, viewState]);

  const selectedShape = selectedCode ? shapeByCode(selectedCode) : undefined;
  const selectedPolicy = selectedShape ? policyByCode.get(selectedShape.code) : undefined;
  const selectedGeoRow = selectedShape && geoSummary
    ? geoSummary.rows.find((r) => r.code === selectedShape.code)
    : undefined;

  const mapTitle = geoSummary
    ? `${geoSummary.metric.label} by state and territory`
    : "Title IX legislative activity by state and territory";
  const mapDescription = geoSummary
    ? `Hexagon map, one equal-size tile per state. Values are grouped into ${model.legend.length} legend classes. Hatched tiles have no data; cross-hatched tiles are suppressed by the source. The table below lists every value.`
    : "Hexagon map, one equal-size tile per state plus a federal tile. Darker tiles have more relevant instruments. Cross-hatched tiles have instruments hidden by the current filters. The table below lists every count.";

  return (
    <main id="main-content" tabIndex={-1} className="container mx-auto py-8 px-4 pb-20">
      <h1 className="text-3xl font-bold mb-2">National Heatmap</h1>
      <p className="text-muted-foreground mb-6">
        Title IX legislative activity across the states, territories and the federal government. Select
        any state for details and a side-by-side comparison with federal policy.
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

      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {message}
      </div>

      <MapPaletteScope>
        <div className="grid gap-6 lg:grid-cols-[1fr_320px]">
          <Card>
            <CardContent className="pt-6 space-y-4">
              {metricOptions.length > 0 && (
                <div className="flex flex-col gap-1">
                  <label htmlFor={modeSelectId} className="text-sm font-medium">
                    Map layer
                  </label>
                  <select
                    id={modeSelectId}
                    value={metricId ?? POLICY_MODE}
                    onChange={(e) =>
                      router.push(heatmapHref(viewState, { m: e.target.value, sel: selectedCode }), {
                        scroll: false,
                      })
                    }
                    className="h-9 max-w-md rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <option value={POLICY_MODE}>Legislative policy count</option>
                    {metricOptions.map((o) => (
                      <option key={o.metricId} value={o.metricId}>
                        {o.metricLabel} — {o.datasetName}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {geoSummary && (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="font-medium">{geoSummary.metric.label}</span>
                    <span className="text-muted-foreground">
                      {geoSummary.dataset.sourceAgency}, release {geoSummary.release.releaseLabel}
                    </span>
                    {geoSummary.frozenBadge && (
                      <Badge variant="outline" title="This dataset is no longer updated by its source.">
                        {geoSummary.frozenBadge}
                      </Badge>
                    )}
                    {geoSummary.dataset.isCommunityMirror && <Badge variant="outline">Community mirror</Badge>}
                  </div>
                  {(geoSummary.reportedIncidentNotice || isReportedIncident(geoSummary.metric.measureType)) && (
                    <p role="note" className="rounded-md border border-border bg-muted p-3 text-sm text-foreground">
                      <strong className="font-semibold">About reported incidents: </strong>
                      {geoSummary.reportedIncidentNotice ?? REPORTED_INCIDENT_NOTICE}
                    </p>
                  )}
                  {geoSummary.dataset.provenanceNote && (
                    <p className="text-xs text-muted-foreground">{geoSummary.dataset.provenanceNote}</p>
                  )}
                  {geoSummary.metric.interpretation && (
                    <p className="text-xs text-muted-foreground">{geoSummary.metric.interpretation}</p>
                  )}
                </div>
              )}

              <a
                href={`#${TABLE_ID}`}
                className="sr-only focus:not-sr-only focus:inline-block focus:rounded-md focus:bg-background focus:px-3 focus:py-1 focus:text-sm focus:ring-2 focus:ring-ring"
              >
                Skip map, go to data table
              </a>

              <UsSvgMap
                data={model.data}
                title={mapTitle}
                description={mapDescription}
                selectedCode={selectedCode}
                onSelect={(code) => select(code, "map")}
                showFederal={!geoSummary}
              />

              <Legend items={model.legend} title={model.valueLabel} />
            </CardContent>
          </Card>

          <div className="lg:sticky lg:top-20 h-fit">
            {selectedShape ? (
              <GeoDetailDrawer
                shape={selectedShape}
                policy={selectedPolicy}
                geoRow={selectedGeoRow}
                geoSummary={geoSummary}
                compareHref={selectedPolicy ? publicCellHref(selectedShape.code, null, viewState) : undefined}
                onClose={clearSelection}
              />
            ) : (
              <Card>
                <CardContent className="pt-6 text-sm text-muted-foreground">
                  Select a state on the map or in the table to see its statutes, pending bills and data
                  details.
                </CardContent>
              </Card>
            )}
          </div>
        </div>

        <div className="mt-8">
          <h2 className="mb-3 text-xl font-semibold">Data table</h2>
          <GeoDataTable
            id={TABLE_ID}
            caption={`${mapTitle}. Sortable; select a row to open its details.`}
            valueLabel={model.valueLabel}
            rows={model.rows}
            extraColumns={model.columns}
            selectedCode={selectedCode}
            onSelect={(code) => select(code, "table")}
            scrollToSelection={scrollTable}
          />
        </div>
      </MapPaletteScope>

      <PublicDataFreshness freshness={freshness} />
    </main>
  );
}
