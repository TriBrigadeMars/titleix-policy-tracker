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
} from "@/lib/geo/format";
import { US_MAP_SHAPES, shapeByCode } from "@/lib/geo/us-states-svg";
import { publicCellHref } from "@/lib/public-cell";
import { BivariateExplorer, exportHref, useGeoJson } from "@/components/bivariate-explorer";
import { MapLibreDrilldown } from "@/components/maplibre-drilldown";
import { DRILLDOWN_SCALES, type Baseline, type DrilldownScale } from "@/lib/geo/bivariate-types";
import type { GeoDrilldown } from "@/lib/geo/bivariate";
import type { PublicFreshness } from "@/lib/queries";
import type { CustomOverlay, CustomOverlayOption } from "@/lib/geo/custom-overlay";
import {
  CUSTOM_LAYER_PREFIX,
  DEFAULT_VIEW_STATE,
  PILLAR_LABELS,
  serializeView,
  type Pillar,
  type ViewState,
} from "@/lib/view-state";
import type { HeatmapSummary, IssueTag } from "@/types";

export const POLICY_MODE = "policy";
const TABLE_ID = "geo-data-table";

/** Map modes: `policy` / `overlay` are server-rendered; the rest load client-side. */
export const HEATMAP_MODES = ["policy", "overlay", "bivariate", "drilldown"] as const;
export type HeatmapMode = (typeof HEATMAP_MODES)[number];

export const HEATMAP_MODE_LABELS: Record<HeatmapMode, string> = {
  policy: "Policy",
  overlay: "Spatial Overlay",
  bivariate: "Bivariate",
  drilldown: "County/Local Drill-Down",
};

export function parseHeatmapMode(value: string | null | undefined): HeatmapMode | null {
  return (HEATMAP_MODES as readonly string[]).includes(value ?? "") ? (value as HeatmapMode) : null;
}

export function parseNationBaseline(value: string | null | undefined): Baseline {
  return value === "state" ? "state" : "nation";
}

export const DRILLDOWN_SCALE_LABELS: Record<DrilldownScale, string> = {
  COUNTY: "Counties",
  PLACE: "Cities / places",
  LEA: "School districts (LEA)",
  TRACT: "Census tracts",
  ZCTA: "ZIP code areas (ZCTA)",
  CAMPUS: "Campuses",
  HPSA: "Health professional shortage areas",
};

// ── Pure view-model builders (exported for tests) ───────────────────────

/** `/heatmap` URL keeping every active view filter plus `m` (metric) and `sel`. */
export function heatmapHref(
  viewState: ViewState | undefined,
  extra: { m?: string | null; sel?: string | null; mode?: HeatmapMode | null; nb?: Baseline | null }
): string {
  const parts: string[] = [];
  // One overlay slot: choosing a spatial metric (`m`) clears a custom layer (`l`).
  const metricChosen = Boolean(extra.m && extra.m !== POLICY_MODE);
  const view = viewState && metricChosen && viewState.l ? { ...viewState, l: undefined } : viewState;
  const base = view ? serializeView(view) : "";
  if (base) parts.push(base);
  if (extra.m && extra.m !== POLICY_MODE) parts.push(`m=${encodeURIComponent(extra.m)}`);
  if (extra.sel) parts.push(`sel=${encodeURIComponent(extra.sel)}`);
  // Client-side modes and the non-default baseline only; defaults are omitted.
  if (extra.mode === "bivariate" || extra.mode === "drilldown") parts.push(`mode=${extra.mode}`);
  if (extra.nb === "state") parts.push("nb=state");
  return parts.length > 0 ? `/heatmap?${parts.join("&")}` : "/heatmap";
}

/** "Title IX", "Title IX and Title VI", "Title IX, Title VI and Title VII". */
export function pillarPhrase(pillars: readonly Pillar[] | undefined): string {
  const list = (pillars && pillars.length > 0 ? pillars : DEFAULT_VIEW_STATE.p).map((p) => PILLAR_LABELS[p]);
  if (list.length === 1) return list[0];
  return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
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

/**
 * Map/table model for a custom-dataset overlay. Colours come from the live
 * map palette (`--map-seq-*`, derived from the theme by `MapPaletteScope`);
 * every tile also carries a text value or category code, so colour is never
 * the only cue.
 */
export function buildCustomModel(overlay: CustomOverlay, viewState: ViewState | undefined): MapModel {
  const data = new Map<string, MapDatum>();
  const rows: GeoTableRow[] = [];
  const usedReasons = new Set<string>();
  let anyNoData = false;
  const categorical = overlay.valueKind === "categorical";
  const codeFor = new Map(overlay.categories.map((c) => [c.classIndex, c.code]));
  const view: ViewState | undefined = viewState ? { ...viewState, l: overlay.layer } : undefined;

  for (const r of overlay.rows) {
    const bin = r.bin;
    let datum: MapDatum;
    if (bin.kind === "NO_DATA") {
      anyNoData = true;
      datum = {
        code: r.code,
        fill: "var(--map-nodata-fill)",
        labelColor: "var(--map-nodata-label)",
        pattern: "diagonal",
        shortLabel: "—",
        ariaLabel: `${r.name} (${r.code}): ${r.valueText}.`,
        tooltip: [r.valueText],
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
        tooltip: [bin.label],
      };
    } else {
      const cls = Math.min(bin.classIndex ?? 0, SEQUENTIAL_CLASS_COUNT - 1);
      const categoryCode = categorical ? codeFor.get(cls) : undefined;
      datum = {
        code: r.code,
        fill: seqFill(cls),
        labelColor: seqLabel(cls),
        pattern: "none",
        shortLabel: categorical
          ? (categoryCode ?? "•")
          : bin.kind === "ZERO"
            ? "0"
            : formatGeoValue(r.value ?? 0),
        ariaLabel: `${r.name} (${r.code}): ${r.valueText}.`,
        tooltip: [r.valueText],
      };
    }
    data.set(r.code, datum);
    rows.push({
      code: r.code,
      geoId: r.geoId,
      name: r.name,
      sortValue: categorical ? null : bin.kind === "CLASS" ? r.value : bin.kind === "ZERO" ? 0 : null,
      valueText: r.valueText,
      cells: categorical
        ? { category: bin.kind === "CLASS" ? (codeFor.get(bin.classIndex ?? -1) ?? "—") : "—" }
        : {},
      href: heatmapHref(view, { sel: r.code }),
    });
  }

  const legend: LegendItem[] = categorical
    ? overlay.categories.map((c) => ({
        label: `${c.code}: ${c.label} (${c.count})`,
        fill: seqFill(c.classIndex),
      }))
    : [
        { label: "0", fill: seqFill(0) },
        ...overlay.classLabels.map((label, i) => ({
          label,
          fill: seqFill(Math.min(i, SEQUENTIAL_CLASS_COUNT - 1)),
        })),
      ];
  if (anyNoData) legend.push({ label: "No data", fill: "var(--map-nodata-fill)", pattern: "diagonal" });
  if (usedReasons.size > 0) {
    legend.push({ label: [...usedReasons].join(" / "), fill: "var(--map-supp-fill)", pattern: "cross" });
  }

  const unit = overlay.field.unit;
  return {
    data,
    rows,
    columns: categorical ? [{ id: "category", label: "Legend code" }] : [],
    valueLabel: unit ? `${overlay.field.label} (${unit})` : overlay.field.label,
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
        {items.map((item, i) => (
          <li key={`${item.label}:${i}`} className="flex items-center gap-1.5">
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

const SEGMENT_CLS =
  "h-9 rounded-md border border-input px-3 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-primary aria-pressed:text-primary-foreground disabled:opacity-50";
const SELECT_CLS =
  "h-9 max-w-md rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function ModeSwitcher({
  mode,
  onChange,
  overlayAvailable,
}: {
  mode: HeatmapMode;
  onChange: (mode: HeatmapMode) => void;
  overlayAvailable: boolean;
}) {
  return (
    <div role="group" aria-label="Map mode" className="flex flex-wrap gap-1">
      {HEATMAP_MODES.map((m) => (
        <button
          key={m}
          type="button"
          className={SEGMENT_CLS}
          aria-pressed={mode === m}
          data-mode={m}
          disabled={m === "overlay" && !overlayAvailable}
          onClick={() => onChange(m)}
        >
          {HEATMAP_MODE_LABELS[m]}
        </button>
      ))}
    </div>
  );
}

function BaselineToggle({ baseline, onChange }: { baseline: Baseline; onChange: (b: Baseline) => void }) {
  return (
    <fieldset className="flex flex-wrap items-center gap-3 text-sm">
      <legend className="sr-only">Percentile baseline</legend>
      <span className="font-medium">Baseline:</span>
      {(["nation", "state"] as const).map((b) => (
        <label key={b} className="flex items-center gap-1.5">
          <input type="radio" name="geo-baseline" value={b} checked={baseline === b} onChange={() => onChange(b)} />
          {b === "nation" ? "Nation" : "Within state"}
        </label>
      ))}
    </fieldset>
  );
}

function ExportLinks({ view, params }: { view: "summary" | "drilldown"; params: Record<string, string | null | undefined> }) {
  return (
    <div className="flex flex-wrap gap-3 text-sm">
      <a className="underline" href={exportHref("geojson", view, params)} download>
        Export GeoJSON
      </a>
      <a className="underline" href={exportHref("csv", view, params)} download>
        Export CSV
      </a>
    </div>
  );
}

function DrilldownPanel({
  stateCode,
  onStateChange,
  metricId,
  metricOptions,
  baseline,
}: {
  stateCode: string | null;
  onStateChange: (code: string) => void;
  metricId: string | null;
  metricOptions: GeoMetricOption[];
  baseline: Baseline;
}) {
  const stateSelectId = useId();
  const scaleSelectId = useId();
  const metricSelectId = useId();
  const [scale, setScale] = useState<DrilldownScale>("COUNTY");
  const [metric, setMetric] = useState<string | null>(metricId);
  const [unitCode, setUnitCode] = useState<string | null>(null);
  useEffect(() => setUnitCode(null), [stateCode, scale]);

  const states = US_MAP_SHAPES.filter((s) => s.kind !== "federal");
  const q = new URLSearchParams();
  if (stateCode) q.set("state", stateCode);
  q.set("scale", scale);
  if (metric) q.set("metric", metric);
  q.set("baseline", baseline);
  const data = useGeoJson<GeoDrilldown>(stateCode ? `/api/geo/drilldown?${q.toString()}` : null);

  return (
    <div className="space-y-4" data-testid="drilldown-panel">
      <div className="flex flex-wrap gap-4">
        <div className="flex flex-col gap-1">
          <label htmlFor={stateSelectId} className="text-sm font-medium">State</label>
          <select id={stateSelectId} className={SELECT_CLS} value={stateCode ?? ""} onChange={(e) => onStateChange(e.target.value)}>
            <option value="" disabled>Choose a state…</option>
            {states.map((s) => (
              <option key={s.code} value={s.code}>{s.name}</option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={scaleSelectId} className="text-sm font-medium">Geography</label>
          <select id={scaleSelectId} className={SELECT_CLS} value={scale} onChange={(e) => setScale(e.target.value as DrilldownScale)}>
            {DRILLDOWN_SCALES.map((s) => (
              <option key={s} value={s}>{DRILLDOWN_SCALE_LABELS[s]}</option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={metricSelectId} className="text-sm font-medium">Metric</label>
          <select id={metricSelectId} className={SELECT_CLS} value={metric ?? ""} onChange={(e) => setMetric(e.target.value || null)}>
            <option value="">Boundaries only</option>
            {metricOptions.map((o) => (
              <option key={o.metricId} value={o.metricId}>{o.metricLabel} — {o.datasetName}</option>
            ))}
          </select>
        </div>
      </div>

      {!stateCode && (
        <p className="text-sm text-muted-foreground">Choose a state (or select one on the Policy map) to drill down.</p>
      )}
      {data.status === "loading" && <p className="text-sm text-muted-foreground">Loading…</p>}
      {data.status === "unauthorized" && (
        <p className="text-sm text-muted-foreground">Sign in to use the county and local drill-down.</p>
      )}
      {data.status === "error" && <p role="alert" className="text-sm">{data.message}</p>}
      {data.status === "ok" && (
        <>
          {data.data.reportedIncidentNotice && (
            <p role="note" className="rounded-md border border-border bg-muted p-3 text-sm text-foreground">
              <strong className="font-semibold">About reported incidents: </strong>
              {data.data.reportedIncidentNotice}
            </p>
          )}
          {data.data.policyCodings.length > 0 && (
            <p className="text-xs text-muted-foreground">
              State policy coding:{" "}
              {data.data.policyCodings.map((c) => `${c.domain} ${c.policyClass ?? "—"} (${c.label})`).join(" · ")}
            </p>
          )}
          {metric && (
            <ExportLinks view="drilldown" params={{ metric, state: stateCode, scale, baseline }} />
          )}
          {data.data.units.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No {DRILLDOWN_SCALE_LABELS[scale].toLowerCase()} are loaded for this state yet.
            </p>
          ) : (
            <MapLibreDrilldown
              key={`${stateCode}:${scale}`}
              drilldown={data.data}
              selectedCode={unitCode}
              onSelect={setUnitCode}
            />
          )}
        </>
      )}
    </div>
  );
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
  geoEnabled,
  initialMode = null,
  initialBaseline = "nation",
  customOptions = [],
  customOverlay = null,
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
  /** Whether the geo module is on; defaults to "any overlay metric exists". */
  geoEnabled?: boolean;
  /** `?mode=` (bivariate / drilldown); also restored from the URL after hydration. */
  initialMode?: HeatmapMode | null;
  /** `?nb=` Nation-vs.-State percentile baseline. */
  initialBaseline?: Baseline;
  /** Custom datasets this viewer may overlay (already access-checked on the server). */
  customOptions?: CustomOverlayOption[];
  /** Classified custom overlay for `?l=user:<id>`, or null. */
  customOverlay?: CustomOverlay | null;
}) {
  const router = useRouter();
  const modeSelectId = useId();
  const [selectedCode, setSelectedCode] = useState<string | null>(selected);
  const [scrollTable, setScrollTable] = useState(false);
  const { message, announce } = useAnnouncer();
  const metricId = geoSummary?.metric.id ?? null;
  const customAvailable = customOptions.length > 0 || customOverlay !== null;
  const geoAvailable = (geoEnabled ?? (metricOptions.length > 0 || geoSummary !== null)) || customAvailable;
  const overlayActive = geoSummary !== null || customOverlay !== null;
  const [clientMode, setClientMode] = useState<"bivariate" | "drilldown" | null>(
    initialMode === "bivariate" || initialMode === "drilldown" ? initialMode : null
  );
  const [baseline, setBaseline] = useState<Baseline>(initialBaseline);
  const mode: HeatmapMode = clientMode ?? (overlayActive ? "overlay" : "policy");

  useEffect(() => setSelectedCode(selected), [selected]);

  // `mode` / `nb` are client-only params: restore them from a shared link.
  useEffect(() => {
    if (!geoAvailable) return;
    const q = new URLSearchParams(window.location.search);
    const m = parseHeatmapMode(q.get("mode"));
    if (m === "bivariate" || m === "drilldown") setClientMode(m);
    if (q.has("nb")) setBaseline(parseNationBaseline(q.get("nb")));
  }, [geoAvailable]);

  const hrefExtra = useCallback(
    (extra: { sel?: string | null; mode?: HeatmapMode | null; nb?: Baseline | null } = {}) => ({
      m: metricId,
      mode: extra.mode === undefined ? clientMode : extra.mode,
      nb: extra.nb === undefined ? baseline : extra.nb,
      ...(extra.sel !== undefined ? { sel: extra.sel } : {}),
    }),
    [baseline, clientMode, metricId]
  );

  const model = useMemo(
    () =>
      customOverlay
        ? buildCustomModel(customOverlay, viewState)
        : geoSummary
          ? buildGeoModel(geoSummary, viewState)
          : buildPolicyModel(summaries, viewState),
    [customOverlay, geoSummary, summaries, viewState]
  );
  const withoutLayer = useMemo<ViewState | undefined>(
    () => (viewState?.l ? { ...viewState, l: undefined } : viewState),
    [viewState]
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
      window.history.replaceState(null, "", heatmapHref(viewState, hrefExtra({ sel: shape.code })));
      const row = model.rows.find((r) => r.code === shape.code);
      announce(`Selected ${shape.name}${row ? `: ${row.valueText}` : ""}. Details panel open.`);
    },
    [announce, hrefExtra, model.rows, viewState]
  );

  const clearSelection = useCallback(() => {
    const code = selectedCode;
    setSelectedCode(null);
    window.history.replaceState(null, "", heatmapHref(viewState, hrefExtra()));
    announce("Details closed.");
    // Return focus to the shape that opened the panel.
    if (code) {
      requestAnimationFrame(() => {
        document.querySelector<SVGGElement>(`.geo-shape-g[data-code="${code}"]`)?.focus();
      });
    }
  }, [announce, hrefExtra, selectedCode, viewState]);

  const switchMode = useCallback(
    (next: HeatmapMode) => {
      if (next === "bivariate" || next === "drilldown") {
        setClientMode(next);
        window.history.replaceState(null, "", heatmapHref(viewState, hrefExtra({ sel: selectedCode, mode: next })));
        announce(`${HEATMAP_MODE_LABELS[next]} mode.`);
        return;
      }
      setClientMode(null);
      if (next === "overlay" && !overlayActive && metricOptions.length > 0) {
        const def = metricOptions.find((o) => o.isDefault) ?? metricOptions[0];
        router.push(heatmapHref(viewState, { m: def.metricId, sel: selectedCode, nb: baseline }), { scroll: false });
      } else if (next === "overlay" && !overlayActive && customOptions.length > 0) {
        const first = customOptions[0];
        router.push(heatmapHref(viewState && { ...viewState, l: first.layer }, { sel: selectedCode, nb: baseline }), {
          scroll: false,
        });
      } else if (next === "policy" && overlayActive) {
        router.push(heatmapHref(withoutLayer, { sel: selectedCode, nb: baseline }), { scroll: false });
      } else {
        window.history.replaceState(null, "", heatmapHref(viewState, hrefExtra({ sel: selectedCode, mode: null })));
      }
      announce(`${HEATMAP_MODE_LABELS[next]} mode.`);
    },
    [announce, baseline, customOptions, hrefExtra, metricOptions, overlayActive, router, selectedCode, viewState, withoutLayer]
  );

  const changeLayer = useCallback(
    (value: string) => {
      const href = value.startsWith(CUSTOM_LAYER_PREFIX)
        ? heatmapHref(viewState ? { ...viewState, l: value } : undefined, { sel: selectedCode, nb: baseline })
        : heatmapHref(withoutLayer, { m: value, sel: selectedCode, nb: baseline });
      router.push(href, { scroll: false });
    },
    [baseline, router, selectedCode, viewState, withoutLayer]
  );

  const changeBaseline = useCallback(
    (nb: Baseline) => {
      setBaseline(nb);
      window.history.replaceState(null, "", heatmapHref(viewState, hrefExtra({ sel: selectedCode, nb })));
    },
    [hrefExtra, selectedCode, viewState]
  );

  const selectedShape = selectedCode ? shapeByCode(selectedCode) : undefined;
  const selectedPolicy = selectedShape ? policyByCode.get(selectedShape.code) : undefined;
  const selectedGeoRow = selectedShape && geoSummary && !customOverlay
    ? geoSummary.rows.find((r) => r.code === selectedShape.code)
    : undefined;
  const selectedCustomRow = selectedShape && customOverlay
    ? customOverlay.rows.find((r) => r.code === selectedShape.code)
    : undefined;

  const pillars = pillarPhrase(viewState?.p);
  const mapTitle = customOverlay
    ? `${customOverlay.field.label} (${customOverlay.dataset.name}) by state and territory`
    : geoSummary
      ? `${geoSummary.metric.label} by state and territory`
      : `${pillars} legislative activity by state and territory`;
  const mapDescription = customOverlay
    ? customOverlay.valueKind === "categorical"
      ? `Hexagon map, one equal-size tile per state. Each tile shows the letter code of its category from the legend. Hatched tiles have no data. The table below lists every value.`
      : `Hexagon map, one equal-size tile per state. Values are grouped into ${model.legend.length} legend classes. Hatched tiles have no data; cross-hatched tiles are suppressed. The table below lists every value.`
    : geoSummary
      ? `Hexagon map, one equal-size tile per state. Values are grouped into ${model.legend.length} legend classes. Hatched tiles have no data; cross-hatched tiles are suppressed by the source. The table below lists every value.`
      : "Hexagon map, one equal-size tile per state plus a federal tile. Darker tiles have more relevant instruments. Cross-hatched tiles have instruments hidden by the current filters. The table below lists every count.";
  const layerValue = customOverlay?.layer ?? metricId ?? POLICY_MODE;
  const listedCustom =
    customOverlay && !customOptions.some((o) => o.layer === customOverlay.layer)
      ? [
          ...customOptions,
          {
            layer: customOverlay.layer,
            datasetId: customOverlay.dataset.id,
            name: customOverlay.dataset.name,
            visibility: customOverlay.dataset.visibility,
          },
        ]
      : customOptions;

  return (
    <main id="main-content" tabIndex={-1} className="container mx-auto py-8 px-4 pb-20">
      <h1 className="text-3xl font-bold mb-2">National Heatmap</h1>
      <p className="text-muted-foreground mb-6">
        {pillars} legislative activity across the states, territories and the federal government. Select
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
              {geoAvailable && (
                <ModeSwitcher
                  mode={mode}
                  onChange={switchMode}
                  overlayAvailable={metricOptions.length > 0 || geoSummary !== null || customAvailable}
                />
              )}
              {(mode === "bivariate" || mode === "drilldown") && <BaselineToggle baseline={baseline} onChange={changeBaseline} />}

              {mode === "bivariate" && (
                <BivariateExplorer baseline={baseline} selectedCode={selectedCode} onSelect={(code) => select(code, "map")} />
              )}
              {mode === "drilldown" && (
                <DrilldownPanel
                  stateCode={selectedShape && selectedShape.kind !== "federal" ? selectedShape.code : null}
                  onStateChange={(code) => select(code, "table")}
                  metricId={metricId}
                  metricOptions={metricOptions}
                  baseline={baseline}
                />
              )}

              {(mode === "policy" || mode === "overlay") && (<>
              {(metricOptions.length > 0 || listedCustom.length > 0) && (
                <div className="flex flex-col gap-1">
                  <label htmlFor={modeSelectId} className="text-sm font-medium">
                    Map layer
                  </label>
                  <select
                    id={modeSelectId}
                    value={layerValue}
                    onChange={(e) => changeLayer(e.target.value)}
                    className="h-9 max-w-md rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <option value={POLICY_MODE}>Legislative policy count</option>
                    {metricOptions.length > 0 && listedCustom.length > 0 ? (
                      <optgroup label="Published spatial metrics">
                        {metricOptions.map((o) => (
                          <option key={o.metricId} value={o.metricId}>
                            {o.metricLabel} — {o.datasetName}
                          </option>
                        ))}
                      </optgroup>
                    ) : (
                      metricOptions.map((o) => (
                        <option key={o.metricId} value={o.metricId}>
                          {o.metricLabel} — {o.datasetName}
                        </option>
                      ))
                    )}
                    {listedCustom.length > 0 && (
                      <optgroup label="Custom datasets">
                        {listedCustom.map((o) => (
                          <option key={o.layer} value={o.layer} data-layer={o.layer}>
                            {o.name} ({o.visibility.toLowerCase()})
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                </div>
              )}

              {customOverlay && (
                <div className="space-y-2" data-testid="custom-overlay-info">
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="font-medium">{customOverlay.field.label}</span>
                    <span className="text-muted-foreground">{customOverlay.dataset.name}</span>
                    <Badge variant="outline">Custom dataset · {customOverlay.dataset.visibility.toLowerCase()}</Badge>
                  </div>
                  <p role="note" className="rounded-md border border-border bg-muted p-3 text-sm text-foreground">
                    <strong className="font-semibold">About custom data: </strong>
                    This layer comes from an imported dataset, not from the tracker&apos;s reviewed sources. Check
                    its provenance before drawing conclusions.
                  </p>
                  {customOverlay.dataset.description && (
                    <p className="text-xs text-muted-foreground">{customOverlay.dataset.description}</p>
                  )}
                  {customOverlay.duplicateKeys > 0 && (
                    <p className="text-xs text-muted-foreground">
                      {customOverlay.duplicateKeys} duplicate state row
                      {customOverlay.duplicateKeys === 1 ? " was" : "s were"} ignored; the first row for each state is
                      shown.
                    </p>
                  )}
                  {customOverlay.truncated && (
                    <p className="text-xs text-muted-foreground">
                      This dataset is larger than the map reads; some rows were not loaded.
                    </p>
                  )}
                </div>
              )}

              {geoSummary && !customOverlay && (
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
                  <ExportLinks view="summary" params={{ metric: geoSummary.metric.id, release: geoSummary.release.id }} />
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
                showFederal={!overlayActive}
              />

              <Legend items={model.legend} title={model.valueLabel} />
              </>)}
            </CardContent>
          </Card>

          <div className="lg:sticky lg:top-20 h-fit">
            {selectedShape ? (
              <GeoDetailDrawer
                shape={selectedShape}
                policy={selectedPolicy}
                geoRow={selectedGeoRow}
                geoSummary={customOverlay ? null : geoSummary}
                customRow={selectedCustomRow}
                customOverlay={customOverlay}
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
