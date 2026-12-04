"use client";

/**
 * Bivariate policy-vs.-inequity explorer (blueprint Track 2.3).
 *
 * X = coded legal protection class (`A`/`B`/`C`, from `PolicyCoding`), Y =
 * metric tertile (`1`/`2`/`3`). Every colour ships with its text code, the
 * 3×3 legend is a keyboard-operable `role="grid"`, a linked SVG scatterplot
 * shows the same units, and a "Side by side" toggle replaces the blended map
 * with two single-variable maps for colour-vision accessibility.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { UsSvgMap, type MapDatum } from "@/components/us-svg-map";
import { useLiveMapPalette } from "@/components/maplibre-drilldown";
import type { MapPalette } from "@/lib/appearance/map-palettes";
import {
  BIVARIATE_REPORTED_INCIDENT_REFUSAL,
  POLICY_CLASSES,
  POLICY_CLASS_LABELS,
  TERTILES,
  TERTILE_LABELS,
  bivariateIndex,
  type Baseline,
  type BivariateCode,
} from "@/lib/geo/bivariate-types";
import type {
  BivariateCell,
  BivariateGridCell,
  BivariateOptions,
  BivariateResponse,
  BivariateScatterPoint,
} from "@/lib/geo/bivariate";
import { formatGeoValue } from "@/lib/geo/format";
import { shapeByCode } from "@/lib/geo/us-states-svg";

// ── Pure helpers (exported for tests) ───────────────────────────────────

export type BivariateMapMode = "bivariate" | "policy" | "metric";

export function swatchFor(palette: MapPalette, code: BivariateCode) {
  const [x, y] = bivariateIndex(code);
  return palette.bivariate[x][y];
}

/** Map data for the blended map or one of the two side-by-side maps. */
export function buildBivariateMapData(
  cells: readonly BivariateCell[],
  palette: MapPalette,
  mode: BivariateMapMode
): Map<string, MapDatum> {
  const out = new Map<string, MapDatum>();
  for (const c of cells) {
    const shape = shapeByCode(c.code);
    if (!shape) continue;
    const name = `${c.name} (${c.code})`;
    const missing = (label: string, pattern: "diagonal" | "cross"): MapDatum => ({
      code: shape.code,
      fill: pattern === "cross" ? "var(--map-supp-fill)" : "var(--map-nodata-fill)",
      labelColor: pattern === "cross" ? "var(--map-supp-label)" : "var(--map-nodata-label)",
      pattern,
      shortLabel: pattern === "cross" ? "S" : "—",
      ariaLabel: `${name}: ${label}.`,
      tooltip: [label, ...(c.footnote ? [c.footnote] : [])],
    });

    if (mode === "policy") {
      if (!c.policyClass) {
        out.set(shape.code, missing("Not coded", "diagonal"));
        continue;
      }
      const s = palette.bivariate[POLICY_CLASSES.indexOf(c.policyClass)][0];
      out.set(shape.code, {
        code: shape.code,
        fill: s.fill,
        labelColor: s.label,
        pattern: "none",
        shortLabel: c.policyClass,
        ariaLabel: `${name}: policy class ${c.policyClass}, ${c.policyLabel}.`,
        tooltip: [`Policy ${c.policyClass}: ${c.policyLabel}`],
      });
      continue;
    }

    if (c.status === "SUPPRESSED") {
      out.set(shape.code, missing(c.suppressionLabel ?? "Suppressed", "cross"));
      continue;
    }
    if (c.tertile === null) {
      out.set(shape.code, missing(c.suppressionLabel ?? "No data", "diagonal"));
      continue;
    }
    if (mode === "metric") {
      const s = palette.bivariate[0][c.tertile - 1];
      out.set(shape.code, {
        code: shape.code,
        fill: s.fill,
        labelColor: s.label,
        pattern: "none",
        shortLabel: String(c.tertile),
        ariaLabel: `${name}: metric tertile ${c.tertile}, ${TERTILE_LABELS[c.tertile].toLowerCase()}.`,
        tooltip: [`Tertile ${c.tertile}: ${TERTILE_LABELS[c.tertile]}`, ...(c.value !== null ? [formatGeoValue(c.value)] : [])],
      });
      continue;
    }
    if (!c.bivariateCode) {
      out.set(shape.code, missing("Not coded", "diagonal"));
      continue;
    }
    const s = swatchFor(palette, c.bivariateCode);
    out.set(shape.code, {
      code: shape.code,
      fill: s.fill,
      labelColor: s.label,
      pattern: "none",
      shortLabel: c.bivariateCode,
      ariaLabel: `${name}: ${c.bivariateCode}, policy ${c.policyLabel}, metric ${TERTILE_LABELS[c.tertile].toLowerCase()}.`,
      tooltip: [c.bivariateCode, `Policy: ${c.policyLabel}`, `Metric: ${TERTILE_LABELS[c.tertile]}`],
    });
  }
  return out;
}

/** Legend rows top → bottom: tertile 3 first (high values at the top). */
export function legendRows(grid: readonly BivariateGridCell[]): BivariateGridCell[][] {
  return [...TERTILES].reverse().map((t) =>
    POLICY_CLASSES.map((x) => grid.find((g) => g.policyClass === x && g.tertile === t)!)
  );
}

/** Roving-focus move inside the 3×3 grid (WAI-ARIA grid pattern). */
export function moveGridFocus(row: number, col: number, key: string, size = 3): [number, number] {
  switch (key) {
    case "ArrowUp":
      return [Math.max(0, row - 1), col];
    case "ArrowDown":
      return [Math.min(size - 1, row + 1), col];
    case "ArrowLeft":
      return [row, Math.max(0, col - 1)];
    case "ArrowRight":
      return [row, Math.min(size - 1, col + 1)];
    case "Home":
      return [row, 0];
    case "End":
      return [row, size - 1];
    default:
      return [row, col];
  }
}

export interface ScatterLayout {
  width: number;
  height: number;
  pad: number;
  points: Array<BivariateScatterPoint & { cx: number; cy: number }>;
}

/** X = policy class band (deterministic jitter by order), Y = percentile. */
export function scatterLayout(points: readonly BivariateScatterPoint[], width = 360, height = 260, pad = 36): ScatterLayout {
  const band = (width - 2 * pad) / 3;
  const perClass = new Map<string, number>();
  const placed = [...points]
    .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
    .map((p) => {
      const k = perClass.get(p.policyClass) ?? 0;
      perClass.set(p.policyClass, k + 1);
      const xi = POLICY_CLASSES.indexOf(p.policyClass);
      const jitter = (((k * 37) % 11) / 10 - 0.5) * band * 0.6;
      return {
        ...p,
        cx: Math.round((pad + band * (xi + 0.5) + jitter) * 10) / 10,
        cy: Math.round((height - pad - p.percentRank * (height - 2 * pad)) * 10) / 10,
      };
    });
  return { width, height, pad, points: placed };
}

export function bivariateQuery(p: {
  pillar: string;
  domain?: string | null;
  metric?: string | null;
  baseline: Baseline;
  scale?: string | null;
  state?: string | null;
}): string {
  const q = new URLSearchParams();
  q.set("pillar", p.pillar);
  if (p.metric) q.set("metric", p.metric);
  if (p.domain) q.set("domain", p.domain);
  if (p.metric) q.set("baseline", p.baseline);
  if (p.scale && p.scale !== "STATE") q.set("scale", p.scale);
  if (p.state) q.set("state", p.state);
  return q.toString();
}

export function exportHref(
  format: "geojson" | "csv",
  view: "summary" | "drilldown" | "bivariate",
  params: Record<string, string | null | undefined>
): string {
  const q = new URLSearchParams({ format, view });
  for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
  return `/api/geo/export?${q.toString()}`;
}

// ── Fetch hook ──────────────────────────────────────────────────────────

export type FetchState<T> =
  | { status: "idle" | "loading" }
  | { status: "ok"; data: T }
  | { status: "unauthorized" | "error"; message: string };

/** Same-origin JSON GET with abort-on-change; never throws into render. */
export function useGeoJson<T>(url: string | null): FetchState<T> {
  const [state, setState] = useState<FetchState<T>>({ status: "idle" });
  useEffect(() => {
    if (!url) {
      setState({ status: "idle" });
      return;
    }
    const ctrl = new AbortController();
    // Guards every setState below: a response that already left the network
    // before the url changed (or the component unmounted) must not overwrite
    // the newer request's state.
    let active = true;
    setState({ status: "loading" });
    fetch(url, { signal: ctrl.signal, credentials: "same-origin" })
      .then(async (res) => {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        if (!active) return;
        if (res.status === 401) {
          setState({ status: "unauthorized", message: "Sign in to use this view." });
        } else if (!res.ok) {
          setState({ status: "error", message: body.error ?? "Unable to load data." });
        } else {
          setState({ status: "ok", data: body as T });
        }
      })
      .catch((e: unknown) => {
        if (active && (e as { name?: string })?.name !== "AbortError") {
          setState({ status: "error", message: "Unable to load data." });
        }
      });
    return () => {
      active = false;
      ctrl.abort();
    };
  }, [url]);
  return state;
}

// ── Presentational pieces ───────────────────────────────────────────────

export function BivariateLegendGrid({
  grid,
  palette,
  activeCode,
  onActivate,
}: {
  grid: readonly BivariateGridCell[];
  palette: MapPalette;
  activeCode: BivariateCode | null;
  onActivate: (code: BivariateCode | null) => void;
}) {
  const rows = legendRows(grid);
  const [focus, setFocus] = useState<[number, number]>([2, 0]);
  const cellRefs = useRef<Array<HTMLDivElement | null>>([]);
  const labelId = useId();

  const onKeyDown = (e: KeyboardEvent, r: number, c: number) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      const code = rows[r][c].code;
      onActivate(activeCode === code ? null : code);
      return;
    }
    if (e.key === "Escape") {
      onActivate(null);
      return;
    }
    const next = moveGridFocus(r, c, e.key);
    if (next[0] !== r || next[1] !== c) {
      e.preventDefault();
      setFocus(next);
      cellRefs.current[next[0] * 3 + next[1]]?.focus();
    }
  };

  return (
    <div>
      <p id={labelId} className="mb-1 text-xs font-medium text-muted-foreground">
        Bivariate legend: columns A–C = coded protection (low → strong), rows 1–3 = metric tertile (low → high). Press
        Enter on a cell to highlight its units.
      </p>
      <div className="flex items-stretch gap-2">
        <span className="flex items-center text-xs text-muted-foreground [writing-mode:vertical-rl] rotate-180" aria-hidden="true">
          Metric ↑
        </span>
        <div role="grid" aria-labelledby={labelId} className="inline-grid gap-1">
          {rows.map((row, r) => (
            <div role="row" key={r} className="flex gap-1">
              {row.map((cell, c) => {
                const s = swatchFor(palette, cell.code);
                const isFocus = focus[0] === r && focus[1] === c;
                const selected = activeCode === cell.code;
                return (
                  <div
                    key={cell.code}
                    role="gridcell"
                    ref={(el) => {
                      cellRefs.current[r * 3 + c] = el;
                    }}
                    tabIndex={isFocus ? 0 : -1}
                    aria-selected={selected}
                    aria-label={`${cell.label}. ${cell.count} unit${cell.count === 1 ? "" : "s"}.`}
                    data-code={cell.code}
                    onKeyDown={(e) => onKeyDown(e, r, c)}
                    onFocus={() => setFocus([r, c])}
                    onClick={() => onActivate(selected ? null : cell.code)}
                    className="flex h-14 w-14 cursor-pointer flex-col items-center justify-center rounded-sm text-xs font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
                    style={{
                      background: s.fill,
                      color: s.label,
                      outline: selected ? `3px solid ${palette.focusRing}` : undefined,
                      boxShadow: selected ? `0 0 0 5px ${palette.focusHalo}` : undefined,
                    }}
                  >
                    <span>{cell.code}</span>
                    <span className="font-normal">{cell.count}</span>
                  </div>
                );
              })}
            </div>
          ))}
          <div className="text-center text-xs text-muted-foreground" aria-hidden="true">
            Protection →
          </div>
        </div>
      </div>
    </div>
  );
}

export function BivariateScatter({
  points,
  palette,
  selectedCode,
  activeCode,
  onSelect,
  metricLabel,
}: {
  points: readonly BivariateScatterPoint[];
  palette: MapPalette;
  selectedCode: string | null;
  activeCode: BivariateCode | null;
  onSelect: (code: string) => void;
  metricLabel: string;
}) {
  const layout = scatterLayout(points);
  const titleId = useId();
  const { width, height, pad } = layout;
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      role="group"
      aria-labelledby={titleId}
      className="h-auto w-full max-w-md"
    >
      <title id={titleId}>
        {`Scatterplot: coded protection class (x) against ${metricLabel} percentile (y), ${points.length} units.`}
      </title>
      <line x1={pad} y1={height - pad} x2={width - pad} y2={height - pad} stroke={palette.stroke} />
      <line x1={pad} y1={pad} x2={pad} y2={height - pad} stroke={palette.stroke} />
      {[1 / 3, 2 / 3].map((t) => (
        <line
          key={t}
          x1={pad}
          x2={width - pad}
          y1={height - pad - t * (height - 2 * pad)}
          y2={height - pad - t * (height - 2 * pad)}
          stroke={palette.stroke}
          strokeDasharray="3 3"
          aria-hidden="true"
        />
      ))}
      {POLICY_CLASSES.map((x, i) => (
        <text
          key={x}
          x={pad + ((width - 2 * pad) / 3) * (i + 0.5)}
          y={height - pad + 16}
          textAnchor="middle"
          fontSize={11}
          style={{ fill: "currentColor" }}
        >
          {x}
        </text>
      ))}
      {TERTILES.map((t) => (
        <text
          key={t}
          x={pad - 8}
          y={height - pad - ((t - 0.5) / 3) * (height - 2 * pad)}
          textAnchor="end"
          dominantBaseline="middle"
          fontSize={11}
          style={{ fill: "currentColor" }}
        >
          {t}
        </text>
      ))}
      {layout.points.map((p) => {
        const s = swatchFor(palette, p.bivariateCode);
        const selected = p.code === selectedCode;
        const dim = activeCode !== null && activeCode !== p.bivariateCode;
        return (
          <circle
            key={p.geoId}
            cx={p.cx}
            cy={p.cy}
            r={selected ? 7 : 5}
            role="button"
            tabIndex={0}
            aria-pressed={selected}
            aria-label={`${p.name}: ${p.bivariateCode}, ${Math.round(p.percentRank * 100)}th percentile.`}
            data-code={p.code}
            style={{
              fill: s.fill,
              stroke: selected ? palette.focusRing : palette.stroke,
              strokeWidth: selected ? 3 : 1,
              opacity: dim ? 0.25 : 1,
            }}
            onClick={() => onSelect(p.code)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onSelect(p.code);
              }
            }}
          />
        );
      })}
    </svg>
  );
}

/** Pure view over a loaded result (SSR-testable). */
export function BivariateExplorerView({
  result,
  palette,
  sideBySide,
  onToggleSideBySide,
  activeCode,
  onActivate,
  selectedCode,
  onSelect,
  exportParams,
}: {
  result: BivariateResponse;
  palette: MapPalette;
  sideBySide: boolean;
  onToggleSideBySide: () => void;
  activeCode: BivariateCode | null;
  onActivate: (code: BivariateCode | null) => void;
  selectedCode: string | null;
  onSelect: (code: string) => void;
  exportParams: Record<string, string | null | undefined>;
}) {
  const highlighted = useMemo(
    () => (activeCode ? new Set(result.grid.find((g) => g.code === activeCode)?.geoIds ?? []) : null),
    [activeCode, result.grid]
  );
  const dimmed = useCallback(
    (data: Map<string, MapDatum>) => {
      if (!highlighted) return data;
      const out = new Map<string, MapDatum>();
      for (const c of result.cells) {
        const d = data.get(c.code);
        if (!d) continue;
        out.set(c.code, highlighted.has(c.geoId) ? d : { ...d, fill: "var(--map-nodata-fill)", labelColor: "var(--map-nodata-label)", pattern: "none" });
      }
      return out;
    },
    [highlighted, result.cells]
  );
  const metricLabel = result.provenance.metric.label;
  const stateScale = result.scale === "STATE";

  return (
    <div className="space-y-4" data-testid="bivariate-explorer">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-medium">
          {metricLabel} × {result.domain} policy coding
        </span>
        <span className="text-muted-foreground">
          {result.provenance.dataset.sourceAgency}, release {result.provenance.release.releaseLabel} ·{" "}
          {result.baselineApplied === "state" ? "within-state" : "nationwide"} percentiles
        </span>
      </div>
      {result.notes.map((n) => (
        <p key={n} role="note" className="text-xs text-muted-foreground">
          {n}
        </p>
      ))}
      <p className="text-xs text-muted-foreground">
        X is coded legal protection ({POLICY_CLASSES.map((x) => `${x} = ${POLICY_CLASS_LABELS[x].toLowerCase()}`).join("; ")}), not
        bill volume. Y is the metric tertile. This view shows association only, not cause.
      </p>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          aria-pressed={sideBySide}
          onClick={onToggleSideBySide}
          className="h-9 rounded-md border border-input bg-background px-3 text-sm font-medium hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          Side by side
        </button>
        <a className="text-sm underline" href={exportHref("geojson", "bivariate", exportParams)} download>
          Export GeoJSON
        </a>
        <a className="text-sm underline" href={exportHref("csv", "bivariate", exportParams)} download>
          Export CSV
        </a>
      </div>

      {stateScale &&
        (sideBySide ? (
          <div className="grid gap-4 md:grid-cols-2" data-testid="bivariate-side-by-side">
            <div>
              <h3 className="mb-1 text-sm font-semibold">Policy coding (A–C)</h3>
              <UsSvgMap
                data={dimmed(buildBivariateMapData(result.cells, palette, "policy"))}
                title={`Coded ${result.domain} protection by state`}
                description="Columns A to C: low or no, partial, strong coded protection. Hatched states are not coded."
                selectedCode={selectedCode}
                onSelect={onSelect}
                showFederal={false}
              />
            </div>
            <div>
              <h3 className="mb-1 text-sm font-semibold">{metricLabel} (tertiles 1–3)</h3>
              <UsSvgMap
                data={dimmed(buildBivariateMapData(result.cells, palette, "metric"))}
                title={`${metricLabel} tertile by state`}
                description="Tertiles 1 to 3: lower, middle, upper third. Hatched states have no data; cross-hatched are suppressed."
                selectedCode={selectedCode}
                onSelect={onSelect}
                showFederal={false}
              />
            </div>
          </div>
        ) : (
          <UsSvgMap
            data={dimmed(buildBivariateMapData(result.cells, palette, "bivariate"))}
            title={`${metricLabel} against coded ${result.domain} protection`}
            description="Each state shows a code A1 to C3: letter is coded protection, digit is metric tertile. Hatched states have no data or no coding; cross-hatched are suppressed."
            selectedCode={selectedCode}
            onSelect={onSelect}
            showFederal={false}
          />
        ))}

      <div className="grid gap-6 md:grid-cols-[auto_1fr]">
        <BivariateLegendGrid grid={result.grid} palette={palette} activeCode={activeCode} onActivate={onActivate} />
        <BivariateScatter
          points={result.points}
          palette={palette}
          selectedCode={selectedCode}
          activeCode={activeCode}
          onSelect={onSelect}
          metricLabel={metricLabel}
        />
      </div>

      <p className="text-xs text-muted-foreground">
        {result.counts.OK} paired · {result.counts.NOT_CODED} not coded · {result.counts.NO_DATA} no data ·{" "}
        {result.counts.SUPPRESSED} suppressed (no values shown).
      </p>
    </div>
  );
}

// ── Container ───────────────────────────────────────────────────────────

export function BivariateExplorer({
  pillar = "ix",
  baseline,
  initialMetric = null,
  initialDomain = null,
  scale = "STATE",
  state = null,
  selectedCode,
  onSelect,
}: {
  pillar?: string;
  baseline: Baseline;
  initialMetric?: string | null;
  initialDomain?: string | null;
  scale?: string;
  state?: string | null;
  selectedCode: string | null;
  onSelect: (code: string) => void;
}) {
  const palette = useLiveMapPalette();
  const metricSelectId = useId();
  const domainSelectId = useId();
  const [metric, setMetric] = useState<string | null>(initialMetric);
  const [domain, setDomain] = useState<string | null>(initialDomain);
  const [sideBySide, setSideBySide] = useState(false);
  const [activeCode, setActiveCode] = useState<BivariateCode | null>(null);

  const options = useGeoJson<BivariateOptions>(`/api/geo/bivariate?${bivariateQuery({ pillar, baseline })}`);
  const opts = options.status === "ok" ? options.data : null;

  // Default to the first eligible metric / coded domain once options load.
  useEffect(() => {
    if (!opts) return;
    setMetric((m) => (m && opts.metrics.some((o) => o.metricId === m) ? m : (opts.metrics[0]?.metricId ?? null)));
    setDomain((d) => (d && opts.domains.includes(d) ? d : (opts.domains[0] ?? null)));
  }, [opts]);

  const resultUrl =
    metric && domain ? `/api/geo/bivariate?${bivariateQuery({ pillar, domain, metric, baseline, scale, state })}` : null;
  const result = useGeoJson<BivariateResponse>(resultUrl);

  if (options.status === "unauthorized") {
    return <p className="text-sm text-muted-foreground">Sign in to use the bivariate explorer.</p>;
  }
  if (options.status === "error") {
    return <p className="text-sm text-muted-foreground">{options.message}</p>;
  }
  if (!opts) return <p className="text-sm text-muted-foreground">Loading bivariate options…</p>;
  if (opts.metrics.length === 0 || opts.domains.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        The bivariate view needs at least one survey-prevalence or composite-index metric and editor policy coding for
        this pillar. Reported-incident data cannot be used here.
      </p>
    );
  }

  const selectCls =
    "h-9 max-w-xs rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-4">
        <div className="flex flex-col gap-1">
          <label htmlFor={domainSelectId} className="text-sm font-medium">
            Policy domain (X)
          </label>
          <select id={domainSelectId} className={selectCls} value={domain ?? ""} onChange={(e) => setDomain(e.target.value)}>
            {opts.domains.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={metricSelectId} className="text-sm font-medium">
            Metric (Y)
          </label>
          <select id={metricSelectId} className={selectCls} value={metric ?? ""} onChange={(e) => setMetric(e.target.value)}>
            {opts.metrics.map((m) => (
              <option key={m.metricId} value={m.metricId}>
                {m.metricLabel} — {m.datasetName}
              </option>
            ))}
          </select>
        </div>
      </div>

      {result.status === "loading" && <p className="text-sm text-muted-foreground">Loading…</p>}
      {(result.status === "error" || result.status === "unauthorized") && (
        <p role="alert" className="rounded-md border border-border bg-muted p-3 text-sm">
          {result.message === BIVARIATE_REPORTED_INCIDENT_REFUSAL ? BIVARIATE_REPORTED_INCIDENT_REFUSAL : result.message}
        </p>
      )}
      {result.status === "ok" && (
        <BivariateExplorerView
          result={result.data}
          palette={palette}
          sideBySide={sideBySide}
          onToggleSideBySide={() => setSideBySide((v) => !v)}
          activeCode={activeCode}
          onActivate={setActiveCode}
          selectedCode={selectedCode}
          onSelect={onSelect}
          exportParams={{ metric, domain, pillar, baseline, scale: scale !== "STATE" ? scale : null, state }}
        />
      )}
    </div>
  );
}
