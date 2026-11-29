import {
  DEFAULT_DARK_THEME_ID,
  DEFAULT_LIGHT_THEME_ID,
  type AppearanceSettings,
  type ThemeDefinition,
  type ThemeMode,
  type ThemeTokenSet,
} from "./types";

export const BUILTIN_THEMES: readonly ThemeDefinition[] = [
  {
    id: "dark-2026",
    label: "Dark 2026",
    description: "VS Code Dark 2026 modern slate charcoal with crisp oceanic blue accents.",
    mode: "dark",
    builtIn: true,
    tokens: {
      background: "#121314",
      foreground: "#D8DADB",
      card: "#191A1B",
      cardForeground: "#D8DADB",
      popover: "#202122",
      popoverForeground: "#D8DADB",
      primary: "#297AA0",
      primaryForeground: "#FFFFFF",
      secondary: "#242627",
      secondaryForeground: "#D8DADB",
      muted: "#1F2022",
      mutedForeground: "#9A9C9E",
      accent: "#26333A",
      accentForeground: "#E8ECEE",
      destructive: "#D94A38",
      destructiveForeground: "#FFFFFF",
      border: "#343638",
      input: "#424547",
      ring: "#3994BC",
    },
  },
  {
    id: "light-2026",
    label: "Light 2026",
    description: "VS Code Light 2026 crisp white canvas with cool slate surfaces and royal blue.",
    mode: "light",
    builtIn: true,
    tokens: {
      background: "#FFFFFF",
      foreground: "#202020",
      card: "#FAFAFD",
      cardForeground: "#202020",
      popover: "#FAFAFD",
      popoverForeground: "#202020",
      primary: "#0069CC",
      primaryForeground: "#FFFFFF",
      secondary: "#EAEAEA",
      secondaryForeground: "#202020",
      muted: "#F2F3F5",
      mutedForeground: "#595959",
      accent: "#E6F0FA",
      accentForeground: "#102A43",
      destructive: "#AD0707",
      destructiveForeground: "#FFFFFF",
      border: "#C9CCD1",
      input: "#8E939B",
      ring: "#0069CC",
    },
  },
  {
    id: "solarized-dark",
    label: "Solarized Dark",
    description: "Precision-engineered deep teal-navy Solarized dark palette.",
    mode: "dark",
    builtIn: true,
    tokens: {
      background: "#002B36",
      foreground: "#A3B1B1",
      card: "#00212B",
      cardForeground: "#A3B1B1",
      popover: "#073642",
      popoverForeground: "#B2C0C0",
      primary: "#2AA198",
      primaryForeground: "#00212B",
      secondary: "#073642",
      secondaryForeground: "#A3B1B1",
      muted: "#05303B",
      mutedForeground: "#839496",
      accent: "#0A4656",
      accentForeground: "#DCE6E6",
      destructive: "#DC322F",
      destructiveForeground: "#FDF6E3",
      border: "#255866",
      input: "#336B7A",
      ring: "#2AA198",
    },
  },
  {
    id: "solarized-light",
    label: "Solarized Light",
    description: "Warm cream Solarized light palette tuned for extended legal reading.",
    mode: "light",
    builtIn: true,
    tokens: {
      background: "#FDF6E3",
      foreground: "#475B62",
      card: "#EEE8D5",
      cardForeground: "#475B62",
      popover: "#F6EFDC",
      popoverForeground: "#475B62",
      primary: "#7A6B26",
      primaryForeground: "#FFFFFF",
      secondary: "#E5DEC9",
      secondaryForeground: "#475B62",
      muted: "#EAE3CF",
      mutedForeground: "#586E75",
      accent: "#DFCA88",
      accentForeground: "#3B4C52",
      destructive: "#C62B28",
      destructiveForeground: "#FFFFFF",
      border: "#B8B098",
      input: "#8F8772",
      ring: "#8A7624",
    },
  },
  {
    id: "dark-modern",
    label: "Dark Modern",
    description: "Classic VS Code Dark Modern neutral surfaces with Microsoft Fluent blue.",
    mode: "dark",
    builtIn: true,
    tokens: {
      background: "#1F1F1F",
      foreground: "#D4D4D4",
      card: "#181818",
      cardForeground: "#D4D4D4",
      popover: "#252526",
      popoverForeground: "#D4D4D4",
      primary: "#0078D4",
      primaryForeground: "#FFFFFF",
      secondary: "#2D2D2D",
      secondaryForeground: "#D4D4D4",
      muted: "#262626",
      mutedForeground: "#9D9D9D",
      accent: "#2A3A4A",
      accentForeground: "#F0F6FC",
      destructive: "#D93832",
      destructiveForeground: "#FFFFFF",
      border: "#3B3B3B",
      input: "#4F4F4F",
      ring: "#3794FF",
    },
  },
  {
    id: "quiet-light",
    label: "Quiet Light",
    description: "Soft VS Code Quiet Light neutral gray canvas with muted violet accents.",
    mode: "light",
    builtIn: true,
    tokens: {
      background: "#F5F5F5",
      foreground: "#333333",
      card: "#FFFFFF",
      cardForeground: "#333333",
      popover: "#F2F2F2",
      popoverForeground: "#333333",
      primary: "#705697",
      primaryForeground: "#FFFFFF",
      secondary: "#EDEDF5",
      secondaryForeground: "#333333",
      muted: "#EAEAF0",
      mutedForeground: "#595966",
      accent: "#E3DCF0",
      accentForeground: "#2E1F47",
      destructive: "#B82924",
      destructiveForeground: "#FFFFFF",
      border: "#C7C3D4",
      input: "#8E88A3",
      ring: "#705697",
    },
  },
];

export function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
    return [0, 0, 0];
  }
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

export function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (n: number) => Math.min(255, Math.max(0, Math.round(n)));
  return (
    "#" +
    [clamp(r), clamp(g), clamp(b)]
      .map((c) => c.toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase()
  );
}

/**
 * Linearly mixes two #RRGGBB hex colors. weightB=0 returns hexA, weightB=1 returns hexB.
 */
export function mixHexColors(hexA: string, hexB: string, weightB: number): string {
  const t = Math.min(1, Math.max(0, weightB));
  const [r1, g1, b1] = parseHexRgb(hexA);
  const [r2, g2, b2] = parseHexRgb(hexB);
  return rgbToHex(r1 + (r2 - r1) * t, g1 + (g2 - g1) * t, b1 + (b2 - b1) * t);
}

/**
 * Converts #RRGGBB hex to Tailwind-compatible HSL channel string "H S% L%".
 */
export function hexToHslChannels(hex: string): string {
  const [r8, g8, b8] = parseHexRgb(hex);
  const r = r8 / 255;
  const g = g8 / 255;
  const b = b8 / 255;

  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;

  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r:
        h = (g - b) / d + (g < b ? 6 : 0);
        break;
      case g:
        h = (b - r) / d + 2;
        break;
      case b:
        h = (r - g) / d + 4;
        break;
    }
    h /= 6;
  }

  return `${Math.round(h * 360)} ${Math.round(s * 1000) / 10}% ${Math.round(l * 1000) / 10}%`;
}

export function relativeLuminance(hex: string): number {
  const [r8, g8, b8] = parseHexRgb(hex);
  const toLinear = (c8: number) => {
    const c = c8 / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(r8) + 0.7152 * toLinear(g8) + 0.0722 * toLinear(b8);
}

export function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

export function wcagRating(ratio: number): "AAA" | "AA" | "Fail" {
  if (ratio >= 7) return "AAA";
  if (ratio >= 4.5) return "AA";
  return "Fail";
}

/**
 * Generates a full ThemeTokenSet from 4-5 intuitive seed colors.
 */
export function deriveThemeTokensFromSeeds(input: {
  mode: ThemeMode;
  background: string;
  surface: string;
  primary: string;
  foreground: string;
  border?: string;
}): ThemeTokenSet {
  const { mode, background, surface, primary, foreground } = input;
  const isDark = mode === "dark";

  const whiteRatio = contrastRatio("#FFFFFF", primary);
  const darkRatio = contrastRatio("#111111", primary);
  const primaryForeground = whiteRatio >= darkRatio ? "#FFFFFF" : "#111111";

  const mutedForeground = mixHexColors(foreground, background, 0.34);
  const secondary = mixHexColors(surface, foreground, isDark ? 0.09 : 0.06);
  const muted = mixHexColors(background, foreground, isDark ? 0.07 : 0.05);
  const accent = mixHexColors(background, primary, isDark ? 0.22 : 0.14);
  const accentForeground = foreground;
  const border = input.border ?? mixHexColors(background, foreground, isDark ? 0.22 : 0.2);
  const borderInput = mixHexColors(background, foreground, isDark ? 0.28 : 0.34);
  const destructive = isDark ? "#D94A38" : "#B82924";

  return {
    background: background.toUpperCase(),
    foreground: foreground.toUpperCase(),
    card: surface.toUpperCase(),
    cardForeground: foreground.toUpperCase(),
    popover: surface.toUpperCase(),
    popoverForeground: foreground.toUpperCase(),
    primary: primary.toUpperCase(),
    primaryForeground,
    secondary,
    secondaryForeground: foreground.toUpperCase(),
    muted,
    mutedForeground,
    accent,
    accentForeground,
    destructive,
    destructiveForeground: "#FFFFFF",
    border,
    input: borderInput,
    ring: primary.toUpperCase(),
  };
}

export function getAllThemes(customThemes: readonly ThemeDefinition[]): ThemeDefinition[] {
  return [...BUILTIN_THEMES, ...customThemes];
}

export function resolveActiveTheme(
  settings: Pick<AppearanceSettings, "lightThemeId" | "darkThemeId" | "customThemes">,
  resolvedMode: ThemeMode
): ThemeDefinition {
  const all = getAllThemes(settings.customThemes);
  const targetId = resolvedMode === "dark" ? settings.darkThemeId : settings.lightThemeId;
  const exact = all.find((t) => t.id === targetId && t.mode === resolvedMode);
  if (exact) return exact;

  const fallbackId = resolvedMode === "dark" ? DEFAULT_DARK_THEME_ID : DEFAULT_LIGHT_THEME_ID;
  return (
    all.find((t) => t.id === fallbackId) ??
    BUILTIN_THEMES.find((t) => t.mode === resolvedMode) ??
    BUILTIN_THEMES[0]
  );
}
