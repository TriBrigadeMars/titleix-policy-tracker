import { describe, expect, it } from "vitest";
import { BUILTIN_THEMES, contrastRatio, hexToHslChannels } from "./palettes";
import {
  FORCED_COLORS_PALETTE,
  NON_TEXT_CONTRAST_MIN,
  SEQUENTIAL_CLASS_COUNT,
  TEXT_CONTRAST_MIN,
  deriveMapPalette,
  hslChannelsToHex,
  mapPaletteCssVars,
  paletteFills,
  readMapTokensFromCss,
  type MapThemeTokens,
} from "./map-palettes";

const LOW_CONTRAST_CUSTOM: MapThemeTokens = {
  background: "#808080",
  foreground: "#A0A0A0",
  primary: "#888888",
  muted: "#7A7A7A",
  border: "#858585",
};

const THEMES: Array<[string, MapThemeTokens]> = [
  ...BUILTIN_THEMES.map((t) => [`${t.id} (${t.mode})`, t.tokens] as [string, MapThemeTokens]),
  ["low-contrast custom", LOW_CONTRAST_CUSTOM],
  [
    "primary equals background",
    { background: "#FFFFFF", foreground: "#111111", primary: "#FFFFFF", muted: "#F2F2F2", border: "#DDDDDD" },
  ],
];

describe("deriveMapPalette", () => {
  it.each(THEMES)("%s: every fill carries a label at >= 4.5:1", (_name, tokens) => {
    const p = deriveMapPalette(tokens);
    for (const s of paletteFills(p)) {
      expect(contrastRatio(s.label, s.fill)).toBeGreaterThanOrEqual(TEXT_CONTRAST_MIN);
    }
  });

  it.each(THEMES)("%s: hatches, stroke and selection reach >= 3:1", (_name, tokens) => {
    const p = deriveMapPalette(tokens);
    expect(contrastRatio(p.noData.hatch, p.noData.fill)).toBeGreaterThanOrEqual(NON_TEXT_CONTRAST_MIN);
    expect(contrastRatio(p.suppressed.hatch, p.suppressed.fill)).toBeGreaterThanOrEqual(NON_TEXT_CONTRAST_MIN);
    expect(contrastRatio(p.stroke, p.canvas)).toBeGreaterThanOrEqual(NON_TEXT_CONTRAST_MIN);
    expect(contrastRatio(p.selected, p.canvas)).toBeGreaterThanOrEqual(NON_TEXT_CONTRAST_MIN);
  });

  it.each(THEMES)("%s: the two-tone focus ring is visible on every fill", (_name, tokens) => {
    const p = deriveMapPalette(tokens);
    for (const s of paletteFills(p)) {
      const best = Math.max(contrastRatio(p.focusRing, s.fill), contrastRatio(p.focusHalo, s.fill));
      expect(best).toBeGreaterThanOrEqual(NON_TEXT_CONTRAST_MIN);
    }
  });

  it.each(THEMES)("%s: ramps move monotonically away from the canvas", (_name, tokens) => {
    const p = deriveMapPalette(tokens);
    for (const ramp of [p.sequential, p.neutralReported]) {
      expect(ramp).toHaveLength(SEQUENTIAL_CLASS_COUNT);
      for (let i = 1; i < ramp.length; i++) {
        expect(contrastRatio(ramp[i].fill, p.canvas)).toBeGreaterThan(
          contrastRatio(ramp[i - 1].fill, p.canvas)
        );
      }
    }
  });

  it("detects light and dark modes from the tokens", () => {
    const light = BUILTIN_THEMES.find((t) => t.id === "light-2026")!;
    const dark = BUILTIN_THEMES.find((t) => t.id === "dark-2026")!;
    expect(deriveMapPalette(light.tokens).mode).toBe("light");
    expect(deriveMapPalette(dark.tokens).mode).toBe("dark");
  });

  it("neutral reported-incident ramp has no hue (r = g = b within rounding of a grey theme)", () => {
    const p = deriveMapPalette({
      background: "#FFFFFF",
      foreground: "#000000",
      primary: "#C00000",
      muted: "#F0F0F0",
      border: "#CCCCCC",
    });
    for (const s of p.neutralReported) {
      const [r, g, b] = [s.fill.slice(1, 3), s.fill.slice(3, 5), s.fill.slice(5, 7)].map((h) => parseInt(h, 16));
      expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeLessThanOrEqual(2);
    }
  });

  it("builds a 3x3 bivariate grid with A1..C3 codes", () => {
    const p = deriveMapPalette(BUILTIN_THEMES[0].tokens);
    expect(p.bivariate.flat().map((s) => s.code)).toEqual([
      "A1", "A2", "A3", "B1", "B2", "B3", "C1", "C2", "C3",
    ]);
  });

  it("exposes system colours for forced-colors mode", () => {
    expect(FORCED_COLORS_PALETTE.hatch).toBe("CanvasText");
    expect(FORCED_COLORS_PALETTE.selected).toBe("Highlight");
  });

  it("emits CSS variables for every ramp class", () => {
    const vars = mapPaletteCssVars(deriveMapPalette(BUILTIN_THEMES[0].tokens));
    for (let i = 0; i < SEQUENTIAL_CLASS_COUNT; i++) {
      expect(vars[`--map-seq-${i}`]).toMatch(/^#[0-9A-F]{6}$/);
      expect(vars[`--map-neu-${i}-label`]).toMatch(/^#[0-9A-F]{6}$/);
    }
  });
});

describe("hslChannelsToHex / readMapTokensFromCss", () => {
  it("round-trips the Tailwind channel format within one step per channel", () => {
    for (const hex of ["#0066CC", "#1F1F1F", "#FFFFFF", "#C7C3D4", "#B82924"]) {
      const back = hslChannelsToHex(hexToHslChannels(hex))!;
      for (let i = 1; i < 7; i += 2) {
        expect(Math.abs(parseInt(back.slice(i, i + 2), 16) - parseInt(hex.slice(i, i + 2), 16))).toBeLessThanOrEqual(2);
      }
    }
  });

  it("returns null when a variable is missing so the SSR palette stays", () => {
    expect(readMapTokensFromCss(() => "")).toBeNull();
    const vars: Record<string, string> = {
      "--background": "0 0% 100%",
      "--foreground": "0 0% 12.5%",
      "--primary": "209 100% 40%",
      "--muted": "220 14.3% 95.3%",
      "--border": "218 8.7% 80.4%",
    };
    expect(readMapTokensFromCss((n) => vars[n] ?? "")?.background).toBe("#FFFFFF");
  });
});
