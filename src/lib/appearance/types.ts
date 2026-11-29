export type ColorScheme = "system" | "light" | "dark";
export type ThemeMode = "light" | "dark";

export interface ThemeTokenSet {
  background: string;
  foreground: string;
  card: string;
  cardForeground: string;
  popover: string;
  popoverForeground: string;
  primary: string;
  primaryForeground: string;
  secondary: string;
  secondaryForeground: string;
  muted: string;
  mutedForeground: string;
  accent: string;
  accentForeground: string;
  destructive: string;
  destructiveForeground: string;
  border: string;
  input: string;
  ring: string;
}

export interface ThemeDefinition {
  id: string;
  label: string;
  description: string;
  mode: ThemeMode;
  builtIn: boolean;
  tokens: ThemeTokenSet;
}

export interface AppearanceSettings {
  version: 1;
  colorScheme: ColorScheme;
  lightThemeId: string;
  darkThemeId: string;
  customThemes: ThemeDefinition[];
  contrast: number;
  menuOpacity: number;
  appFont: string;
  paragraphFont: string;
}

export const APPEARANCE_STORAGE_KEY = "titleix:appearance:v1";

export const MIN_CONTRAST = 75;
export const MAX_CONTRAST = 150;
export const DEFAULT_CONTRAST = 100;

export const MIN_MENU_OPACITY = 60;
export const MAX_MENU_OPACITY = 100;
export const DEFAULT_MENU_OPACITY = 90;

export const DEFAULT_LIGHT_THEME_ID = "light-2026";
export const DEFAULT_DARK_THEME_ID = "dark-2026";

export const DEFAULT_APPEARANCE_SETTINGS: AppearanceSettings = {
  version: 1,
  colorScheme: "system",
  lightThemeId: DEFAULT_LIGHT_THEME_ID,
  darkThemeId: DEFAULT_DARK_THEME_ID,
  customThemes: [],
  contrast: DEFAULT_CONTRAST,
  menuOpacity: DEFAULT_MENU_OPACITY,
  appFont: "",
  paragraphFont: "",
};

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

const TOKEN_KEYS: ReadonlyArray<keyof ThemeTokenSet> = [
  "background",
  "foreground",
  "card",
  "cardForeground",
  "popover",
  "popoverForeground",
  "primary",
  "primaryForeground",
  "secondary",
  "secondaryForeground",
  "muted",
  "mutedForeground",
  "accent",
  "accentForeground",
  "destructive",
  "destructiveForeground",
  "border",
  "input",
  "ring",
];

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.round(value)));
}

function normalizeColorScheme(value: unknown): ColorScheme {
  if (value === "light" || value === "dark" || value === "system") {
    return value;
  }
  return DEFAULT_APPEARANCE_SETTINGS.colorScheme;
}

function normalizeCustomTheme(raw: unknown): ThemeDefinition | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
  const label = typeof candidate.label === "string" ? candidate.label.trim() : "";
  const mode = candidate.mode === "light" || candidate.mode === "dark" ? candidate.mode : null;
  const tokensRaw = candidate.tokens;

  if (!id || !label || !mode || !tokensRaw || typeof tokensRaw !== "object") {
    return null;
  }

  const tokensObj = tokensRaw as Record<string, unknown>;
  const normalizedTokens = {} as ThemeTokenSet;
  for (const key of TOKEN_KEYS) {
    const val = tokensObj[key];
    if (typeof val !== "string" || !HEX_COLOR_RE.test(val.trim())) {
      return null;
    }
    normalizedTokens[key] = val.trim().toUpperCase();
  }

  return {
    id: id.slice(0, 80),
    label: label.slice(0, 60),
    description:
      typeof candidate.description === "string"
        ? candidate.description.trim().slice(0, 140)
        : "Custom user theme",
    mode,
    builtIn: false,
    tokens: normalizedTokens,
  };
}

function normalizeFontName(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, 120);
}

/**
 * Normalizes untrusted persisted appearance data into a safe AppearanceSettings object.
 */
export function normalizeAppearanceSettings(raw: unknown): AppearanceSettings {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_APPEARANCE_SETTINGS, customThemes: [] };
  }

  const obj = raw as Record<string, unknown>;
  const customThemes: ThemeDefinition[] = [];
  const seenIds = new Set<string>();

  if (Array.isArray(obj.customThemes)) {
    for (const entry of obj.customThemes) {
      const parsed = normalizeCustomTheme(entry);
      if (parsed && !seenIds.has(parsed.id)) {
        seenIds.add(parsed.id);
        customThemes.push(parsed);
      }
      if (customThemes.length >= 24) break;
    }
  }

  const lightThemeId =
    typeof obj.lightThemeId === "string" && obj.lightThemeId.trim().length > 0
      ? obj.lightThemeId.trim()
      : DEFAULT_LIGHT_THEME_ID;
  const darkThemeId =
    typeof obj.darkThemeId === "string" && obj.darkThemeId.trim().length > 0
      ? obj.darkThemeId.trim()
      : DEFAULT_DARK_THEME_ID;

  return {
    version: 1,
    colorScheme: normalizeColorScheme(obj.colorScheme),
    lightThemeId,
    darkThemeId,
    customThemes,
    contrast: clampInt(obj.contrast, MIN_CONTRAST, MAX_CONTRAST, DEFAULT_CONTRAST),
    menuOpacity: clampInt(obj.menuOpacity, MIN_MENU_OPACITY, MAX_MENU_OPACITY, DEFAULT_MENU_OPACITY),
    appFont: normalizeFontName(obj.appFont),
    paragraphFont: normalizeFontName(obj.paragraphFont),
  };
}

export function areAppearanceSettingsEqual(a: AppearanceSettings, b: AppearanceSettings): boolean {
  return JSON.stringify(normalizeAppearanceSettings(a)) === JSON.stringify(normalizeAppearanceSettings(b));
}
