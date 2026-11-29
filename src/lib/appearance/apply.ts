import { buildFontStack, GOOGLE_SANS_FONT_STACK } from "./fonts";
import { hexToHslChannels, mixHexColors, resolveActiveTheme } from "./palettes";
import {
  APPEARANCE_STORAGE_KEY,
  DEFAULT_CONTRAST,
  DEFAULT_MENU_OPACITY,
  MAX_CONTRAST,
  MAX_MENU_OPACITY,
  MIN_CONTRAST,
  MIN_MENU_OPACITY,
  type AppearanceSettings,
  type ColorScheme,
  type ThemeMode,
  type ThemeTokenSet,
} from "./types";

export function resolveColorSchemeMode(scheme: ColorScheme, systemPrefersDark: boolean): ThemeMode {
  if (scheme === "light" || scheme === "dark") {
    return scheme;
  }
  return systemPrefersDark ? "dark" : "light";
}

function adjustHexForContrast(
  fgHex: string,
  bgHex: string,
  contrastPercent: number,
  isDark: boolean,
  isBorder = false
): string {
  const clamped = Math.min(MAX_CONTRAST, Math.max(MIN_CONTRAST, contrastPercent));
  if (clamped === 100) return fgHex;

  if (clamped < 100) {
    // Soften contrast slightly toward the canvas background
    const factor = (100 - clamped) / 100; // max 0.25 at 75%
    return mixHexColors(fgHex, bgHex, isBorder ? factor * 0.9 : factor * 0.65);
  }

  // Boost contrast toward pure white (dark mode) or pure black (light mode)
  const boostTarget = isDark ? "#FFFFFF" : "#000000";
  const boostFactor = ((clamped - 100) / (MAX_CONTRAST - 100)) * (isBorder ? 0.45 : 0.65);
  return mixHexColors(fgHex, boostTarget, boostFactor);
}

export function computeContrastAdjustedTokens(
  tokens: ThemeTokenSet,
  contrast: number,
  mode: ThemeMode
): ThemeTokenSet {
  const isDark = mode === "dark";
  return {
    ...tokens,
    foreground: adjustHexForContrast(tokens.foreground, tokens.background, contrast, isDark),
    cardForeground: adjustHexForContrast(tokens.cardForeground, tokens.card, contrast, isDark),
    popoverForeground: adjustHexForContrast(tokens.popoverForeground, tokens.popover, contrast, isDark),
    secondaryForeground: adjustHexForContrast(tokens.secondaryForeground, tokens.secondary, contrast, isDark),
    mutedForeground: adjustHexForContrast(tokens.mutedForeground, tokens.muted, contrast, isDark),
    accentForeground: adjustHexForContrast(tokens.accentForeground, tokens.accent, contrast, isDark),
    border: adjustHexForContrast(tokens.border, tokens.background, contrast, isDark, true),
    input: adjustHexForContrast(tokens.input, tokens.background, contrast, isDark, true),
  };
}

export function computeMenuBlurPx(menuOpacity: number): number {
  const clamped = Math.min(MAX_MENU_OPACITY, Math.max(MIN_MENU_OPACITY, menuOpacity));
  if (clamped >= 100) return 0;
  return Math.round(((100 - clamped) / (MAX_MENU_OPACITY - MIN_MENU_OPACITY)) * 12 + 4);
}

const CSS_TOKEN_MAP: ReadonlyArray<readonly [keyof ThemeTokenSet, string]> = [
  ["background", "--background"],
  ["foreground", "--foreground"],
  ["card", "--card"],
  ["cardForeground", "--card-foreground"],
  ["popover", "--popover"],
  ["popoverForeground", "--popover-foreground"],
  ["primary", "--primary"],
  ["primaryForeground", "--primary-foreground"],
  ["secondary", "--secondary"],
  ["secondaryForeground", "--secondary-foreground"],
  ["muted", "--muted"],
  ["mutedForeground", "--muted-foreground"],
  ["accent", "--accent"],
  ["accentForeground", "--accent-foreground"],
  ["destructive", "--destructive"],
  ["destructiveForeground", "--destructive-foreground"],
  ["border", "--border"],
  ["input", "--input"],
  ["ring", "--ring"],
];

export function applyAppearanceToDocument(
  root: HTMLElement,
  settings: AppearanceSettings,
  systemPrefersDark: boolean
): ThemeMode {
  const mode = resolveColorSchemeMode(settings.colorScheme, systemPrefersDark);
  const isDark = mode === "dark";

  root.classList.toggle("dark", isDark);
  root.style.colorScheme = mode;
  root.dataset.theme = mode;
  root.dataset.astryxTheme = "neutral";
  root.dataset.themeMode = mode;

  const theme = resolveActiveTheme(settings, mode);
  root.dataset.themeId = theme.id;

  const adjusted = computeContrastAdjustedTokens(theme.tokens, settings.contrast, mode);
  for (const [tokenKey, cssVar] of CSS_TOKEN_MAP) {
    root.style.setProperty(cssVar, hexToHslChannels(adjusted[tokenKey]));
  }

  // Sync Astryx CSS custom properties with the active palette & contrast
  root.style.setProperty("--color-background-body", adjusted.background);
  root.style.setProperty("--color-background-surface", adjusted.card);
  root.style.setProperty("--color-background-card", adjusted.card);
  root.style.setProperty("--color-background-popover", adjusted.popover);
  root.style.setProperty("--color-background-muted", adjusted.muted);
  root.style.setProperty("--color-text-primary", adjusted.foreground);
  root.style.setProperty("--color-text-secondary", adjusted.mutedForeground);
  root.style.setProperty("--color-accent", adjusted.primary);
  root.style.setProperty("--color-on-accent", adjusted.primaryForeground);
  root.style.setProperty("--color-text-accent", adjusted.primary);
  root.style.setProperty("--color-icon-accent", adjusted.primary);
  root.style.setProperty("--color-icon-primary", adjusted.foreground);
  root.style.setProperty("--color-icon-secondary", adjusted.mutedForeground);
  root.style.setProperty("--color-border", adjusted.border);
  root.style.setProperty("--color-border-emphasized", adjusted.input);

  const contrast = Math.min(MAX_CONTRAST, Math.max(MIN_CONTRAST, settings.contrast || DEFAULT_CONTRAST));
  root.style.setProperty("--appearance-contrast", `${contrast}%`);
  root.style.setProperty("--appearance-contrast-base", `${Math.min(contrast, 100)}%`);
  root.style.setProperty("--appearance-contrast-boost", `${Math.max(contrast - 100, 0)}%`);

  const opacity = Math.min(MAX_MENU_OPACITY, Math.max(MIN_MENU_OPACITY, settings.menuOpacity || DEFAULT_MENU_OPACITY));
  root.style.setProperty("--menu-opacity", `${opacity}%`);
  root.style.setProperty("--menu-blur", `${computeMenuBlurPx(opacity)}px`);

  const appFontStack = buildFontStack(settings.appFont, GOOGLE_SANS_FONT_STACK);
  root.style.setProperty("--font-app-ui", appFontStack);
  root.style.setProperty("--font-family-body", appFontStack);
  root.style.setProperty("--font-family-heading", appFontStack);
  root.style.setProperty(
    "--font-family-code",
    'var(--font-google-sans-code), ui-monospace, Consolas, monospace'
  );

  const paragraphFontStack = settings.paragraphFont.trim()
    ? buildFontStack(settings.paragraphFont, "var(--font-app-ui)")
    : "var(--font-app-ui)";
  root.style.setProperty("--font-paragraph", paragraphFontStack);

  return mode;
}

/**
 * Compact zero-flicker boot script executed synchronously in <head> before first paint.
 * Sets dark class, colorScheme, Astryx theme attributes, opacity, and font variables from localStorage.
 */
export function buildBootInitScript(): string {
  return `(function(){try{var raw=localStorage.getItem(${JSON.stringify(APPEARANCE_STORAGE_KEY)});var s=raw?JSON.parse(raw):null;var scheme=(s&&s.colorScheme)||"system";var prefersDark=window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches;var isDark=scheme==="dark"||(scheme==="system"&&prefersDark);var mode=isDark?"dark":"light";var root=document.documentElement;root.classList.toggle("dark",isDark);root.style.colorScheme=mode;root.dataset.theme=mode;root.dataset.astryxTheme="neutral";if(s&&typeof s.menuOpacity==="number"){var op=Math.min(100,Math.max(60,Math.round(s.menuOpacity)));root.style.setProperty("--menu-opacity",op+"%");root.style.setProperty("--menu-blur",(op>=100?0:Math.round(((100-op)/40)*12+4))+"px");}if(s&&typeof s.appFont==="string"&&s.appFont.trim()){var f=s.appFont.trim().replace(/"/g,"");var stack='"'+f+'", '+${JSON.stringify(GOOGLE_SANS_FONT_STACK)};root.style.setProperty("--font-app-ui",stack);root.style.setProperty("--font-family-body",stack);root.style.setProperty("--font-family-heading",stack);}if(s&&typeof s.paragraphFont==="string"&&s.paragraphFont.trim()){var pf=s.paragraphFont.trim().replace(/"/g,"");root.style.setProperty("--font-paragraph",'"'+pf+'", var(--font-app-ui)');}}catch(e){}})();`;
}
