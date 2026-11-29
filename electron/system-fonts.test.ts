import { describe, expect, it } from "vitest";
import {
  deduplicateFontFamilies,
  parseFcListOutput,
  parseMacFontFiles,
  parseWindowsFontOutput,
} from "./system-fonts";

describe("electron system-fonts parsers", () => {
  it("deduplicates, filters hidden fonts, and sorts alphabetically", () => {
    const result = deduplicateFontFamilies([
      "Segoe UI",
      "arial",
      "Arial",
      "@MS Gothic",
      ".SF NS",
      "  Calibri  ",
      "",
    ]);
    expect(result).toEqual(["arial", "Calibri", "Segoe UI"]);
  });

  it("parses Windows InstalledFontCollection output", () => {
    const out = "Segoe UI\r\nArial\r\nTimes New Roman\r\nArial\r\n";
    expect(parseWindowsFontOutput(out)).toEqual([
      "Arial",
      "Segoe UI",
      "Times New Roman",
    ]);
  });

  it("parses Linux fc-list comma-separated family output", () => {
    const out = "DejaVu Sans,DejaVu Sans Condensed\nLiberation Serif\nDejaVu Sans\n";
    expect(parseFcListOutput(out)).toEqual([
      "DejaVu Sans",
      "DejaVu Sans Condensed",
      "Liberation Serif",
    ]);
  });

  it("parses macOS font filenames and strips style suffixes", () => {
    const files = ["Helvetica.ttc", "Georgia-Bold.ttf", "Menlo-Regular.ttf", ".DS_Store"];
    expect(parseMacFontFiles(files)).toEqual(["Georgia", "Helvetica", "Menlo"]);
  });
});
