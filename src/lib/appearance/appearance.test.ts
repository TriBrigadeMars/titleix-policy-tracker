import { describe, expect, it } from "vitest";
import {
  applyAppearanceToDocument,
  buildBootInitScript,
  computeContrastAdjustedTokens,
  computeMenuBlurPx,
  resolveColorSchemeMode,
} from "./apply";
import {
  buildFontStack,
  deduplicateAndSortFonts,
  GOOGLE_SANS_FONT_STACK,
  quoteFontFamily,
  SYSTEM_UI_FONT_STACK,
} from "./fonts";
import {
  BUILTIN_THEMES,
  contrastRatio,
  deriveThemeTokensFromSeeds,
  hexToHslChannels,
  resolveActiveTheme,
} from "./palettes";
import {
  DEFAULT_APPEARANCE_SETTINGS,
  MAX_CONTRAST,
  MAX_MENU_OPACITY,
  MIN_CONTRAST,
  MIN_MENU_OPACITY,
  normalizeAppearanceSettings,
} from "./types";

describe("appearance types and normalization", () => {
  it("returns launch defaults for null or invalid input", () => {
    expect(normalizeAppearanceSettings(null)).toEqual(DEFAULT_APPEARANCE_SETTINGS);
    expect(normalizeAppearanceSettings("corrupt")).toEqual(DEFAULT_APPEARANCE_SETTINGS);
  });

  it("clamps contrast and menuOpacity to valid bounds", () => {
    const normalized = normalizeAppearanceSettings({
      colorScheme: "dark",
      contrast: 999,
      menuOpacity: 10,
      appFont: "  Segoe UI  ",
      paragraphFont: "Georgia",
    });
    expect(normalized.colorScheme).toBe("dark");
    expect(normalized.contrast).toBe(MAX_CONTRAST);
    expect(normalized.menuOpacity).toBe(MIN_MENU_OPACITY);
    expect(normalized.appFont).toBe("Segoe UI");
    expect(normalized.paragraphFont).toBe("Georgia");

    const lowContrast = normalizeAppearanceSettings({ contrast: 0, menuOpacity: 200 });
    expect(lowContrast.contrast).toBe(MIN_CONTRAST);
    expect(lowContrast.menuOpacity).toBe(MAX_MENU_OPACITY);
  });
});

describe("VS Code built-in theme palettes", () => {
  it("includes all 6 requested VS Code themes", () => {
    const labels = BUILTIN_THEMES.map((t) => t.label);
    expect(labels).toEqual([
      "Dark 2026",
      "Light 2026",
      "Solarized Dark",
      "Solarized Light",
      "Dark Modern",
      "Quiet Light",
    ]);
  });

  it("ensures every built-in theme meets WCAG 2.2 AA (>= 4.5:1) for text and primary buttons", () => {
    for (const theme of BUILTIN_THEMES) {
      const textRatio = contrastRatio(theme.tokens.foreground, theme.tokens.background);
      const cardRatio = contrastRatio(theme.tokens.cardForeground, theme.tokens.card);
      const primaryRatio = contrastRatio(theme.tokens.primaryForeground, theme.tokens.primary);
      expect(textRatio, `${theme.label} text contrast`).toBeGreaterThanOrEqual(4.5);
      expect(cardRatio, `${theme.label} card contrast`).toBeGreaterThanOrEqual(4.5);
      expect(primaryRatio, `${theme.label} primary button contrast`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("converts hex colors to Tailwind HSL channels and derives seed themes", () => {
    expect(hexToHslChannels("#FFFFFF")).toBe("0 0% 100%");
    expect(hexToHslChannels("#000000")).toBe("0 0% 0%");

    const derived = deriveThemeTokensFromSeeds({
      mode: "light",
      background: "#FFFFFF",
      surface: "#F8FAFC",
      primary: "#1D4ED8",
      foreground: "#0F172A",
    });
    expect(contrastRatio(derived.foreground, derived.background)).toBeGreaterThanOrEqual(7);
    expect(contrastRatio(derived.primaryForeground, derived.primary)).toBeGreaterThanOrEqual(4.5);
  });

  it("resolves active theme for light and dark modes with fallback", () => {
    const light = resolveActiveTheme(DEFAULT_APPEARANCE_SETTINGS, "light");
    const dark = resolveActiveTheme(DEFAULT_APPEARANCE_SETTINGS, "dark");
    expect(light.id).toBe("light-2026");
    expect(dark.id).toBe("dark-2026");
  });
});

describe("font helpers", () => {
  it("quotes font names with spaces and builds fallback stacks", () => {
    expect(quoteFontFamily("Segoe UI")).toBe('"Segoe UI"');
    expect(quoteFontFamily("Georgia")).toBe("Georgia");
    expect(buildFontStack("", SYSTEM_UI_FONT_STACK)).toBe(SYSTEM_UI_FONT_STACK);
    expect(buildFontStack("Times New Roman", SYSTEM_UI_FONT_STACK)).toBe(
      `"Times New Roman", ${SYSTEM_UI_FONT_STACK}`
    );
  });

  it("deduplicates and sorts font families case-insensitively", () => {
    expect(deduplicateAndSortFonts(["Verdana", "arial", "Arial", "Georgia"])).toEqual([
      "arial",
      "Georgia",
      "Verdana",
    ]);
  });
});

describe("DOM applier and boot script", () => {
  it("resolves color scheme mode and blur math", () => {
    expect(resolveColorSchemeMode("system", true)).toBe("dark");
    expect(resolveColorSchemeMode("system", false)).toBe("light");
    expect(resolveColorSchemeMode("light", true)).toBe("light");
    expect(computeMenuBlurPx(100)).toBe(0);
    expect(computeMenuBlurPx(60)).toBeGreaterThan(0);
  });

  it("boosts foreground contrast when contrast > 100", () => {
    const base = BUILTIN_THEMES[1].tokens;
    const boosted = computeContrastAdjustedTokens(base, 150, "light");
    expect(contrastRatio(boosted.mutedForeground, boosted.background)).toBeGreaterThan(
      contrastRatio(base.mutedForeground, base.background)
    );
  });

  it("applies variables onto a mock root element and builds a valid boot script", () => {
    const props = new Map<string, string>();
    const classes = new Set<string>();
    const mockRoot = {
      classList: {
        toggle: (cls: string, force?: boolean) => {
          if (force) classes.add(cls);
          else classes.delete(cls);
          return classes.has(cls);
        },
      },
      style: {
        colorScheme: "",
        setProperty: (k: string, v: string) => props.set(k, v),
      },
      dataset: {} as DOMStringMap,
    } as unknown as HTMLElement;

    const mode = applyAppearanceToDocument(
      mockRoot,
      {
        ...DEFAULT_APPEARANCE_SETTINGS,
        colorScheme: "dark",
        darkThemeId: "solarized-dark",
        contrast: 120,
        menuOpacity: 80,
        appFont: "Segoe UI",
        paragraphFont: "Georgia",
      },
      false
    );

    expect(mode).toBe("dark");
    expect(classes.has("dark")).toBe(true);
    expect(mockRoot.dataset.theme).toBe("dark");
    expect(mockRoot.dataset.astryxTheme).toBe("neutral");
    expect(mockRoot.dataset.themeId).toBe("solarized-dark");
    expect(props.get("--menu-opacity")).toBe("80%");
    expect(props.get("--font-app-ui")).toContain('"Segoe UI"');
    expect(props.get("--font-family-body")).toContain('"Segoe UI"');
    expect(props.get("--font-family-heading")).toContain('"Segoe UI"');
    expect(props.get("--font-paragraph")).toContain("Georgia");
    expect(props.get("--color-background-body")).toBe("#002B36");
    expect(props.get("--color-text-primary")).toBeTruthy();

    const script = buildBootInitScript();
    expect(() => new Function(script)).not.toThrow();
  });

  it("defaults to Google Sans and syncs Astryx tokens when appFont is empty", () => {
    const props = new Map<string, string>();
    const classes = new Set<string>();
    const mockRoot = {
      classList: {
        toggle: (cls: string, force?: boolean) => {
          if (force) classes.add(cls);
          else classes.delete(cls);
          return classes.has(cls);
        },
      },
      style: {
        colorScheme: "",
        setProperty: (k: string, v: string) => props.set(k, v),
      },
      dataset: {} as DOMStringMap,
    } as unknown as HTMLElement;

    const mode = applyAppearanceToDocument(mockRoot, DEFAULT_APPEARANCE_SETTINGS, false);
    expect(mode).toBe("light");
    expect(mockRoot.dataset.theme).toBe("light");
    expect(props.get("--font-app-ui")).toBe(GOOGLE_SANS_FONT_STACK);
    expect(props.get("--font-family-body")).toBe(GOOGLE_SANS_FONT_STACK);
    expect(props.get("--font-family-heading")).toBe(GOOGLE_SANS_FONT_STACK);
    expect(props.get("--color-background-body")).toBe("#FFFFFF");
  });
});
