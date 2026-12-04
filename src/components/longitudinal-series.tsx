"use client";

import { useEffect, useId, useRef, useState } from "react";
import { formatCi, formatGeoValue } from "@/lib/geo/format";
import type { LongitudinalPoint, LongitudinalSeries as Series } from "@/lib/geo/longitudinal";

// ── Pure geometry (SSR-safe, deterministic) ─────────────────────────────

export const SPARK_WIDTH = 240;
export const SPARK_HEIGHT = 56;
const PAD = 6;

export interface SparkGeometry {
  /** One polyline `points` string per contiguous OK run with ≥ 2 points. */
  lines: string[];
  /** Isolated OK points (runs of length 1) drawn as dots. */
  dots: Array<{ x: number; y: number; index: number }>;
  /** Every OK point, for hover titles. */
  markers: Array<{ x: number; y: number; index: number }>;
  /** Suppressed / missing points drawn as explicit gap markers. */
  gaps: Array<{ x: number; index: number }>;
}

function fmt(n: number): string {
  return (Math.round(n * 100) / 100).toString();
}

/**
 * Lines are built strictly from `series.segments`, so a suppressed or missing
 * release always breaks the line: no polyline ever spans a gap.
 */
export function sparkGeometry(series: Pick<Series, "points" | "segments" | "gapIndices">): SparkGeometry {
  const n = series.points.length;
  const innerW = SPARK_WIDTH - PAD * 2;
  const innerH = SPARK_HEIGHT - PAD * 2;
  const xAt = (i: number) => PAD + (n <= 1 ? innerW / 2 : (innerW * i) / (n - 1));

  const values = series.points.flatMap((p) => (p.status === "OK" && p.value !== null ? [p.value] : []));
  const min = values.length ? Math.min(...values) : 0;
  const max = values.length ? Math.max(...values) : 0;
  const yAt = (v: number) => {
    if (max === min) return PAD + innerH / 2;
    const span = max - min;
    // Scaling first avoids overflow when finite values span both signs near
    // Number.MAX_VALUE (where `max - min` is Infinity).
    const scale = Math.max(Math.abs(min), Math.abs(max));
    const ratio = Number.isFinite(span)
      ? (v - min) / span
      : (v / scale - min / scale) / (max / scale - min / scale);
    return PAD + innerH - ratio * innerH;
  };

  const lines: string[] = [];
  const dots: SparkGeometry["dots"] = [];
  for (const seg of series.segments) {
    const pts = seg.indices.map((i) => ({ x: xAt(i), y: yAt(series.points[i].value as number), index: i }));
    if (pts.length === 1) dots.push(pts[0]);
    else lines.push(pts.map((p) => `${fmt(p.x)},${fmt(p.y)}`).join(" "));
  }
  const markers = series.segments.flatMap((seg) =>
    seg.indices.map((i) => ({ x: xAt(i), y: yAt(series.points[i].value as number), index: i }))
  );
  const gaps = series.gapIndices.map((i) => ({ x: xAt(i), index: i }));
  return { lines, dots, markers, gaps };
}

function valueText(p: LongitudinalPoint, unit: string | null): string {
  if (p.status === "OK" && p.value !== null) return formatGeoValue(p.value, unit);
  return p.statusLabel ?? "No data";
}

// ── Presentational component ────────────────────────────────────────────

export function LongitudinalSeriesView({ series }: { series: Series }) {
  const captionId = useId();
  const unit = series.metric.unit;
  const geom = sparkGeometry(series);
  const okCount = series.points.length - series.gapIndices.length;
  const summary =
    `${series.metric.label} for ${series.geo.name} across ${series.points.length} releases` +
    (series.gapIndices.length > 0
      ? `; ${series.gapIndices.length} suppressed or missing, shown as gaps (not connected).`
      : ".");

  return (
    <div className="space-y-2" data-testid="longitudinal-series">
      {series.reportedIncidentNotice && (
        <p role="note" className="rounded-md border px-2 py-1 text-xs text-muted-foreground">
          {series.reportedIncidentNotice}
        </p>
      )}
      {series.directionCaution && !series.reportedIncidentNotice && (
        <p role="note" className="text-xs text-muted-foreground">
          {series.directionCaution}
        </p>
      )}

      {okCount > 0 && (
        <svg
          role="img"
          aria-label={summary}
          viewBox={`0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}`}
          width="100%"
          height={SPARK_HEIGHT}
          preserveAspectRatio="none"
          className="block text-foreground"
          data-testid="longitudinal-sparkline"
        >
          {geom.gaps.map((g) => (
            <g key={`gap-${g.index}`} data-gap-index={g.index} className="text-muted-foreground">
              <title>
                {series.points[g.index].releaseLabel}: {series.points[g.index].statusLabel ?? "No data"}
              </title>
              <line
                x1={fmt(g.x)}
                x2={fmt(g.x)}
                y1={PAD}
                y2={SPARK_HEIGHT - PAD}
                stroke="currentColor"
                strokeWidth={1}
                strokeDasharray="2 3"
              />
              <path
                d={`M${fmt(g.x - 3)},${fmt(SPARK_HEIGHT / 2 - 3)} l6,6 m0,-6 l-6,6`}
                stroke="currentColor"
                strokeWidth={1.5}
                fill="none"
              />
            </g>
          ))}
          {geom.lines.map((pts, i) => (
            <polyline
              key={`seg-${i}`}
              data-segment={i}
              points={pts}
              fill="none"
              stroke="currentColor"
              strokeWidth={1.75}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ))}
          {geom.markers.map((m) => (
            <circle
              key={`pt-${m.index}`}
              cx={fmt(m.x)}
              cy={fmt(m.y)}
              r={geom.dots.some((d) => d.index === m.index) ? 3 : 2}
              fill="currentColor"
            >
              <title>
                {series.points[m.index].releaseLabel}: {valueText(series.points[m.index], unit)}
              </title>
            </circle>
          ))}
        </svg>
      )}

      <div className="overflow-x-auto">
        <table className="w-full text-xs" aria-describedby={captionId}>
          <caption id={captionId} className="sr-only">
            {summary}
          </caption>
          <thead>
            <tr className="text-left text-muted-foreground">
              <th scope="col" className="py-0.5 pr-2 font-medium">Release</th>
              <th scope="col" className="py-0.5 pr-2 font-medium">Vintage</th>
              <th scope="col" className="py-0.5 pr-2 font-medium">Value</th>
              <th scope="col" className="py-0.5 pr-2 font-medium">95% CI</th>
              <th scope="col" className="py-0.5 font-medium">Status</th>
            </tr>
          </thead>
          <tbody>
            {series.points.map((p) => {
              const ci = p.status === "OK" ? formatCi(p.ciLow, p.ciHigh, unit) : null;
              return (
                <tr key={p.releaseId} className="border-t" data-status={p.status}>
                  <th scope="row" className="py-0.5 pr-2 text-left font-normal">{p.releaseLabel}</th>
                  <td className="py-0.5 pr-2">{p.vintage}</td>
                  <td className={p.status === "OK" ? "py-0.5 pr-2 font-medium" : "py-0.5 pr-2 italic text-muted-foreground"}>
                    {valueText(p, unit)}
                  </td>
                  <td className="py-0.5 pr-2">{ci ? ci.replace(/^95% CI /, "") : "—"}</td>
                  <td className="py-0.5">
                    <span>{p.isCurrent ? "Current" : "Historical"}</span>
                    {p.frozenBadge && (
                      <span
                        className="ml-1 inline-block rounded border px-1 text-[10px] text-muted-foreground"
                        data-testid="frozen-badge"
                      >
                        {p.frozenBadge}
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-muted-foreground">
        Source: {series.dataset.sourceAgency} — {series.dataset.name}. Suppressed or missing releases are shown as
        breaks; the line is never drawn across them.
        {series.dataset.isCommunityMirror ? " Community mirror of the original source." : ""}
      </p>
    </div>
  );
}

// ── On-demand loader for the detail drawer ──────────────────────────────

type LoadState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; series: Series };

export function longitudinalHref(datasetKey: string, metricCode: string, geoid: string): string {
  const q = new URLSearchParams({ dataset: datasetKey, metric: metricCode, geoid });
  return `/api/geo/longitudinal?${q.toString()}`;
}

export type LongitudinalFetchResult =
  | { kind: "ready"; series: Series }
  | { kind: "error"; message: string }
  | { kind: "aborted" };

/**
 * Same-origin GET that never reports a result after `signal` is aborted, so a
 * slower response cannot overwrite a newer `(dataset, metric, geoid)` load.
 */
export async function fetchLongitudinalSeries(
  datasetKey: string,
  metricCode: string,
  geoid: string,
  signal: AbortSignal
): Promise<LongitudinalFetchResult> {
  try {
    const res = await fetch(longitudinalHref(datasetKey, metricCode, geoid), {
      credentials: "same-origin",
      signal,
    });
    if (signal.aborted) return { kind: "aborted" };
    if (!res.ok) {
      return {
        kind: "error",
        message: res.status === 404 ? "No release history for this selection." : "Release history is unavailable.",
      };
    }
    const series = (await res.json()) as Series;
    if (signal.aborted) return { kind: "aborted" };
    return { kind: "ready", series };
  } catch (error: unknown) {
    if (signal.aborted || (error as { name?: string } | null)?.name === "AbortError") {
      return { kind: "aborted" };
    }
    return { kind: "error", message: "Release history is unavailable." };
  }
}

/**
 * Collapsed by default; fetches the series the first time it is opened, so
 * the drawer does not issue a request per selection. Shows the chart only
 * when the dataset has more than one release.
 */
export function LongitudinalTrendToggle({
  datasetKey,
  metricCode,
  geoid,
  initialState,
}: {
  datasetKey: string;
  metricCode: string;
  geoid: string;
  /** Test / SSR hook: render a pre-resolved state. */
  initialState?: LoadState & { open?: boolean };
}) {
  const panelId = useId();
  const [open, setOpen] = useState(initialState?.open ?? false);
  const [state, setState] = useState<LoadState>(initialState ?? { kind: "idle" });
  const requestKey = `${datasetKey}|${metricCode}|${geoid}`;
  const cached = useRef<{ key: string; series: Series } | null>(
    initialState?.kind === "ready" ? { key: `${datasetKey}|${metricCode}|${geoid}`, series: initialState.series } : null
  );

  useEffect(() => {
    if (!open) return;
    if (cached.current?.key === requestKey) {
      setState({ kind: "ready", series: cached.current.series });
      return;
    }
    const ctrl = new AbortController();
    let active = true;
    setState({ kind: "loading" });
    void fetchLongitudinalSeries(datasetKey, metricCode, geoid, ctrl.signal).then((result) => {
      if (!active || result.kind === "aborted") return;
      if (result.kind === "ready") cached.current = { key: requestKey, series: result.series };
      setState(result);
    });
    return () => {
      active = false;
      ctrl.abort();
    };
  }, [open, datasetKey, metricCode, geoid, requestKey]);

  function toggle() {
    setOpen((next) => !next);
  }

  return (
    <div className="mt-2">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={toggle}
        className="text-xs font-medium underline underline-offset-2 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {open ? "Hide" : "Show"} trend across releases
      </button>
      <div id={panelId} hidden={!open} className="mt-2">
        {open && state.kind === "loading" && <p className="text-xs text-muted-foreground">Loading release history…</p>}
        {open && state.kind === "error" && <p className="text-xs text-muted-foreground">{state.message}</p>}
        {open && state.kind === "ready" &&
          (state.series.points.length > 1 ? (
            <LongitudinalSeriesView series={state.series} />
          ) : (
            <p className="text-xs text-muted-foreground">Only one release is available, so there is no trend to show.</p>
          ))}
      </div>
    </div>
  );
}
