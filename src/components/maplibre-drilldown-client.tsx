"use client";

/**
 * WebGL drill-down map. Only ever loaded through `next/dynamic({ ssr: false })`
 * from `maplibre-drilldown.tsx`, so `maplibre-gl` never reaches the SSR bundle
 * or the initial `/heatmap` payload.
 *
 * Accessibility: the canvas is `aria-hidden` (the synchronized table is the
 * primary view), every pointer gesture has an explicit button (zoom, pan,
 * reset — WCAG 2.5.1 / 2.5.7), motion is instant under
 * `prefers-reduced-motion`, and theme changes repaint through
 * `map.setPaintProperty` with the derived `MapPalette`.
 */
import { Map as MapLibreMap, type MapOptions } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { useCallback, useEffect, useRef, useState } from "react";
import type { MapPalette } from "@/lib/appearance/map-palettes";
import {
  fillColorExpression,
  hatchCodes,
  prefersReducedMotion,
  type MapLibreDrilldownClientProps,
} from "./maplibre-drilldown";

type Style = Exclude<MapOptions["style"], string | undefined>;
// MapLibre's expression types are not exported by name; values are built by
// the pure helpers and validated by MapLibre at runtime.
type AnyFilter = Parameters<MapLibreMap["setFilter"]>[1];

const SOURCE = "units";
const L_FILL = "units-fill";
const L_NODATA = "units-hatch-nodata";
const L_SUPP = "units-hatch-supp";
const L_LINE = "units-line";
const L_SEL = "units-selected";
const IMG_DIAG = "hatch-diag";
const IMG_CROSS = "hatch-cross";

function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [0, 0, 0];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** In-memory 8×8 hatch tile (`map.addImage`), no network or blob URL. */
function hatchImage(bg: string, line: string, cross: boolean): { width: number; height: number; data: Uint8Array } {
  const size = 8;
  const data = new Uint8Array(size * size * 4);
  const b = hexToRgb(bg);
  const l = hexToRgb(line);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const onDiag = (x + y) % size === 0 || (x + y) % size === 1;
      const onAnti = cross && ((x - y + size) % size === 0 || (x - y + size) % size === 1);
      const c = onDiag || onAnti ? l : b;
      const i = (y * size + x) * 4;
      data[i] = c[0];
      data[i + 1] = c[1];
      data[i + 2] = c[2];
      data[i + 3] = 255;
    }
  }
  return { width: size, height: size, data };
}

function idExpr(idProperty: string) {
  return ["to-string", ["get", idProperty]];
}

function inFilter(idProperty: string, codes: string[]): AnyFilter {
  return ["in", idExpr(idProperty), ["literal", codes]] as unknown as AnyFilter;
}

function setImages(map: MapLibreMap, palette: MapPalette) {
  for (const [id, img] of [
    [IMG_DIAG, hatchImage(palette.noData.fill, palette.noData.hatch, false)],
    [IMG_CROSS, hatchImage(palette.suppressed.fill, palette.suppressed.hatch, true)],
  ] as const) {
    if (map.hasImage(id)) map.updateImage(id, img);
    else map.addImage(id, img);
  }
}

export function MapLibreDrilldownClient({
  drilldown,
  palette,
  tileUrl,
  sourceLayer,
  idProperty,
  selectedCode,
  onSelect,
  onFatal,
}: MapLibreDrilldownClientProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const [ready, setReady] = useState(false);
  const [tileError, setTileError] = useState(false);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const onFatalRef = useRef(onFatal);
  onFatalRef.current = onFatal;

  const bounds = drilldown.state.bbox;

  // Create once per tile source.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const style: Style = {
      version: 8,
      sources: {
        [SOURCE]: { type: "vector", tiles: [tileUrl], minzoom: 0, maxzoom: 12 },
      },
      layers: [
        { id: "background", type: "background", paint: { "background-color": palette.canvas } },
        { id: L_FILL, type: "fill", source: SOURCE, "source-layer": sourceLayer, paint: { "fill-color": palette.noData.fill } },
        {
          id: L_NODATA,
          type: "fill",
          source: SOURCE,
          "source-layer": sourceLayer,
          filter: inFilter(idProperty, []) as never,
          paint: { "fill-pattern": IMG_DIAG },
        },
        {
          id: L_SUPP,
          type: "fill",
          source: SOURCE,
          "source-layer": sourceLayer,
          filter: inFilter(idProperty, []) as never,
          paint: { "fill-pattern": IMG_CROSS },
        },
        { id: L_LINE, type: "line", source: SOURCE, "source-layer": sourceLayer, paint: { "line-color": palette.stroke, "line-width": 0.75 } },
        {
          id: L_SEL,
          type: "line",
          source: SOURCE,
          "source-layer": sourceLayer,
          filter: inFilter(idProperty, []) as never,
          paint: { "line-color": palette.focusRing, "line-width": 3 },
        },
      ],
    };

    let map: MapLibreMap;
    const reduceMotion = prefersReducedMotion();
    try {
      map = new MapLibreMap({
        container,
        style,
        attributionControl: false,
        keyboard: true,
        fadeDuration: reduceMotion ? 0 : 300,
        ...(bounds
          ? { bounds, fitBoundsOptions: { padding: 16, duration: reduceMotion ? 0 : 500 } }
          : { center: [-98.5, 39.8], zoom: 3 }),
      });
    } catch {
      onFatalRef.current();
      return;
    }
    mapRef.current = map;

    // The table is the accessible view; the canvas is decorative for AT.
    const canvas = map.getCanvas();
    canvas.setAttribute("aria-hidden", "true");
    canvas.setAttribute("tabindex", "-1");

    map.on("load", () => {
      setImages(map, palette);
      setReady(true);
    });
    // Tile 404s / missing archives: keep the table, show a note, no console noise.
    map.on("error", () => setTileError(true));
    canvas.addEventListener("webglcontextlost", () => onFatalRef.current(), { once: true });
    map.on("click", L_FILL, (e) => {
      const f = e.features?.[0];
      const code = f?.properties?.[idProperty];
      if (code !== undefined && code !== null) onSelectRef.current(String(code));
    });
    map.on("mouseenter", L_FILL, () => (map.getCanvas().style.cursor = "pointer"));
    map.on("mouseleave", L_FILL, () => (map.getCanvas().style.cursor = ""));

    return () => {
      mapRef.current = null;
      setReady(false);
      map.remove();
    };
    // palette/bounds intentionally read once at creation; later changes go through setPaintProperty.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tileUrl, sourceLayer, idProperty]);

  // Data + theme → paint properties (no style reload).
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    setImages(map, palette);
    map.setPaintProperty("background", "background-color", palette.canvas);
    map.setPaintProperty(
      L_FILL,
      "fill-color",
      fillColorExpression(drilldown.units, palette, drilldown.paletteKind, idProperty) as never
    );
    map.setPaintProperty(L_LINE, "line-color", palette.stroke);
    map.setPaintProperty(L_SEL, "line-color", palette.focusRing);
    map.setFilter(L_NODATA, inFilter(idProperty, hatchCodes(drilldown.units, "nodata")));
    map.setFilter(L_SUPP, inFilter(idProperty, hatchCodes(drilldown.units, "suppressed")));
  }, [drilldown, palette, idProperty, ready]);

  // Selection outline + camera.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    map.setFilter(L_SEL, inFilter(idProperty, selectedCode ? [selectedCode] : []));
    const unit = selectedCode ? drilldown.units.find((u) => u.code === selectedCode) : undefined;
    if (!unit) return;
    const duration = prefersReducedMotion() ? 0 : 600;
    if (unit.bbox) {
      map.fitBounds(unit.bbox, { padding: 48, maxZoom: 10, duration });
    } else if (unit.lat !== null && unit.lon !== null) {
      map.flyTo({ center: [unit.lon, unit.lat], zoom: Math.max(map.getZoom(), 7), duration });
    }
  }, [selectedCode, drilldown.units, idProperty, ready]);

  const zoomBy = useCallback((delta: number) => {
    const map = mapRef.current;
    if (!map) return;
    map.easeTo({ zoom: map.getZoom() + delta, duration: prefersReducedMotion() ? 0 : 250 });
  }, []);
  const panBy = useCallback((dx: number, dy: number) => {
    mapRef.current?.panBy([dx, dy], { duration: prefersReducedMotion() ? 0 : 250 });
  }, []);
  const reset = useCallback(() => {
    const map = mapRef.current;
    if (!map) return;
    const duration = prefersReducedMotion() ? 0 : 500;
    if (bounds) map.fitBounds(bounds, { padding: 16, duration });
    else map.flyTo({ center: [-98.5, 39.8], zoom: 3, duration });
  }, [bounds]);

  const btn =
    "h-11 min-w-11 rounded-md border border-input bg-background px-2 text-sm font-medium hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

  return (
    <div className="space-y-2">
      <div role="toolbar" aria-label="Map controls" className="flex flex-wrap gap-1">
        <button type="button" className={btn} onClick={() => zoomBy(1)} aria-label="Zoom in">+</button>
        <button type="button" className={btn} onClick={() => zoomBy(-1)} aria-label="Zoom out">−</button>
        <button type="button" className={btn} onClick={() => panBy(0, -120)} aria-label="Pan north">↑</button>
        <button type="button" className={btn} onClick={() => panBy(0, 120)} aria-label="Pan south">↓</button>
        <button type="button" className={btn} onClick={() => panBy(-120, 0)} aria-label="Pan west">←</button>
        <button type="button" className={btn} onClick={() => panBy(120, 0)} aria-label="Pan east">→</button>
        <button type="button" className={btn} onClick={reset}>Reset view</button>
      </div>
      <div ref={containerRef} className="h-[420px] w-full overflow-hidden rounded-md border border-border" />
      {tileError && (
        <p role="note" className="text-xs text-muted-foreground">
          Some boundary tiles could not be loaded. Every value is still listed in the table below.
        </p>
      )}
    </div>
  );
}
