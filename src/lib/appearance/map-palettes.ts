/**
 * Map palettes derived from the resolved theme tokens.
 *
 * Cross-track junction 6: map colours are *derived* here at runtime from the
 * theme's `background`, `foreground`, `primary`, `muted` and `border` tokens.
 * Nothing is added to `ThemeTokenSet` / `TOKEN_KEYS` (doing so would make
 * `normalizeCustomTheme` discard every saved custom theme).
 *
 * Every fill ships with a label colour that meets WCAG 1.4.3 (≥ 4.5:1), and
 * strokes / hatches / focus indicators meet WCAG 1.4.11 (≥ 3:1) against the
 * surfaces they sit on. When a custom theme cannot satisfy a check with its
 * own colours, the derivation nudges the fill or falls back to black/white.
 */
import {
  BUILTIN_THEMES,
  contrastRatio,
  mixHexColors,
  parseHexRgb,
  relativeLuminance,
  rgbToHex,
} from "./palettes";
import type { ThemeMode, ThemeTokenSet } from "./types";

export { contrastRatio } from "./palettes";

/** WCAG 1.4.3 minimum for normal-size text. */
export const TEXT_CONTRAST_MIN = 4.5;
/** WCAG 1.4.11 minimum for non-text UI components and graphical objects. */
export const NON_TEXT_CONTRAST_MIN = 3;

export const SEQUENTIAL_CLASS_COUNT = 5;

export type MapThemeTokens = Pick<
  ThemeTokenSet,
  "background" | "foreground" | "primary" | "muted" | "border"
>;

export interface MapSwatch {
  fill: string;
  /** Label colour with ≥ 4.5:1 contrast against `fill`. */
  label: string;
}

export interface BivariateSwatch extends MapSwatch {
  /** Text code shown alongside colour, e.g. `"A1"` (column letter, row digit). */
  code: string;
}

export interface PatternSwatch extends MapSwatch {
  /** Hatch line colour with ≥ 3:1 contrast against `fill`. */
  hatch: string;
}

export interface MapPalette {
  mode: ThemeMode;
  /** Page/canvas colour the map sits on. */
  canvas: string;
  /** 5-class sequential ramp, low → high. */
  sequential: MapSwatch[];
  /** Neutral (hue-free) ramp for `REPORTED_INCIDENT` metrics: no alarm colour. */
  neutralReported: MapSwatch[];
  /** 3×3 bivariate grid, indexed `[x][y]`, codes `A1`…`C3`. */
  bivariate: BivariateSwatch[][];
  /** Diagonal hatch: no data. */
  noData: PatternSwatch;
  /** Cross-hatch: suppressed / unstable / low coverage. */
  suppressed: PatternSwatch;
  /** Boundary stroke between shapes, ≥ 3:1 against `canvas`. */
  stroke: string;
  /** Selected-shape outline, ≥ 3:1 against `canvas`. */
  selected: string;
  /**
   * Two-tone focus indicator: for every fill at least one of `focusRing` /
   * `focusHalo` reaches 3:1, so the ring is visible on any class.
   */
  focusRing: string;
  focusHalo: string;
}

/** System colours used under `@media (forced-colors: active)`. */
export const FORCED_COLORS_PALETTE = Object.freeze({
  fill: "Canvas",
  stroke: "CanvasText",
  label: "CanvasText",
  hatch: "CanvasText",
  selected: "Highlight",
  focus: "Highlight",
});

const BLACK = "#000000";
const WHITE = "#FFFFFF";

export function meetsTextContrast(fg: string, bg: string): boolean {
  return contrastRatio(fg, bg) >= TEXT_CONTRAST_MIN;
}

export function meetsNonTextContrast(a: string, b: string): boolean {
  return contrastRatio(a, b) >= NON_TEXT_CONTRAST_MIN;
}

/** Highest-contrast candidate against `bg` (ties keep the earlier candidate). */
export function bestContrast(bg: string, candidates: readonly string[]): string {
  let best = candidates[0] ?? BLACK;
  let bestRatio = contrastRatio(best, bg);
  for (const c of candidates.slice(1)) {
    const r = contrastRatio(c, bg);
    if (r > bestRatio) {
      best = c;
      bestRatio = r;
    }
  }
  return best;
}

/**
 * Label for `fill`: prefer the theme's own foreground/background; fall back to
 * pure black or white (one of which always clears 4.5:1 on any sRGB colour).
 */
export function pickLabelColor(fill: string, theme: MapThemeTokens): string {
  const themed = bestContrast(fill, [theme.foreground, theme.background]);
  if (meetsTextContrast(themed, fill)) return themed;
  return bestContrast(fill, [BLACK, WHITE]);
}

/**
 * Colour for a non-text mark (stroke/hatch) on `surface`: the first candidate
 * that clears 3:1, else black/white.
 */
export function pickNonTextColor(surface: string, candidates: readonly string[]): string {
  for (const c of candidates) {
    if (meetsNonTextContrast(c, surface)) return c;
  }
  return bestContrast(surface, [BLACK, WHITE]);
}

/** `"H S% L%"` (Tailwind CSS-variable form) or `hsl(...)` → `#RRGGBB`. */
export function hslChannelsToHex(value: string): string | null {
  const m = value
    .trim()
    .replace(/^hsl\(|\)$/g, "")
    .match(/^(-?[\d.]+)(?:deg)?[\s,]+([\d.]+)%[\s,]+([\d.]+)%$/);
  if (!m) return null;
  const h = (((Number(m[1]) % 360) + 360) % 360) / 360;
  const s = Math.min(1, Math.max(0, Number(m[2]) / 100));
  const l = Math.min(1, Math.max(0, Number(m[3]) / 100));
  if (s === 0) return rgbToHex(l * 255, l * 255, l * 255);
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue = (t: number) => {
    let x = t;
    if (x < 0) x += 1;
    if (x > 1) x -= 1;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  return rgbToHex(hue(h + 1 / 3) * 255, hue(h) * 255, hue(h - 1 / 3) * 255);
}

function rgbToHsl(hex: string): [number, number, number] {
  const [r8, g8, b8] = parseHexRgb(hex);
  const r = r8 / 255;
  const g = g8 / 255;
  const b = b8 / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [h * 60, s, l];
}

/** Rotates the hue of `hex` by `degrees`, keeping saturation and lightness. */
export function rotateHue(hex: string, degrees: number): string {
  const [h, s, l] = rgbToHsl(hex);
  return (
    hslChannelsToHex(`${h + degrees} ${s * 100}% ${l * 100}%`) ?? hex
  );
}

function modeOf(theme: MapThemeTokens): ThemeMode {
  return relativeLuminance(theme.background) < relativeLuminance(theme.foreground)
    ? "dark"
    : "light";
}

/**
 * Ramp anchor: the theme's primary, unless it is too close to the canvas to
 * read as "high" (custom themes), in which case the foreground is used.
 */
function rampAnchor(theme: MapThemeTokens): string {
  return contrastRatio(theme.primary, theme.background) >= 2
    ? theme.primary
    : theme.foreground;
}

/**
 * `n` colours from near-canvas to `anchor` pushed toward the foreground, so the
 * ramp darkens on light themes and brightens on dark ones. Luminance moves
 * monotonically away from the canvas.
 */
function buildRamp(theme: MapThemeTokens, anchor: string, n: number, start: number): string[] {
  const low = mixHexColors(theme.background, anchor, start);
  const high = mixHexColors(anchor, theme.foreground, 0.35);
  const mid = anchor;
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const t = n === 1 ? 1 : i / (n - 1);
    out.push(t <= 0.6 ? mixHexColors(low, mid, t / 0.6) : mixHexColors(mid, high, (t - 0.6) / 0.4));
  }
  return enforceMonotone(out, theme.background);
}

/**
 * Guarantees each step is strictly further (in contrast) from the canvas than
 * the last, so class order survives in greyscale. Steps that regress are
 * pushed toward the foreground side.
 */
function enforceMonotone(colors: string[], canvas: string): string[] {
  const out = [...colors];
  const target = relativeLuminance(canvas) > 0.5 ? BLACK : WHITE;
  for (let i = 1; i < out.length; i++) {
    let guard = 0;
    while (contrastRatio(out[i], canvas) <= contrastRatio(out[i - 1], canvas) + 0.05 && guard < 40) {
      out[i] = mixHexColors(out[i], target, 0.05);
      guard++;
    }
  }
  return out;
}

function swatch(fill: string, theme: MapThemeTokens): MapSwatch {
  return { fill, label: pickLabelColor(fill, theme) };
}

function patternSwatch(fill: string, theme: MapThemeTokens, hatchSeed: string): PatternSwatch {
  return {
    fill,
    label: pickLabelColor(fill, theme),
    hatch: pickNonTextColor(fill, [hatchSeed, theme.foreground]),
  };
}

/** Multiply blend, the usual way bivariate grids combine two ramps. */
function multiply(a: string, b: string): string {
  const [r1, g1, b1] = parseHexRgb(a);
  const [r2, g2, b2] = parseHexRgb(b);
  return rgbToHex((r1 * r2) / 255, (g1 * g2) / 255, (b1 * b2) / 255);
}

function screen(a: string, b: string): string {
  const [r1, g1, b1] = parseHexRgb(a);
  const [r2, g2, b2] = parseHexRgb(b);
  const s = (x: number, y: number) => 255 - ((255 - x) * (255 - y)) / 255;
  return rgbToHex(s(r1, r2), s(g1, g2), s(b1, b2));
}

const BIVARIATE_COLUMNS = ["A", "B", "C"] as const;

/** Derives the full map palette from resolved theme tokens. Pure; no DOM. */
export function deriveMapPalette(theme: MapThemeTokens): MapPalette {
  const mode = modeOf(theme);
  const canvas = theme.background;
  const anchor = rampAnchor(theme);

  const sequential = buildRamp(theme, anchor, SEQUENTIAL_CLASS_COUNT, 0.14).map((f) =>
    swatch(f, theme)
  );

  // Hue-free ramp: background → foreground only (muted tint at the low end).
  const neutralLow = mixHexColors(mixHexColors(theme.background, theme.muted, 0.5), theme.foreground, 0.06);
  const neutralReported = enforceMonotone(
    Array.from({ length: SEQUENTIAL_CLASS_COUNT }, (_, i) =>
      mixHexColors(neutralLow, theme.foreground, (i / (SEQUENTIAL_CLASS_COUNT - 1)) * 0.62)
    ),
    canvas
  ).map((f) => swatch(f, theme));

  // Bivariate: X uses the primary hue, Y the complementary hue.
  const xRamp = buildRamp(theme, anchor, 3, 0.1);
  const yRamp = buildRamp(theme, rotateHue(anchor, 180), 3, 0.1);
  const blend = mode === "light" ? multiply : screen;
  const bivariate: BivariateSwatch[][] = xRamp.map((x, xi) =>
    yRamp.map((y, yi) => {
      const fill = xi === 0 && yi === 0 ? x : blend(x, y);
      return { ...swatch(fill, theme), code: `${BIVARIATE_COLUMNS[xi]}${yi + 1}` };
    })
  );

  const noDataFill = mixHexColors(theme.background, theme.muted, 0.7);
  const noData = patternSwatch(noDataFill, theme, theme.border);
  const suppressed = patternSwatch(
    mixHexColors(noDataFill, theme.foreground, 0.04),
    theme,
    mixHexColors(theme.border, theme.foreground, 0.35)
  );

  const stroke = pickNonTextColor(canvas, [theme.border, mixHexColors(theme.border, theme.foreground, 0.5), theme.foreground]);
  const selected = pickNonTextColor(canvas, [theme.primary, theme.foreground]);

  return {
    mode,
    canvas,
    sequential,
    neutralReported,
    bivariate,
    noData,
    suppressed,
    stroke,
    selected,
    // A pair with ratio ≥ 9 guarantees one side reaches 3:1 on any fill
    // (√9 = 3); low-contrast custom themes fall back to black/white.
    ...(contrastRatio(theme.foreground, theme.background) >= 9
      ? { focusRing: theme.foreground, focusHalo: theme.background }
      : mode === "dark"
        ? { focusRing: WHITE, focusHalo: BLACK }
        : { focusRing: BLACK, focusHalo: WHITE }),
  };
}

/** Every fill in the palette (for exhaustive contrast checks). */
export function paletteFills(p: MapPalette): MapSwatch[] {
  return [...p.sequential, ...p.neutralReported, ...p.bivariate.flat(), p.noData, p.suppressed];
}

/** Built-in default tokens so SSR can paint before the client reads the live theme. */
export function defaultMapTokens(mode: ThemeMode): MapThemeTokens {
  const id = mode === "dark" ? "dark-2026" : "light-2026";
  const theme = BUILTIN_THEMES.find((t) => t.id === id) ?? BUILTIN_THEMES[0];
  return theme.tokens;
}

/**
 * CSS custom properties for a palette. Shapes reference these variables, so a
 * theme change only rewrites variables, never the SVG.
 */
export function mapPaletteCssVars(p: MapPalette): Record<string, string> {
  const vars: Record<string, string> = {
    "--map-canvas": p.canvas,
    "--map-stroke": p.stroke,
    "--map-selected": p.selected,
    "--map-focus-ring": p.focusRing,
    "--map-focus-halo": p.focusHalo,
    "--map-nodata-fill": p.noData.fill,
    "--map-nodata-hatch": p.noData.hatch,
    "--map-nodata-label": p.noData.label,
    "--map-supp-fill": p.suppressed.fill,
    "--map-supp-hatch": p.suppressed.hatch,
    "--map-supp-label": p.suppressed.label,
  };
  p.sequential.forEach((s, i) => {
    vars[`--map-seq-${i}`] = s.fill;
    vars[`--map-seq-${i}-label`] = s.label;
  });
  p.neutralReported.forEach((s, i) => {
    vars[`--map-neu-${i}`] = s.fill;
    vars[`--map-neu-${i}-label`] = s.label;
  });
  return vars;
}

/** `prop: value;` declarations for a `<style>` block. */
export function cssVarDeclarations(vars: Record<string, string>): string {
  return Object.entries(vars)
    .map(([k, v]) => `${k}:${v};`)
    .join("");
}

/**
 * Reads the live theme from CSS variables (`--background: "H S% L%"`).
 * Returns null if any token cannot be parsed, so callers keep the SSR default.
 */
export function readMapTokensFromCss(
  getVar: (name: string) => string
): MapThemeTokens | null {
  const read = (name: string) => hslChannelsToHex(getVar(name));
  const tokens = {
    background: read("--background"),
    foreground: read("--foreground"),
    primary: read("--primary"),
    muted: read("--muted"),
    border: read("--border"),
  };
  if (Object.values(tokens).some((v) => v === null)) return null;
  return tokens as MapThemeTokens;
}
