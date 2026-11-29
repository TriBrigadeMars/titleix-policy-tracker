import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const FONT_QUERY_TIMEOUT_MS = 4000;
const FONT_EXT_RE = /\.(ttf|otf|ttc|otc|woff2?)$/i;

let cachedFonts: string[] | null = null;

export function deduplicateFontFamilies(families: readonly string[]): string[] {
  const seen = new Map<string, string>();
  for (const raw of families) {
    const clean = raw.trim();
    if (!clean || clean.startsWith("@") || clean.startsWith(".")) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.set(key, clean);
    }
  }
  return Array.from(seen.values()).sort((a, b) => a.localeCompare(b));
}

export function parseWindowsFontOutput(stdout: string): string[] {
  if (!stdout) return [];
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return deduplicateFontFamilies(lines);
}

export function parseFcListOutput(stdout: string): string[] {
  if (!stdout) return [];
  const families: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    for (const part of line.split(",")) {
      const clean = part.trim();
      if (clean) families.push(clean);
    }
  }
  return deduplicateFontFamilies(families);
}

export function parseMacFontFiles(files: readonly string[]): string[] {
  const families: string[] = [];
  for (const file of files) {
    if (!FONT_EXT_RE.test(file)) continue;
    const base = path.basename(file, path.extname(file));
    const normalized = base.replace(/[-_](Regular|Bold|Italic|Light|Medium|SemiBold|Thin)$/i, "").trim();
    if (normalized) families.push(normalized);
  }
  return deduplicateFontFamilies(families);
}

function execFileAsync(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { timeout: FONT_QUERY_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout ?? "");
      }
    );
  });
}

/**
 * Enumerates installed OS font families safely with in-process caching.
 * Never throws; returns [] if font enumeration is unavailable.
 */
export async function listSystemFonts(
  platform: NodeJS.Platform = process.platform
): Promise<string[]> {
  if (cachedFonts !== null) {
    return cachedFonts;
  }

  try {
    let fonts: string[] = [];
    if (platform === "win32") {
      const psCommand =
        "Add-Type -AssemblyName System.Drawing; (New-Object System.Drawing.Text.InstalledFontCollection).Families | ForEach-Object { $_.Name }";
      const stdout = await execFileAsync("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        psCommand,
      ]);
      fonts = parseWindowsFontOutput(stdout);
    } else if (platform === "linux") {
      const stdout = await execFileAsync("fc-list", [":", "family"]);
      fonts = parseFcListOutput(stdout);
    } else if (platform === "darwin") {
      const dirs = [
        "/System/Library/Fonts",
        "/Library/Fonts",
        path.join(os.homedir(), "Library", "Fonts"),
      ];
      const files: string[] = [];
      for (const dir of dirs) {
        try {
          if (fs.existsSync(dir)) {
            files.push(...fs.readdirSync(dir));
          }
        } catch {
          // Ignore unreadable font directory
        }
      }
      fonts = parseMacFontFiles(files);
    }

    cachedFonts = fonts;
    return fonts;
  } catch {
    cachedFonts = [];
    return [];
  }
}

export function clearSystemFontsCacheForTest(): void {
  cachedFonts = null;
}
