import * as crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { strFromU8, unzipSync } from "fflate";
import {
  escapeBibtex,
  formatBibtex,
  formatBluebook,
  formatCslJson,
  type CitationInput,
} from "./citations";
import {
  buildResearchPacketZip,
  csvCell,
  sanitizeFilename,
  type ZipExportEntry,
} from "./export-zip";

const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");

const rule: CitationInput = {
  id: "doc_rule",
  title: "Nondiscrimination on the Basis of Sex in Education Programs",
  kind: "REGULATION",
  citation: "89 Fed. Reg. 33474",
  source: "Federal Register",
  sourceUrl: "https://www.federalregister.gov/d/2024-07915",
  publishedAt: "2024-04-29T00:00:00Z",
  retrievedAt: new Date("2026-12-03T15:00:00Z"),
};

describe("citations", () => {
  it("formats a Bluebook-style internet citation", () => {
    expect(formatBluebook(rule)).toBe(
      "Nondiscrimination on the Basis of Sex in Education Programs, 89 Fed. Reg. 33474 " +
        "(Federal Register Apr. 29, 2024), https://www.federalregister.gov/d/2024-07915 " +
        "(last visited Dec. 3, 2026)."
    );
    expect(formatBluebook({ id: "x", title: "  Bare  ", kind: "OTHER" })).toBe("Bare.");
    expect(formatBluebook({ id: "x", title: "S", kind: "OTHER", publishedAt: "2020-09-15" })).toBe("S (Sept. 15, 2020).");
  });

  it("formats BibTeX with escaped fields", () => {
    const bib = formatBibtex({ ...rule, title: "Title IX & 100% {compliance}_x" });
    expect(bib.startsWith("@misc{vault-doc_rule,\n")).toBe(true);
    expect(bib).toContain("title = {{Title IX \\& 100\\% \\{compliance\\}\\_x}}");
    expect(bib).toContain("year = {2024}");
    expect(bib).toContain("urldate = {2026-12-03}");
    expect(bib).toContain("url = {https://www.federalregister.gov/d/2024-07915}");
    expect(bib.trim().endsWith("}")).toBe(true);
    // Braces stay balanced so a hostile title cannot inject fields.
    const hostile = formatBibtex({ id: "e", title: "x}, note = {pwned", kind: "REPORT", source: "GAO" });
    expect(hostile.startsWith("@techreport{")).toBe(true);
    expect(hostile).toContain("institution = {GAO}");
    let depth = 0;
    for (const ch of hostile.replace(/\\[{}]/g, "")) {
      if (ch === "{") depth++;
      if (ch === "}") depth--;
      expect(depth).toBeGreaterThanOrEqual(0);
    }
    expect(depth).toBe(0);
    expect(escapeBibtex("a\\b~c^")).toBe("a\\textbackslash{}b\\textasciitilde{}c\\textasciicircum{}");
  });

  it("formats CSL-JSON", () => {
    expect(formatCslJson(rule)).toEqual({
      id: "doc_rule",
      type: "regulation",
      title: "Nondiscrimination on the Basis of Sex in Education Programs",
      publisher: "Federal Register",
      URL: "https://www.federalregister.gov/d/2024-07915",
      issued: { "date-parts": [[2024, 4, 29]] },
      accessed: { "date-parts": [[2026, 12, 3]] },
      note: "89 Fed. Reg. 33474",
      number: "89 Fed. Reg. 33474",
    });
    expect(formatCslJson({ id: "b", title: "HB 1", kind: "BILL_TEXT" }).type).toBe("bill");
    expect(formatCslJson({ id: "c", title: "Case", kind: "COURT_FILING" }).type).toBe("legal_case");
    expect(formatCslJson({ id: "d", title: "?", kind: "WEIRD" }).type).toBe("document");
  });
});

describe("export helpers", () => {
  it("sanitizes filenames to one safe segment", () => {
    expect(sanitizeFilename("../../etc/passwd")).toBe("passwd");
    expect(sanitizeFilename("..\\..\\Windows\\win.ini")).toBe("win.ini");
    expect(sanitizeFilename("CON.pdf")).toBe("_CON.pdf");
    expect(sanitizeFilename('a<b>:c"d|e?f*g\u0000.pdf')).toBe("a_b__c_d_e_f_g_.pdf");
    expect(sanitizeFilename("...hidden")).toBe("hidden");
    expect(sanitizeFilename("")).toBe("document");
    expect(sanitizeFilename("..")).toBe("document");
    expect(sanitizeFilename("x".repeat(500) + ".pdf").length).toBeLessThanOrEqual(120);
    expect(sanitizeFilename("/etc/passwd")).toBe("passwd");
    expect(sanitizeFilename("NUL")).toBe("_NUL");
    expect(sanitizeFilename("COM1")).toBe("_COM1");
    expect(sanitizeFilename("LPT9.txt")).toBe("_LPT9.txt");
    expect(sanitizeFilename("foo\\..\\..\\bar.pdf")).toBe("bar.pdf");
    // Windows resolves device names up to the FIRST dot, not just the last.
    expect(sanitizeFilename("CON.tar.gz")).toBe("_CON.tar.gz");
    expect(sanitizeFilename("NUL.a.b")).toBe("_NUL.a.b");
    expect(sanitizeFilename("aux.pdf.txt")).toBe("_aux.pdf.txt");
    // And still when there is no extension at all.
    expect(sanitizeFilename("com3")).toBe("_com3");
  });

  it("neutralises CSV formula injection", () => {
    expect(csvCell("=HYPERLINK(\"http://evil\")")).toBe("\"'=HYPERLINK(\"\"http://evil\"\")\"");
    expect(csvCell("+1")).toBe("\"'+1\"");
    expect(csvCell("-1")).toBe("\"'-1\"");
    expect(csvCell("@SUM(A1)")).toBe("\"'@SUM(A1)\"");
    expect(csvCell("plain")).toBe("\"plain\"");
    expect(csvCell(null)).toBe("\"\"");
    expect(csvCell(3)).toBe("\"3\"");
    expect(csvCell(" =cmd|' /C calc'")).toBe("\"' =cmd|' /C calc'\"");
    expect(csvCell("\t-1")).toBe("\"'\t-1\"");
    expect(csvCell("\r@SUM(A1)")).toBe("\"'\r@SUM(A1)\"");
    expect(csvCell("  +1")).toBe("\"'  +1\"");
    expect(csvCell("|cmd")).toBe("\"'|cmd\"");
  });
});

describe("buildResearchPacketZip", () => {
  const pdf = Buffer.from("%PDF-1.4 fake rule");
  const html = Buffer.from("<p>guidance</p>");
  const entries: ZipExportEntry[] = [
    { document: rule, versionNumber: 2, sha256: sha(pdf), filename: "../rule.pdf", content: pdf },
    {
      document: { id: "doc_g", title: "=cmd|' /C calc'!A0", kind: "GUIDANCE" },
      versionNumber: 1,
      sha256: sha(html),
      filename: "rule.pdf",
      content: html,
    },
  ];

  it("round-trips through unzipSync with manifests, citations and checksums", () => {
    const zip = buildResearchPacketZip(entries, { generatedAt: new Date("2026-12-03T00:00:00Z") });
    const files = unzipSync(zip);
    expect(Object.keys(files).sort()).toEqual([
      "SHA256SUMS",
      "citations.bib",
      "citations.csl.json",
      "files/rule-2.pdf",
      "files/rule.pdf",
      "manifest.csv",
      "manifest.json",
    ]);
    expect(Buffer.from(files["files/rule.pdf"]).equals(pdf)).toBe(true);
    expect(Buffer.from(files["files/rule-2.pdf"]).equals(html)).toBe(true);

    const manifest = JSON.parse(strFromU8(files["manifest.json"]));
    expect(manifest.generatedAt).toBe("2026-12-03T00:00:00.000Z");
    expect(manifest.documentCount).toBe(2);
    expect(manifest.documents[0]).toMatchObject({
      documentId: "doc_rule",
      versionNumber: 2,
      sha256: sha(pdf),
      sizeBytes: pdf.byteLength,
      path: "files/rule.pdf",
      publishedAt: "2024-04-29T00:00:00.000Z",
    });

    const csv = strFromU8(files["manifest.csv"]).split("\r\n");
    expect(csv[0]).toContain('"documentId","title"');
    expect(csv[2]).toContain(`"'=cmd|' /C calc'!A0"`);

    const bib = strFromU8(files["citations.bib"]);
    expect(bib).toContain("@misc{vault-doc_rule,");
    expect(bib).toContain("@misc{vault-doc_g,");
    const csl = JSON.parse(strFromU8(files["citations.csl.json"]));
    expect(csl.map((c: { id: string }) => c.id)).toEqual(["doc_rule", "doc_g"]);

    const sums = strFromU8(files.SHA256SUMS).trim().split("\n");
    expect(sums).toHaveLength(6);
    for (const line of sums) {
      const [digest, name] = line.split("  ");
      expect(sha(Buffer.from(files[name]))).toBe(digest);
    }
  });

  it("uniquifies 3+ duplicate filenames case-insensitively, preserving extensions", () => {
    const mk = (filename: string, content: Buffer): ZipExportEntry => ({
      document: { id: `doc_${filename.length}`, title: "t", kind: "OTHER" },
      versionNumber: 1,
      sha256: sha(content),
      filename,
      content,
    });
    const zip = buildResearchPacketZip([
      mk("Rule.pdf", Buffer.from("a")),
      mk("rule.PDF", Buffer.from("b")),
      mk("RULE.pdf", Buffer.from("c")),
      mk("rule.pdf", Buffer.from("d")),
    ]);
    const names = Object.keys(unzipSync(zip))
      .filter((k) => k.startsWith("files/"))
      .sort();
    // Case-insensitive collisions get -2/-3/-4 suffixes, extension intact.
    expect(names).toEqual([
      "files/RULE-3.pdf",
      "files/Rule.pdf",
      "files/rule-2.PDF",
      "files/rule-4.pdf",
    ]);
  });

  it("refuses content whose hash does not match the recorded version", () => {
    expect(() =>
      buildResearchPacketZip([{ ...entries[0], sha256: "0".repeat(64) }])
    ).toThrow(/does not match/);
  });

  it("produces a valid empty packet", () => {
    const files = unzipSync(buildResearchPacketZip([]));
    expect(JSON.parse(strFromU8(files["manifest.json"])).documents).toEqual([]);
    expect(Object.keys(files)).toContain("SHA256SUMS");
  });
});
