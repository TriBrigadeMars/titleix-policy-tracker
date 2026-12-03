"use client";

import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  FORCED_COLORS_PALETTE,
  cssVarDeclarations,
  defaultMapTokens,
  deriveMapPalette,
  mapPaletteCssVars,
  readMapTokensFromCss,
} from "@/lib/appearance/map-palettes";
import {
  MAP_INSET_FRAMES,
  MAP_VIEWBOX,
  US_MAP_SHAPES,
  type GeoShape,
} from "@/lib/geo/us-states-svg";

/** Fill treatment for one shape, decided before colour is applied. */
export type MapPattern = "none" | "diagonal" | "cross";

/**
 * Pattern-id prefix for the current map scope. `MapPaletteScope` provides one
 * per instance (via `useId`, sanitized to CSS/SVG-url-safe characters) and
 * renders the `<pattern>` defs once, so two mounted maps can never emit
 * duplicate SVG ids and a second map can never paint with the first map's
 * palette. Outside a scope each consumer falls back to its own unique prefix.
 */
const MapPatternIdContext = createContext<string | null>(null);

function sanitizeIdPrefix(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_-]/g, "") || "map";
}

export interface MapPatternIds {
  /** Unique prefix for this scope's pattern ids. */
  pid: string;
  /** True when `MapPaletteScope` already rendered the shared `<pattern>` defs. */
  scoped: boolean;
}

export function useMapPatternIds(): MapPatternIds {
  const ctx = useContext(MapPatternIdContext);
  const own = sanitizeIdPrefix(useId());
  return ctx !== null ? { pid: ctx, scoped: true } : { pid: own, scoped: false };
}

export const HATCH_DIAG_ID = "geo-hatch-diag";
export const HATCH_CROSS_ID = "geo-hatch-cross";

export interface MapDatum {
  code: string;
  /** CSS colour (normally a `var(--map-…)` reference). */
  fill: string;
  /** CSS colour for the in-shape label. */
  labelColor: string;
  pattern: MapPattern;
  /** Short value shown under the code inside the shape ("12", "0", "—", "PH"). */
  shortLabel: string;
  /** Full accessible description of the shape's value. */
  ariaLabel: string;
  /** Tooltip body lines (visual only; the table carries the same facts). */
  tooltip: string[];
}

const SSR_LIGHT_VARS = cssVarDeclarations(mapPaletteCssVars(deriveMapPalette(defaultMapTokens("light"))));
const SSR_DARK_VARS = cssVarDeclarations(mapPaletteCssVars(deriveMapPalette(defaultMapTokens("dark"))));

/**
 * Scoped stylesheet: built-in light/dark palettes for the first SSR paint, the
 * forced-colors fallback, and focus/selection treatments. The live theme
 * (including custom themes) is applied on the client by `MapPaletteScope`.
 * `pid` scopes the forced-colors hatch ids to this map instance.
 */
function mapStylesheet(pid: string): string {
  return `
.geo-map{${SSR_LIGHT_VARS}}
.dark .geo-map{${SSR_DARK_VARS}}
.geo-map .geo-shape-g{cursor:pointer;outline:none}
.geo-map .geo-shape{stroke:var(--map-stroke);stroke-width:1.5}
.geo-map .geo-shape-g:focus-visible .geo-shape{stroke:var(--map-focus-ring);stroke-width:4}
.geo-map .geo-shape-g[aria-pressed="true"] .geo-shape{stroke:var(--map-focus-ring);stroke-width:4}
.geo-map .geo-pattern-diag-bg{fill:var(--map-nodata-fill)}
.geo-map .geo-pattern-diag-line{stroke:var(--map-nodata-hatch)}
.geo-map .geo-pattern-cross-bg{fill:var(--map-supp-fill)}
.geo-map .geo-pattern-cross-line{stroke:var(--map-supp-hatch)}
.geo-map .geo-inset-frame{fill:none;stroke:var(--map-stroke);stroke-dasharray:4 3}
.geo-map .geo-fc-only{display:none}
@media (forced-colors: active){
  .geo-map svg{forced-color-adjust:none}
  .geo-map .geo-shape{fill:${FORCED_COLORS_PALETTE.fill} !important;stroke:${FORCED_COLORS_PALETTE.stroke}}
  .geo-map .geo-shape[data-pattern="diagonal"]{fill:url("#${pid}-${HATCH_DIAG_ID}") !important}
  .geo-map .geo-shape[data-pattern="cross"]{fill:url("#${pid}-${HATCH_CROSS_ID}") !important}
  .geo-map .geo-label{fill:${FORCED_COLORS_PALETTE.label} !important}
  .geo-map .geo-shape-g[aria-pressed="true"] .geo-shape,
  .geo-map .geo-shape-g:focus-visible .geo-shape{stroke:${FORCED_COLORS_PALETTE.selected}}
  .geo-map .geo-overlay-ring{stroke:${FORCED_COLORS_PALETTE.focus} !important}
  .geo-map .geo-overlay-halo{stroke:${FORCED_COLORS_PALETTE.fill} !important}
  .geo-map .geo-swatch{forced-color-adjust:none;background:${FORCED_COLORS_PALETTE.fill} !important;border:1px solid ${FORCED_COLORS_PALETTE.stroke}}
  .geo-map .geo-fc-only{display:inline}
}
@media (prefers-reduced-motion: reduce){.geo-map *{transition:none !important}}
`;
}

/**
 * Wraps the map, legend and table so they share palette variables. After
 * hydration it re-derives the palette from the live theme CSS variables and
 * follows theme changes (class/style mutations on `<html>`). It also owns the
 * hatch `<pattern>` defs once per scope, under ids unique to this instance.
 */
export function MapPaletteScope({ children, className }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const { pid } = useMapPatternIds();

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof window === "undefined") return;
    const root = document.documentElement;
    const apply = () => {
      const styles = getComputedStyle(root);
      const tokens = readMapTokensFromCss((n) => styles.getPropertyValue(n));
      if (!tokens) return;
      const vars = mapPaletteCssVars(deriveMapPalette(tokens));
      for (const [k, v] of Object.entries(vars)) el.style.setProperty(k, v);
    };
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(root, { attributes: true, attributeFilter: ["class", "style", "data-theme-id"] });
    return () => observer.disconnect();
  }, []);

  return (
    <MapPatternIdContext.Provider value={pid}>
      <div ref={ref} className={`geo-map ${className ?? ""}`}>
        <style dangerouslySetInnerHTML={{ __html: mapStylesheet(pid) }} />
        {/* Zero-size svg holding the scope's <pattern> defs exactly once. */}
        <svg aria-hidden="true" focusable="false" width="0" height="0" style={{ position: "absolute" }}>
          <PatternDefs pid={pid} />
        </svg>
        {children}
      </div>
    </MapPatternIdContext.Provider>
  );
}

function PatternDefs({ pid }: { pid: string }) {
  return (
    <defs>
      <pattern id={`${pid}-${HATCH_DIAG_ID}`} patternUnits="userSpaceOnUse" width="8" height="8" patternTransform="rotate(45)">
        <rect className="geo-pattern-diag-bg" width="8" height="8" />
        <line className="geo-pattern-diag-line" x1="0" y1="0" x2="0" y2="8" strokeWidth="2.5" />
      </pattern>
      <pattern id={`${pid}-${HATCH_CROSS_ID}`} patternUnits="userSpaceOnUse" width="8" height="8" patternTransform="rotate(45)">
        <rect className="geo-pattern-cross-bg" width="8" height="8" />
        <line className="geo-pattern-cross-line" x1="0" y1="0" x2="0" y2="8" strokeWidth="2" />
        <line className="geo-pattern-cross-line" x1="0" y1="0" x2="8" y2="0" strokeWidth="2" />
      </pattern>
      {/* System-colour hatches for forced-colors mode. */}
      <pattern id={`${pid}-geo-fc-diag`} patternUnits="userSpaceOnUse" width="8" height="8" patternTransform="rotate(45)">
        <rect width="8" height="8" style={{ fill: FORCED_COLORS_PALETTE.fill }} />
        <line x1="0" y1="0" x2="0" y2="8" strokeWidth="2" style={{ stroke: FORCED_COLORS_PALETTE.hatch }} />
      </pattern>
      <pattern id={`${pid}-geo-fc-cross`} patternUnits="userSpaceOnUse" width="8" height="8" patternTransform="rotate(45)">
        <rect width="8" height="8" style={{ fill: FORCED_COLORS_PALETTE.fill }} />
        <line x1="0" y1="0" x2="0" y2="8" strokeWidth="2" style={{ stroke: FORCED_COLORS_PALETTE.hatch }} />
        <line x1="0" y1="0" x2="8" y2="0" strokeWidth="2" style={{ stroke: FORCED_COLORS_PALETTE.hatch }} />
      </pattern>
    </defs>
  );
}

export function patternFill(datum: Pick<MapDatum, "pattern" | "fill">, pid: string): string {
  if (datum.pattern === "diagonal") return `url(#${pid}-${HATCH_DIAG_ID})`;
  if (datum.pattern === "cross") return `url(#${pid}-${HATCH_CROSS_ID})`;
  return datum.fill;
}

/** Focus/selection outline drawn last so neighbours never paint over it (WCAG 2.4.11).
 *  Both states use the two-tone focus pair (ratio ≥ 9 ⇒ ≥ 3:1 on any fill);
 *  selection is dashed so it stays distinct from the solid focus ring.
 */
function Overlay({ shape, kind }: { shape: GeoShape; kind: "focus" | "selected" }) {
  return (
    <g aria-hidden="true" style={{ pointerEvents: "none" }}>
      <path
        className="geo-overlay-halo"
        d={shape.path}
        fill="none"
        strokeWidth={kind === "focus" ? 8 : 7}
        style={{ stroke: "var(--map-focus-halo)" }}
      />
      <path
        className="geo-overlay-ring"
        d={shape.path}
        fill="none"
        strokeWidth={kind === "focus" ? 3.5 : 3}
        strokeDasharray={kind === "focus" ? undefined : "6 3"}
        style={{ stroke: "var(--map-focus-ring)" }}
      />
    </g>
  );
}

export interface UsSvgMapProps {
  data: ReadonlyMap<string, MapDatum>;
  /** Accessible title for the whole map. */
  title: string;
  /** Longer description (mode, legend summary). */
  description: string;
  selectedCode: string | null;
  onSelect: (code: string) => void;
  /** Hide the federal tile (spatial overlay mode has no federal value). */
  showFederal?: boolean;
}

interface TooltipState {
  code: string;
  x: number;
  y: number;
}

export function UsSvgMap({
  data,
  title,
  description,
  selectedCode,
  onSelect,
  showFederal = true,
}: UsSvgMapProps) {
  const uid = useId();
  const { pid, scoped } = useMapPatternIds();
  const titleId = `${uid}-title`;
  const descId = `${uid}-desc`;
  const [focusedCode, setFocusedCode] = useState<string | null>(null);
  const [tooltip, setTooltip] = useState<TooltipState | null>(null);

  // WCAG 1.4.13: hover/focus content is dismissible with Escape.
  useEffect(() => {
    if (!tooltip) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setTooltip(null);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [tooltip]);

  const shapes = US_MAP_SHAPES.filter((s) => showFederal || s.kind !== "federal");
  const frames = MAP_INSET_FRAMES.filter((f) => showFederal || f.id !== "federal");
  const focusedShape = focusedCode ? shapes.find((s) => s.code === focusedCode) : undefined;
  const selectedShape = selectedCode ? shapes.find((s) => s.code === selectedCode) : undefined;
  const tooltipDatum = tooltip ? data.get(tooltip.code) : undefined;
  const tooltipShape = tooltip ? shapes.find((s) => s.code === tooltip.code) : undefined;

  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${MAP_VIEWBOX.width} ${MAP_VIEWBOX.height}`}
        role="group"
        aria-labelledby={titleId}
        aria-describedby={descId}
        className="h-auto w-full"
        style={{ maxWidth: 760, margin: "0 auto", display: "block" }}
      >
        <title id={titleId}>{title}</title>
        <desc id={descId}>{description}</desc>
        {/* Inside a MapPaletteScope the shared defs live in the scope; a
            standalone map owns its own (still instance-unique) defs. */}
        {!scoped && <PatternDefs pid={pid} />}

        {frames.map((f) => (
          <g key={f.id} aria-hidden="true">
            <rect className="geo-inset-frame" x={f.x} y={f.y} width={f.width} height={f.height} rx={6} />
            <text x={f.x + 8} y={f.y + 14} fontSize={11} style={{ fill: "currentColor" }}>
              {f.label}
            </text>
          </g>
        ))}

        {shapes.map((shape) => {
          const datum = data.get(shape.code);
          const selected = shape.code === selectedCode;
          const fill = datum ? patternFill(datum, pid) : `url(#${pid}-${HATCH_DIAG_ID})`;
          const labelColor = datum?.labelColor ?? "var(--map-nodata-label)";
          const ariaLabel = datum?.ariaLabel ?? `${shape.name} (${shape.code}): No data`;
          return (
            <g
              key={shape.code}
              className="geo-shape-g"
              role="button"
              tabIndex={0}
              aria-pressed={selected}
              aria-label={ariaLabel}
              data-code={shape.code}
              data-geoid={shape.geoId}
              onClick={() => onSelect(shape.code)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelect(shape.code);
                } else if (e.key === "Escape") {
                  e.stopPropagation();
                  setTooltip(null);
                }
              }}
              onFocus={() => {
                setFocusedCode(shape.code);
                setTooltip({ code: shape.code, x: shape.centroid.x, y: shape.centroid.y });
              }}
              onBlur={() => {
                setFocusedCode((c) => (c === shape.code ? null : c));
                setTooltip((t) => (t?.code === shape.code ? null : t));
              }}
              onMouseEnter={() => setTooltip({ code: shape.code, x: shape.centroid.x, y: shape.centroid.y })}
              onMouseLeave={() => setTooltip((t) => (t?.code === shape.code ? null : t))}
            >
              <path
                className="geo-shape"
                d={shape.path}
                data-pattern={datum?.pattern ?? "diagonal"}
                style={{ fill }}
              />
              <text
                className="geo-label"
                x={shape.centroid.x}
                y={shape.centroid.y - (datum?.shortLabel ? 3 : -4)}
                textAnchor="middle"
                fontSize={12}
                fontWeight={700}
                aria-hidden="true"
                style={{ fill: labelColor, pointerEvents: "none" }}
              >
                {shape.code}
              </text>
              {datum?.shortLabel && (
                <text
                  className="geo-label"
                  x={shape.centroid.x}
                  y={shape.centroid.y + 11}
                  textAnchor="middle"
                  fontSize={10}
                  aria-hidden="true"
                  style={{ fill: labelColor, pointerEvents: "none" }}
                >
                  {datum.shortLabel}
                </text>
              )}
            </g>
          );
        })}

        {selectedShape && <Overlay shape={selectedShape} kind="selected" />}
        {focusedShape && <Overlay shape={focusedShape} kind="focus" />}
      </svg>

      {tooltip && tooltipDatum && tooltipShape && (
        <div
          // Visual only: the focused shape's aria-label and the table carry the same facts.
          aria-hidden="true"
          className="pointer-events-none absolute z-20 max-w-[16rem] rounded-md border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-md"
          style={{
            left: `${(tooltip.x / MAP_VIEWBOX.width) * 100}%`,
            top: `${(tooltip.y / MAP_VIEWBOX.height) * 100}%`,
            transform: "translate(-50%, calc(-100% - 28px))",
          }}
        >
          <div className="font-semibold">{tooltipShape.name}</div>
          {tooltipDatum.tooltip.map((line, i) => (
            <div key={i}>{line}</div>
          ))}
          <div className="mt-0.5 text-muted-foreground">Esc to dismiss</div>
        </div>
      )}
    </div>
  );
}
