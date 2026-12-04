import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/library",
}));

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DataImportWizard,
  IMPORT_ACCEPT,
  MAX_IMPORT_BYTES,
  OverlayStep,
  ValidationPreview,
  allowedImportVisibilities,
  buildColumnMapping,
  canContinueFromMapping,
  datasetOverlayHrefs,
  errorMessage,
  errorsCsvHref,
  importCommitBody,
  importFileError,
  importFileSizeError,
  importPreviewBody,
  isHttpsImportUrl,
  normalizeCreateResponse,
  normalizeDetection,
  normalizePreviewResponse,
  readJson,
  remoteImportMode,
  requiresGeoDisambiguation,
  resolvedGeoKind,
  zeroPadRecoverySuffix,
  type ImportDetection,
  type ImportPreviewSummary,
} from "./data-import-wizard";
import { LibraryShell } from "./library-shell";

function detection(overrides: Partial<ImportDetection> = {}): ImportDetection {
  return {
    geoKind: "COUNTY",
    geoColumn: "fips",
    billColumn: null,
    zeroPadRecoveries: 0,
    needsDisambiguation: false,
    candidates: [],
    note: null,
    ...overrides,
  };
}

describe("DataImportWizard step 1", () => {
  it("renders the upload/connect form and marks only the first step current", () => {
    const html = renderToStaticMarkup(createElement(DataImportWizard, { userRole: "READER" }));

    expect(html).toContain("Pipe In Data");
    expect(html).toContain("Upload / Connect");
    expect(html).toContain("Auto-Detect &amp; Map");
    expect(html.match(/aria-current="step"/g)).toHaveLength(1);
    expect(html).toContain('accept="' + IMPORT_ACCEPT + '"');
    expect(html).toContain('name="dataset-name"');
    expect(html).toContain("Maximum 25 MB.");
  });

  it("only offers PRIVATE visibility to a READER", () => {
    const html = renderToStaticMarkup(createElement(DataImportWizard, { userRole: "READER" }));
    expect(html).toContain('value="PRIVATE"');
    expect(html).not.toContain('value="INTERNAL"');
    expect(html).not.toContain('value="PUBLIC"');
  });

  it("lets EDITOR pick PRIVATE/INTERNAL and notes that PUBLIC needs ADMIN approval", () => {
    const html = renderToStaticMarkup(createElement(DataImportWizard, { userRole: "EDITOR" }));
    expect(html).toContain('value="INTERNAL"');
    expect(html).not.toContain('value="PUBLIC"');
    expect(html).toContain("requires ADMIN approval");
  });

  it("lets ADMIN pick PUBLIC", () => {
    const html = renderToStaticMarkup(createElement(DataImportWizard, { userRole: "ADMIN" }));
    expect(html).toContain('value="PUBLIC"');
    expect(html).toContain("Public datasets stay hidden until an ADMIN approves them.");
  });

  it("maps roles to allowed dataset visibilities", () => {
    expect(allowedImportVisibilities("READER")).toEqual(["PRIVATE"]);
    expect(allowedImportVisibilities("EDITOR")).toEqual(["PRIVATE", "INTERNAL"]);
    expect(allowedImportVisibilities("ADMIN")).toEqual(["PRIVATE", "INTERNAL", "PUBLIC"]);
  });

  it("requires https:// URLs for remote sources", () => {
    expect(isHttpsImportUrl("https://example.gov/data.csv")).toBe(true);
    expect(isHttpsImportUrl("http://example.gov/data.csv")).toBe(false);
    expect(isHttpsImportUrl("javascript:alert(1)")).toBe(false);
  });
});

describe("County FIPS vs ZCTA disambiguation gating", () => {
  const ambiguous = detection({
    needsDisambiguation: true,
    candidates: ["COUNTY", "ZCTA"],
  });

  it("forces a choice only when the server flags an ambiguity", () => {
    expect(requiresGeoDisambiguation(ambiguous)).toBe(true);
    expect(requiresGeoDisambiguation(detection())).toBe(false);
    expect(requiresGeoDisambiguation(null)).toBe(false);
  });

  it("disables preview until County FIPS or ZCTA is chosen", () => {
    expect(canContinueFromMapping(ambiguous, null)).toBe(false);
    expect(canContinueFromMapping(ambiguous, "COUNTY")).toBe(true);
    expect(canContinueFromMapping(ambiguous, "ZCTA")).toBe(true);
  });

  it("lets unambiguous detections continue without a choice", () => {
    expect(canContinueFromMapping(detection(), null)).toBe(true);
    expect(canContinueFromMapping(null, "COUNTY")).toBe(false);
  });

  it("carries the confirmed choice into the preview column mapping", () => {
    const fields = [
      { name: "code", label: "code", dataType: "string" as const, isGeoKey: true, isMetric: false },
      { name: "score", label: "Score", dataType: "number" as const, isGeoKey: false, isMetric: false },
    ];
    expect(buildColumnMapping(fields, ambiguous, "ZCTA")).toEqual({
      fields: { code: "code", score: "Score" },
      geo: { column: "fips", kind: "ZCTA" },
      metrics: ["score"],
      labels: ["code"],
    });
    expect(buildColumnMapping(fields, detection({ geoColumn: null }), null).geo).toBeNull();
  });

  it("sends the chosen geoKind in both preview mapping and commit body", () => {
    const fields = [
      { name: "fips", label: "FIPS", dataType: "string" as const, isGeoKey: true, isMetric: false },
    ];
    expect(resolvedGeoKind(ambiguous, null)).toBeNull();
    expect(resolvedGeoKind(ambiguous, "COUNTY")).toBe("COUNTY");
    expect(importPreviewBody(fields, ambiguous, "ZCTA")).toEqual({
      mapping: {
        fields: { fips: "FIPS" },
        geo: { column: "fips", kind: "ZCTA" },
        metrics: [],
        labels: ["fips"],
      },
    });
    expect(importCommitBody(fields, ambiguous, "ZCTA")).toEqual({
      geoKind: "ZCTA",
      mapping: {
        fields: { fips: "FIPS" },
        geo: { column: "fips", kind: "ZCTA" },
        metrics: [],
        labels: ["fips"],
      },
    });
  });
});

describe("client-side 25 MB validation", () => {
  it("mirrors the server cap and rejects oversized files before upload", () => {
    expect(MAX_IMPORT_BYTES).toBe(25 * 1024 * 1024);
    expect(importFileSizeError(null)).toBeNull();

    const fine = new File(["a,b\n1,2\n"], "rows.csv", { type: "text/csv" });
    expect(importFileSizeError(fine)).toBeNull();

    const big = { name: "big.csv", size: MAX_IMPORT_BYTES + 1 } as File;
    const message = importFileSizeError(big);
    expect(message).toContain("big.csv");
    expect(message).toContain("25 MB");
  });

  it("rejects unsupported extensions and accepts datapackage.json", () => {
    const image = { name: "photo.png", size: 10 } as File;
    expect(importFileError(image)).toContain("not a supported dataset file");
    expect(importFileError({ name: "datapackage.json", size: 10 } as File)).toBeNull();
    expect(importFileError({ name: "census.geojson", size: 10 } as File)).toBeNull();
  });
});

describe("preview diff", () => {
  const summary: ImportPreviewSummary = {
    rowCount: 4,
    validCount: 3,
    insertCount: 2,
    replaceCount: 1,
    rejectedCount: 1,
    columns: ["fips", "metric"],
    sampleRows: [{ fips: "08001", metric: 12 }],
    hasErrorsCsv: true,
  };

  it("shows counts and a prominent errors.csv download when rows are rejected", () => {
    const html = renderToStaticMarkup(
      createElement(ValidationPreview, { summary, importId: "imp 1" })
    );
    expect(html).toContain("Total rows");
    expect(html).toContain("New inserts");
    expect(html).toContain("Download errors.csv");
    expect(html).toContain('href="/api/imports/imp%201/errors"');
    expect(errorsCsvHref("imp_1")).toBe("/api/imports/imp_1/errors");
  });

  it("escapes hostile sample values instead of injecting markup", () => {
    const hostile = normalizePreviewResponse({
      rowCount: 1,
      rejectedCount: 0,
      sampleRows: [{ fips: '<img src=x onerror="alert(1)">' }],
    });
    const html = renderToStaticMarkup(
      createElement(ValidationPreview, { summary: hostile, importId: "imp_1" })
    );
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x");
    expect(html).not.toContain("Download errors.csv");
  });

  it("reads counts from several envelope shapes", () => {
    expect(
      normalizePreviewResponse({
        preview: {
          totalRows: 10,
          rejected: 2,
          insertedCount: 6,
          replacedCount: 2,
          rows: [{ a: 1 }],
        },
      })
    ).toMatchObject({
      rowCount: 10,
      validCount: 8,
      insertCount: 6,
      replaceCount: 2,
      rejectedCount: 2,
      columns: ["a"],
    });
  });
});

describe("step 5 overlay links", () => {
  it("builds user-scoped map and matrix hrefs", () => {
    expect(datasetOverlayHrefs("ds_1")).toEqual({
      map: "/heatmap?l=user:ds_1",
      matrix: "/?l=user:ds_1",
    });
    expect(datasetOverlayHrefs("ds 1&x=y")).toEqual({
      map: "/heatmap?l=user:ds%201%26x%3Dy",
      matrix: "/?l=user:ds%201%26x%3Dy",
    });
  });

  it("renders the committed count, dataset id and both overlay links", () => {
    const html = renderToStaticMarkup(
      createElement(OverlayStep, {
        summary: { importId: "imp_1", datasetId: "ds_1", committedCount: 42 },
      })
    );
    expect(html).toContain("42");
    expect(html).toContain("ds_1");
    expect(html).toContain("Open on Map");
    expect(html).toContain('href="/heatmap?l=user:ds_1"');
    expect(html).toContain("View in Matrix");
    expect(html).toContain('href="/?l=user:ds_1"');
  });
});

describe("create response normalization", () => {
  it("accepts flat and nested envelopes and keeps the detection", () => {
    expect(
      normalizeCreateResponse({
        import: { id: "imp_1", datasetId: "ds_1" },
        dataset: { id: "ds_1", name: "Survey", fields: ["fips", "score"] },
        detection: { geoKind: "COUNTY", geoColumn: "fips", candidates: ["COUNTY", "ZCTA"] },
      })
    ).toMatchObject({
      importId: "imp_1",
      datasetId: "ds_1",
      datasetName: "Survey",
      detection: { geoKind: "COUNTY", geoColumn: "fips", needsDisambiguation: true },
    });
    expect(normalizeCreateResponse({ id: "imp_2" })?.importId).toBe("imp_2");
    expect(normalizeCreateResponse({ nothing: true })).toBeNull();
  });

  it("reads the route's real create response (headers + detection.kind/column)", () => {
    const session = normalizeCreateResponse({
      datasetId: "ds_9",
      importId: "imp_9",
      sourceKind: "FILE",
      visibility: "PRIVATE",
      headers: ["fips", "score"],
      rowCount: 3,
      detection: { kind: "COUNTY", column: "fips", needsDisambiguation: false, candidates: [] },
      notice: "A PUBLIC dataset needs admin approval, so this one was saved as INTERNAL.",
    });
    expect(session).toMatchObject({
      importId: "imp_9",
      datasetId: "ds_9",
      columns: ["fips", "score"],
      detection: { geoKind: "COUNTY", geoColumn: "fips" },
    });
    expect(session?.fields.map((field) => field.name)).toEqual(["fips", "score"]);
    expect(session?.fields[0].isGeoKey).toBe(true);
    expect(session?.notice).toContain("admin approval");
  });

  it("maps the UI source kind to the route's remote mode", () => {
    expect(remoteImportMode("URL")).toBe("url");
    expect(remoteImportMode("ARCGIS")).toBe("arcgis");
    expect(remoteImportMode("DATAPACKAGE")).toBe("datapackage");
  });
});

describe("non-JSON and proxy error responses", () => {
  it("falls back to the HTTP status when a proxy answers 502/504 with HTML", async () => {
    const badGateway = new Response("<html><body>Bad Gateway</body></html>", {
      status: 502,
      headers: { "content-type": "text/html" },
    });
    await expect(errorMessage(badGateway)).resolves.toBe("Request failed (HTTP 502)");

    const gatewayTimeout = new Response("<html><body>Gateway Timeout</body></html>", {
      status: 504,
    });
    await expect(errorMessage(gatewayTimeout)).resolves.toBe("Request failed (HTTP 504)");
  });

  it("surfaces structured JSON error bodies from the API", async () => {
    const flat = new Response(JSON.stringify({ error: "Mapping required" }), { status: 400 });
    await expect(errorMessage(flat)).resolves.toBe("Mapping required");

    const nested = new Response(JSON.stringify({ error: { message: "Import expired" } }), {
      status: 409,
    });
    await expect(errorMessage(nested)).resolves.toBe("Import expired");

    const generic = new Response(JSON.stringify({ message: "nope" }), { status: 500 });
    await expect(errorMessage(generic)).resolves.toBe("nope");
  });

  it("replaces raw JSON parse errors with a clear message for non-JSON 200 bodies", async () => {
    const offlineShell = new Response("<html>offline shell</html>", { status: 200 });
    await expect(readJson(offlineShell)).rejects.toThrow("non-JSON response (HTTP 200)");

    const ok = new Response(JSON.stringify({ importId: "imp_1" }), { status: 200 });
    await expect(readJson(ok)).resolves.toEqual({ importId: "imp_1" });
  });
});

describe("zero-pad recovery notice", () => {
  it("reads the recovery count from any of the route's field spellings", () => {
    expect(
      normalizeDetection({ geoKind: "COUNTY", zeroPadRecoveries: 3 }).zeroPadRecoveries
    ).toBe(3);
    expect(normalizeDetection({ kind: "TRACT", zeroPaddedCount: "12" }).zeroPadRecoveries).toBe(12);
    expect(normalizeDetection({ zeroPadFipsCount: "n/a" }).zeroPadRecoveries).toBe(0);
    expect(normalizeDetection(null)).toMatchObject({
      geoKind: "NONE",
      geoColumn: null,
      zeroPadRecoveries: 0,
      needsDisambiguation: false,
    });
  });

  it("renders only for positive counts and pluralizes the sentence", () => {
    expect(zeroPadRecoverySuffix(1)).toBe(
      "4-digit Excel FIPS code recovered by zero-padding to 5 digits."
    );
    expect(zeroPadRecoverySuffix(4)).toBe(
      "4-digit Excel FIPS codes recovered by zero-padding to 5 digits."
    );
    expect(zeroPadRecoverySuffix(0)).toBeNull();
    expect(zeroPadRecoverySuffix(-2)).toBeNull();
    expect(zeroPadRecoverySuffix(Number.NaN)).toBeNull();
  });
});

describe("library shell integration", () => {
  it("adds the Pipe In Data shortcut to the Library header", () => {
    const html = renderToStaticMarkup(
      createElement(LibraryShell, { documents: [], collections: [], role: "READER" })
    );
    expect(html).toContain('href="/library/data/import"');
    expect(html).toContain("Pipe In Data");
  });

  it("hides the shortcut when the server says custom imports are off", () => {
    const html = renderToStaticMarkup(
      createElement(LibraryShell, {
        documents: [],
        collections: [],
        role: "READER",
        customImportsEnabled: false,
      })
    );
    expect(html).not.toContain('href="/library/data/import"');
  });
});
