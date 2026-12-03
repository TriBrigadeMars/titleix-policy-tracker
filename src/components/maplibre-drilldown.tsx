"use client";

/**
 * County / local drill-down shell.
 *
 * Ships zero MapLibre JS in the initial `/heatmap` SSR payload: the WebGL map
 * (`maplibre-drilldown-client.tsx`, which imports `maplibre-gl`) is loaded via
 * `next/dynamic(..., { ssr: false })`, and only after WebGL has been detected.
 * Without WebGL (RDP, VMs, headless, GPU blocklists) or after a context loss,
 * the shell renders an accessible SVG dot plot instead — never a console
 * crash. The sortable data table below the map is always the primary
 * accessible view.
 */
import dynamic from "next/dynamic";
import { useEffect, useMemo, useState } from "react";
import { GeoDataTable, type GeoTableRow } from "@/components/geo-data-table";
import {
  defaultMapTokens,
  deriveMapPalette,
  readMapTokensFromCss,
  type MapPalette,
} from "@/lib/appearance/map-palettes";
import { formatCi, formatGeoValue } from "@/lib/geo/queries";
import type { DrilldownUnit, GeoDrilldown } from "@/lib/geo/bivariate";

// ── Pure helpers (exported for tests and the client map) ────────────────

/** True when the document can create a WebGL (1 or 2) context. Never throws. */
export function detectWebGL(doc: Pick<Document, "createElement"> | null | undefined = typeof document === "undefined" ? null : document): boolean {
  if (!doc) return false;
  try {
    if (typeof WebGLRenderingContext === "undefined") return false;
    const canvas = doc.createElement("canvas") as HTMLCanvasElement;
    const gl = canvas.getContext("webgl2") ?? canvas.getContext("webgl") ?? canvas.getContext("experimental-webgl");
    return Boolean(gl);
  } catch {
    return false;
  }
}

/**
 * Same-origin vector tile template. Built from `window.location.origin` so
 * `app://tracker` (Electron, `connect-src 'self'`) and the web build resolve
 * identically. `{z}/{x}/{y}` stay literal for MapLibre to substitute.
 */
export function buildTileUrl(origin: string, layer: string): string {
  const safeLayer = encodeURIComponent(layer.toLowerCase());
  const base = new URL(`/api/geo/tiles/${safeLayer}/`, origin).toString();
  return `${base}{z}/{x}/{y}`;
}

/** Default tile layer per drill-down scale (`/api/geo/tiles/<layer>/…`). */
export function tileLayerForScale(scale: string): string {
  return scale.toLowerCase();
}

export function prefersReducedMotion(): boolean {
  try {
    return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

export type UnitFillKind = "class" | "nodata" | "suppressed";

/** Colour + treatment for a drill-down unit, decided by its bin (never by raw value). */
export function unitFill(
  unit: Pick<DrilldownUnit, "bin">,
  palette: MapPalette,
  paletteKind: GeoDrilldown["paletteKind"]
): { kind: UnitFillKind; fill: string } {
  const ramp = paletteKind === "neutral" ? palette.neutralReported : palette.sequential;
  switch (unit.bin.kind) {
    case "NO_DATA":
      return { kind: "nodata", fill: palette.noData.fill };
    case "SUPPRESSED":
      return { kind: "suppressed", fill: palette.suppressed.fill };
    default: {
      const i = Math.min(Math.max(unit.bin.classIndex ?? 0, 0), ramp.length - 1);
      return { kind: "class", fill: ramp[i].fill };
    }
  }
}

/**
 * MapLibre `match` expression joining tile features (by `idProperty`) to unit
 * colours; units missing from the data paint as "no data".
 */
export function fillColorExpression(
  units: readonly Pick<DrilldownUnit, "code" | "bin">[],
  palette: MapPalette,
  paletteKind: GeoDrilldown["paletteKind"],
  idProperty: string
): unknown {
  const seen = new Set<string>();
  const pairs: string[] = [];
  for (const u of units) {
    if (seen.has(u.code)) continue;
    seen.add(u.code);
    pairs.push(u.code, unitFill(u, palette, paletteKind).fill);
  }
  if (pairs.length === 0) return palette.noData.fill;
  return ["match", ["to-string", ["get", idProperty]], ...pairs, palette.noData.fill];
}

/** Codes of units drawn with a hatch of `kind`. */
export function hatchCodes(
  units: readonly Pick<DrilldownUnit, "code" | "bin">[],
  kind: "nodata" | "suppressed"
): string[] {
  return units.filter((u) => (kind === "nodata" ? u.bin.kind === "NO_DATA" : u.bin.kind === "SUPPRESSED")).map((u) => u.code);
}

/** Table rows for the primary accessible view. Suppressed units show only their label. */
export function drilldownRows(d: GeoDrilldown): GeoTableRow[] {
  const unit = d.provenance?.metric.unit ?? null;
  return d.units.map((u) => {
    const exposed = u.bin.kind === "CLASS" || u.bin.kind === "ZERO";
    const valueText = exposed && u.value !== null ? formatGeoValue(u.value, unit) : u.bin.label;
    const ci = exposed ? formatCi(u.ciLow, u.ciHigh, unit) : null;
    return {
      code: u.code,
      geoId: u.geoId,
      name: u.name,
      sortValue: exposed ? u.value : null,
      valueText,
      cells: {
        pct: u.percentRank === null ? "—" : `${Math.round(u.percentRank * 100)}th`,
        ci: ci ?? "—",
        note: u.footnote ?? "",
      },
      href: `#unit-${encodeURIComponent(u.code)}`,
    };
  });
}

/** Re-derives the map palette from the live theme and follows theme changes. */
export function useLiveMapPalette(): MapPalette {
  const [palette, setPalette] = useState<MapPalette>(() => deriveMapPalette(defaultMapTokens("light")));
  useEffect(() => {
    if (typeof window === "undefined") return;
    const root = document.documentElement;
    const apply = () => {
      const styles = getComputedStyle(root);
      const tokens = readMapTokensFromCss((n) => styles.getPropertyValue(n));
      if (tokens) setPalette(deriveMapPalette(tokens));
    };
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(root, { attributes: true, attributeFilter: ["class", "style", "data-theme-id"] });
    return () => observer.disconnect();
  }, []);
  return palette;
}

// ── Fallback (no WebGL) ─────────────────────────────────────────────────

/**
 * Accessible SVG dot plot: units positioned by centroid inside the state's
 * bounding box, coloured by bin, each dot a labelled button that selects the
 * same row as the table.
 */
export function DrilldownSvgFallback({
  drilldown,
  palette,
  selectedCode,
  onSelect,
}: {
  drilldown: GeoDrilldown;
  palette: MapPalette;
  selectedCode: string | null;
  onSelect: (code: string) => void;
}) {
  const placed = drilldown.units.filter((u) => u.lat !== null && u.lon !== null);
  const W = 640;
  const H = 400;
  const pad = 16;
  const lons = placed.map((u) => u.lon!);
  const lats = placed.map((u) => u.lat!);
  const [minLon, minLat, maxLon, maxLat] = drilldown.state.bbox ?? [
    Math.min(...lons, 0),
    Math.min(...lats, 0),
    Math.max(...lons, 1),
    Math.max(...lats, 1),
  ];
  const sx = (lon: number) => pad + ((lon - minLon) / (maxLon - minLon || 1)) * (W - 2 * pad);
  const sy = (lat: number) => H - pad - ((lat - minLat) / (maxLat - minLat || 1)) * (H - 2 * pad);
  const title = `${drilldown.state.name}: ${drilldown.scale.toLowerCase()} units`;

  return (
    <div data-testid="drilldown-fallback">
      <p className="mb-2 text-sm text-muted-foreground" role="note">
        The interactive map needs WebGL, which is unavailable here (for example over remote desktop or in a virtual
        machine). Showing an accessible dot plot and the full data table instead.
      </p>
      {placed.length > 0 ? (
        <svg viewBox={`0 0 ${W} ${H}`} role="group" aria-label={title} className="h-auto w-full max-w-3xl">
          <rect width={W} height={H} fill={palette.canvas} stroke={palette.stroke} />
          {placed.map((u) => {
            const f = unitFill(u, palette, drilldown.paletteKind);
            const selected = u.code === selectedCode;
            return (
              <circle
                key={u.geoId}
                cx={sx(u.lon!)}
                cy={sy(u.lat!)}
                r={selected ? 8 : 5}
                role="button"
                tabIndex={0}
                aria-pressed={selected}
                aria-label={`${u.name}: ${u.bin.label}`}
                data-code={u.code}
                style={{ fill: f.fill, stroke: selected ? palette.focusRing : palette.stroke, strokeWidth: selected ? 3 : 1 }}
                strokeDasharray={f.kind === "class" ? undefined : "2 1"}
                onClick={() => onSelect(u.code)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelect(u.code);
                  }
                }}
              />
            );
          })}
        </svg>
      ) : (
        <p className="text-sm text-muted-foreground">No unit locations are available; use the table below.</p>
      )}
    </div>
  );
}

// ── Shell ───────────────────────────────────────────────────────────────

export interface MapLibreDrilldownClientProps {
  drilldown: GeoDrilldown;
  palette: MapPalette;
  tileUrl: string;
  sourceLayer: string;
  idProperty: string;
  selectedCode: string | null;
  onSelect: (code: string) => void;
  /** Called when WebGL fails at runtime (context loss, constructor error). */
  onFatal: () => void;
}

function MapLoading() {
  return (
    <div className="flex h-[420px] items-center justify-center rounded-md border border-border text-sm text-muted-foreground">
      Loading interactive map…
    </div>
  );
}

const MapLibreDrilldownClient = dynamic<MapLibreDrilldownClientProps>(
  () => import("./maplibre-drilldown-client").then((m) => m.MapLibreDrilldownClient),
  { ssr: false, loading: MapLoading }
);

export function MapLibreDrilldown({
  drilldown,
  layer,
  sourceLayer,
  idProperty = "GEOID",
  selectedCode,
  onSelect,
  forceFallback = false,
}: {
  drilldown: GeoDrilldown;
  /** Tile layer under `/api/geo/tiles/<layer>/`; defaults to the scale. */
  layer?: string;
  /** Vector tile source-layer; defaults to the tile layer. */
  sourceLayer?: string;
  /** Feature property holding the unit code (Census `GEOID`). */
  idProperty?: string;
  selectedCode: string | null;
  onSelect: (code: string) => void;
  forceFallback?: boolean;
}) {
  const palette = useLiveMapPalette();
  // "pending" during SSR and the first client render, so markup matches.
  const [webgl, setWebgl] = useState<"pending" | "yes" | "no">("pending");
  const [fatal, setFatal] = useState(false);
  const [tileUrl, setTileUrl] = useState<string | null>(null);
  const tileLayer = layer ?? tileLayerForScale(drilldown.scale);

  useEffect(() => {
    setWebgl(!forceFallback && detectWebGL() ? "yes" : "no");
    setTileUrl(buildTileUrl(window.location.origin, tileLayer));
  }, [forceFallback, tileLayer]);

  const rows = useMemo(() => drilldownRows(drilldown), [drilldown]);
  const metricLabel = drilldown.provenance
    ? `${drilldown.provenance.metric.label}${drilldown.provenance.metric.unit ? ` (${drilldown.provenance.metric.unit})` : ""}`
    : "Value";
  const useMap = webgl === "yes" && !fatal && tileUrl !== null;

  return (
    <section aria-label={`${drilldown.state.name} ${drilldown.scale.toLowerCase()} drill-down`} className="space-y-4">
      <a
        href="#drilldown-table"
        className="sr-only focus:not-sr-only focus:inline-block focus:rounded-md focus:bg-background focus:px-3 focus:py-1 focus:text-sm focus:ring-2 focus:ring-ring"
      >
        Skip map, go to data table
      </a>
      {webgl === "pending" ? (
        <MapLoading />
      ) : useMap ? (
        <MapLibreDrilldownClient
          drilldown={drilldown}
          palette={palette}
          tileUrl={tileUrl}
          sourceLayer={sourceLayer ?? tileLayer}
          idProperty={idProperty}
          selectedCode={selectedCode}
          onSelect={onSelect}
          onFatal={() => setFatal(true)}
        />
      ) : (
        <DrilldownSvgFallback drilldown={drilldown} palette={palette} selectedCode={selectedCode} onSelect={onSelect} />
      )}
      {drilldown.truncated && (
        <p role="note" className="text-xs text-muted-foreground">
          Showing the first {drilldown.units.length.toLocaleString("en-US")} units. Export the data for the full list.
        </p>
      )}
      <GeoDataTable
        id="drilldown-table"
        caption={`${drilldown.state.name}, ${drilldown.scale.toLowerCase()} units (${drilldown.baseline} baseline). Sortable; select a row to highlight it.`}
        valueLabel={metricLabel}
        rows={rows}
        extraColumns={[
          { id: "pct", label: `Percentile (${drilldown.baseline})` },
          { id: "ci", label: "95% CI" },
          { id: "note", label: "Footnote" },
        ]}
        selectedCode={selectedCode}
        onSelect={onSelect}
      />
    </section>
  );
}
