import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
// Owned by other workstreams; stub so this test only exercises the heatmap.
vi.mock("@/components/dashboard", () => ({ ActiveFilterBar: () => null }));
vi.mock("@/components/public-data-freshness", () => ({ PublicDataFreshness: () => null }));

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  StateHeatmap,
  buildGeoModel,
  buildPolicyModel,
  heatmapHref,
  parseHeatmapMode,
  parseNationBaseline,
} from "./state-heatmap";
import { buildTileUrl, detectWebGL, tileLayerForScale } from "./maplibre-drilldown";
import { GeoDetailBody } from "./geo-detail-drawer";
import { filterRows, sortRows, type GeoTableRow } from "./geo-data-table";
import { buildStateSummary, REPORTED_INCIDENT_NOTICE } from "@/lib/geo/queries";
import { shapeByCode } from "@/lib/geo/us-states-svg";
import { publicCellHref } from "@/lib/public-cell";
import { defaultViewState, type ViewState } from "@/lib/view-state";
import type { HeatmapSummary } from "@/types";
import type { PublicFreshness } from "@/lib/queries";

function summary(code: string, name: string, relevant: number, extra: Partial<HeatmapSummary> = {}): HeatmapSummary {
  return {
    jurisdictionId: `j-${code}`,
    jurisdiction: { id: `j-${code}`, code, name, level: code === "US" ? "FEDERAL" : "STATE" },
    relevantCount: relevant,
    pendingCount: 1,
    issueTagCount: 2,
    cellNoteCount: 0,
    totalIssueTags: 8,
    ...extra,
  };
}

const SUMMARIES = [
  summary("US", "United States", 9),
  summary("CA", "California", 5),
  summary("TX", "Texas", 0, { unfilteredCount: 3 }),
  summary("WY", "Wyoming", 0),
];

const FILTERED: ViewState = { ...defaultViewState(), st: ["passed"] };

function geoSummary(measureType: "REPORTED_INCIDENT" | "SURVEY_PREVALENCE", frozen = false) {
  return buildStateSummary({
    dataset: {
      id: "ocr",
      name: "Pending Cases",
      sourceAgency: "ED OCR",
      sourceUrl: "https://example.test",
      isCommunityMirror: true,
      provenanceNote: null,
    },
    metric: { id: "m1", code: "m1", label: "Open cases", unit: null, measureType, higherIsWorse: null, interpretation: null },
    release: {
      id: "r1",
      releaseLabel: "2025-01",
      vintage: "2025",
      releasedAt: null,
      frozenAt: frozen ? new Date("2025-01-14T00:00:00Z") : null,
      sourceUrl: null,
    },
    observations: [
      { value: 4, ciLow: 2, ciHigh: 6, coverage: null, suppression: "NONE", footnote: null, geoUnit: { id: "STATE:06", code: "06" } },
      { value: 0, ciLow: null, ciHigh: null, coverage: null, suppression: "NONE", footnote: null, geoUnit: { id: "STATE:48", code: "48" } },
      { value: 2, ciLow: 1, ciHigh: 3, coverage: null, suppression: "SMALL_CELL", footnote: "n<10", geoUnit: { id: "STATE:36", code: "36" } },
    ],
  });
}

const FRESHNESS = {} as PublicFreshness;

describe("heatmapHref", () => {
  it("keeps active filters and adds m / sel", () => {
    expect(heatmapHref(undefined, {})).toBe("/heatmap");
    expect(heatmapHref(defaultViewState(), { sel: "CA" })).toBe("/heatmap?sel=CA");
    expect(heatmapHref(FILTERED, { m: "m1", sel: "CA" })).toBe("/heatmap?st=passed&m=m1&sel=CA");
    expect(heatmapHref(FILTERED, { m: "policy" })).toBe("/heatmap?st=passed");
    expect(heatmapHref(undefined, { sel: "<script>" })).toBe("/heatmap?sel=%3Cscript%3E");
  });

  it("keeps active filters when switching to bivariate / drill-down or a state baseline", () => {
    expect(heatmapHref(FILTERED, { mode: "bivariate" })).toBe("/heatmap?st=passed&mode=bivariate");
    expect(heatmapHref(FILTERED, { mode: "drilldown", nb: "state", sel: "CA" })).toBe(
      "/heatmap?st=passed&sel=CA&mode=drilldown&nb=state"
    );
    expect(heatmapHref(FILTERED, { mode: "policy", nb: "nation" })).toBe("/heatmap?st=passed");
    expect(parseHeatmapMode("bivariate")).toBe("bivariate");
    expect(parseHeatmapMode("drilldown")).toBe("drilldown");
    expect(parseHeatmapMode("nope")).toBeNull();
    expect(parseNationBaseline("state")).toBe("state");
    expect(parseNationBaseline(null)).toBe("nation");
  });
});

describe("buildPolicyModel", () => {
  const model = buildPolicyModel(SUMMARIES, FILTERED);

  it("keeps the 0 / N cross-hatch for instruments hidden by filters", () => {
    expect(model.data.get("TX")).toMatchObject({ pattern: "cross", shortLabel: "0 / 3" });
    expect(model.data.get("TX")!.ariaLabel).toMatch(/3 hidden by current filters/);
  });

  it("labels true zeros with 0 on the lightest class and untracked territories explicitly", () => {
    expect(model.data.get("WY")).toMatchObject({ pattern: "none", shortLabel: "0", fill: "var(--map-seq-0)" });
    expect(model.data.get("PR")).toMatchObject({ pattern: "diagonal" });
    expect(model.rows.find((r) => r.code === "PR")!.valueText).toBe("Not tracked");
  });

  it("builds row links that preserve filters", () => {
    expect(model.rows.find((r) => r.code === "CA")!.href).toBe("/heatmap?st=passed&sel=CA");
  });
});

describe("buildGeoModel", () => {
  it("uses the neutral ramp for reported incidents and explicit bin labels", () => {
    const model = buildGeoModel(geoSummary("REPORTED_INCIDENT"), undefined);
    expect(model.data.get("CA")!.fill).toMatch(/--map-neu-/);
    expect(model.data.get("TX")).toMatchObject({ shortLabel: "0" });
    expect(model.data.get("NY")).toMatchObject({ pattern: "cross" });
    expect(model.rows.find((r) => r.code === "NY")!.valueText).toBe("Suppressed (small cell)");
    expect(model.rows.find((r) => r.code === "NY")!.sortValue).toBeNull();
    expect(model.rows.find((r) => r.code === "NY")!.cells.ci).toBe("—");
    expect(model.data.get("NY")!.tooltip.join(" ")).not.toMatch(/\b2\b/);
    expect(model.data.get("NY")!.ariaLabel).not.toMatch(/:\s*2/);
    expect(model.rows.find((r) => r.code === "WY")!.valueText).toBe("No data");
    expect(model.rows.find((r) => r.code === "CA")!.cells.ci).toBe("95% CI 2–6");
  });

  it("uses the sequential ramp for other measure types", () => {
    expect(buildGeoModel(geoSummary("SURVEY_PREVALENCE"), undefined).data.get("CA")!.fill).toMatch(/--map-seq-/);
  });
});

describe("geo-data-table helpers", () => {
  const rows: GeoTableRow[] = [
    { code: "B", geoId: "b", name: "Beta", sortValue: null, valueText: "No data", cells: {}, href: "" },
    { code: "A", geoId: "a", name: "Alpha", sortValue: 5, valueText: "5", cells: {}, href: "" },
    { code: "C", geoId: "c", name: "Gamma", sortValue: 0, valueText: "0", cells: {}, href: "" },
  ];

  it("sorts missing values last in both directions", () => {
    expect(sortRows(rows, "value", "descending").map((r) => r.code)).toEqual(["A", "C", "B"]);
    expect(sortRows(rows, "value", "ascending").map((r) => r.code)).toEqual(["C", "A", "B"]);
    expect(sortRows(rows, "name", "descending").map((r) => r.code)).toEqual(["C", "B", "A"]);
  });

  it("filters by name substring or exact code", () => {
    expect(filterRows(rows, "alp").map((r) => r.code)).toEqual(["A"]);
    expect(filterRows(rows, "c").map((r) => r.code)).toEqual(["C"]);
  });
});

describe("StateHeatmap SSR markup", () => {
  it("renders an accessible SVG map, skip link, sortable table and single status region", () => {
    const html = renderToStaticMarkup(
      createElement(StateHeatmap, { summaries: SUMMARIES, freshness: FRESHNESS, viewState: FILTERED })
    );
    expect(html).toContain("<svg");
    // Pattern ids are instance-scoped (no fixed document-global ids).
    expect(html).toMatch(/id="[^"]+-geo-hatch-diag"/);
    expect(html).toMatch(/id="[^"]+-geo-hatch-cross"/);
    expect(html).toContain("forced-colors: active");
    expect(html).toContain('href="#geo-data-table"');
    expect(html).toMatch(/aria-sort="ascending"/);
    expect(html.match(/role="status"/g)).toHaveLength(1);
    expect(html).toContain('data-code="CA"');
    expect(html).toContain('data-geoid="STATE:06"');
    // Every tile is keyboard focusable.
    expect((html.match(/class="geo-shape-g"[^>]*tabindex="0"/g) ?? []).length).toBeGreaterThanOrEqual(57);
  });

  it("scopes hatch pattern ids per map instance so two mounted maps cannot clash", () => {
    const html = renderToStaticMarkup(
      createElement("div", null, [
        createElement(StateHeatmap, { key: "a", summaries: SUMMARIES, freshness: FRESHNESS }),
        createElement(StateHeatmap, { key: "b", summaries: SUMMARIES, freshness: FRESHNESS }),
      ])
    );
    const pids = [...html.matchAll(/id="([^"]+)-geo-hatch-diag"/g)].map((m) => m[1]);
    expect(pids).toHaveLength(2);
    expect(new Set(pids).size).toBe(2);
  });

  it("shows the reported-incident banner and frozen badge in overlay mode", () => {
    const html = renderToStaticMarkup(
      createElement(StateHeatmap, {
        summaries: SUMMARIES,
        freshness: FRESHNESS,
        geoSummary: geoSummary("REPORTED_INCIDENT", true),
        metricOptions: [],
      })
    );
    expect(html).toContain("reporting infrastructure");
    expect(html).toContain(REPORTED_INCIDENT_NOTICE.slice(0, 40));
    expect(html).toContain("Frozen Jan 14, 2025");
    expect(html).toContain("Community mirror");
    expect(html).not.toContain('data-code="US"');
  });

  it("omits the banner for non-incident metrics", () => {
    const html = renderToStaticMarkup(
      createElement(StateHeatmap, {
        summaries: SUMMARIES,
        freshness: FRESHNESS,
        geoSummary: geoSummary("SURVEY_PREVALENCE"),
      })
    );
    expect(html).not.toContain("About reported incidents");
  });

  it("renders the mode switcher and nation/state baseline when geo overlays are on", () => {
    const html = renderToStaticMarkup(
      createElement(StateHeatmap, {
        summaries: SUMMARIES,
        freshness: FRESHNESS,
        viewState: FILTERED,
        geoEnabled: true,
        metricOptions: [],
        initialMode: "bivariate",
        initialBaseline: "state",
      })
    );
    expect(html).toContain('data-mode="bivariate"');
    expect(html).toContain('data-mode="drilldown"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain("Within state");
    expect(html).toContain('value="state"');
    expect(html).toContain("Loading bivariate options");
    expect(html).not.toContain('href="#geo-data-table"');
  });

  it("opens the details panel for ?sel= with a filter-preserving Compare in Matrix link", () => {
    const html = renderToStaticMarkup(
      createElement(StateHeatmap, { summaries: SUMMARIES, freshness: FRESHNESS, viewState: FILTERED, selected: "CA" })
    );
    const compare = publicCellHref("CA", null, FILTERED);
    expect(compare).toBe("/?j=US,CA&st=passed");
    expect(html).toContain("Compare in Matrix");
    expect(html).toContain(`href="${compare.replace(/&/g, "&amp;")}"`);
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('aria-current="true"');
  });
});

describe("maplibre drill-down helpers", () => {
  it("builds same-origin tile URLs with no hardcoded tile hosts", () => {
    expect(buildTileUrl("https://tracker.example", "COUNTY")).toBe(
      "https://tracker.example/api/geo/tiles/county/{z}/{x}/{y}"
    );
    expect(buildTileUrl("https://tracker.example/", "TRACT")).toBe(
      "https://tracker.example/api/geo/tiles/tract/{z}/{x}/{y}"
    );
    expect(buildTileUrl("https://x.test", "../evil")).toBe("https://x.test/api/geo/tiles/..%2Fevil/{z}/{x}/{y}");
    expect(tileLayerForScale("COUNTY")).toBe("county");
  });

  it("detects missing WebGL without throwing", () => {
    expect(detectWebGL(null)).toBe(false);
    expect(
      detectWebGL({
        createElement: () => {
          throw new Error("no canvas");
        },
      })
    ).toBe(false);
  });
});

describe("GeoDetailBody", () => {
  it("shows CI, suppression explanation and source", () => {
    const s = geoSummary("REPORTED_INCIDENT", true);
    const ny = s.rows.find((r) => r.code === "NY")!;
    const html = renderToStaticMarkup(
      createElement(GeoDetailBody, { shape: shapeByCode("NY")!, geoRow: ny, geoSummary: s })
    );
    expect(html).toContain("Suppressed (small cell)");
    expect(html).toContain("small enough to risk identifying");
    expect(html).toContain("n&lt;10");
    expect(html).toContain("Frozen Jan 14, 2025");
    expect(html).not.toContain("Uncertainty");
    expect(html).not.toContain("95% CI");
    expect(html).not.toContain("Compare in Matrix");
  });
});
