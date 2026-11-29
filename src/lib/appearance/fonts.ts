export const SYSTEM_UI_FONT_STACK =
  'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';

export const GOOGLE_SANS_FONT_STACK =
  `var(--font-google-sans), "Google Sans", ${SYSTEM_UI_FONT_STACK}`;

export const CURATED_FONTS: readonly string[] = [
  "Google Sans",
  "Segoe UI",
  "Arial",
  "Verdana",
  "Tahoma",
  "Trebuchet MS",
  "Calibri",
  "Georgia",
  "Cambria",
  "Times New Roman",
  "Garamond",
  "Consolas",
  "Geist",
];

export type LocalFontLoadStatus = "idle" | "loaded" | "prompt-required" | "unsupported" | "denied";

export interface LocalFontResult {
  status: LocalFontLoadStatus;
  families: string[];
}

export function quoteFontFamily(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "";
  if (/^(['"]).*\1$/.test(trimmed)) return trimmed;
  if (/^[a-zA-Z][a-zA-Z0-9-]*$/.test(trimmed)) return trimmed;
  return `"${trimmed.replaceAll('"', "")}"`;
}

export function buildFontStack(customFamily: string, fallbackStack: string): string {
  const trimmed = customFamily.trim();
  if (!trimmed) return fallbackStack;
  const quoted = quoteFontFamily(trimmed);
  if (!quoted) return fallbackStack;
  return `${quoted}, ${fallbackStack}`;
}

export function deduplicateAndSortFonts(families: readonly string[]): string[] {
  const seen = new Map<string, string>();
  for (const raw of families) {
    const clean = raw.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.set(key, clean);
    }
  }
  return Array.from(seen.values()).sort((a, b) => a.localeCompare(b));
}

/**
 * Checks whether local computer fonts can be loaded automatically (Electron IPC)
 * or require a user-gesture prompt via Chromium's Local Font Access API.
 */
export async function loadInstalledComputerFonts(): Promise<LocalFontResult> {
  if (typeof window === "undefined") {
    return { status: "unsupported", families: [] };
  }

  if (typeof window.titleIXDesktop?.listSystemFonts === "function") {
    try {
      const families = await window.titleIXDesktop.listSystemFonts();
      return {
        status: "loaded",
        families: deduplicateAndSortFonts(families),
      };
    } catch {
      return { status: "unsupported", families: [] };
    }
  }

  const win = window as Window & {
    queryLocalFonts?: () => Promise<ReadonlyArray<{ readonly family: string }>>;
  };
  if (typeof win.queryLocalFonts === "function") {
    return { status: "prompt-required", families: [] };
  }

  return { status: "unsupported", families: [] };
}

/**
 * Must be called from a user gesture (click) in Chromium browsers.
 */
export async function requestBrowserLocalFonts(): Promise<LocalFontResult> {
  if (typeof window === "undefined") {
    return { status: "unsupported", families: [] };
  }

  if (typeof window.titleIXDesktop?.listSystemFonts === "function") {
    return loadInstalledComputerFonts();
  }

  const win = window as Window & {
    queryLocalFonts?: () => Promise<ReadonlyArray<{ readonly family: string }>>;
  };
  if (typeof win.queryLocalFonts !== "function") {
    return { status: "unsupported", families: [] };
  }

  try {
    const fonts = await win.queryLocalFonts();
    const families = deduplicateAndSortFonts(fonts.map((f) => f.family));
    return { status: "loaded", families };
  } catch {
    return { status: "denied", families: [] };
  }
}
