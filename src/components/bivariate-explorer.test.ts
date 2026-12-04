import { describe, expect, it, vi } from "vitest";

// The app shell and the MapLibre shell pull in client-only modules.
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  BivariateExplorerView,
  BivariateLegendGrid,
  bivariateQuery,
  buildBivariateMapData,
  exportHref,
  legendRows,
  moveGridFocus,
  scatterLayout,
  swatchFor,
} from "./bivariate-explorer";
import { deriveMapPalette, defaultMapTokens, type MapPalette } from "@/lib/appearance/map-palettes";
import {
  buildBivariate,
  type BivariateResponse,
  type BivariateUnitInput,
  type GeoProvenance,
} from "@/lib/geo/bivariate";

const PALETTE: MapPalette = deriveMapPalette(defaultMapTokens("light"));

const PROVENANCE: GeoProvenance = {
  dataset: {
    id: "svi",
    slug: "cdc-svi",
    name: "CDC SVI",
    sourceAgency: "CDC/ATSDR",
    sourceUrl: "https://example.test/svi",
    license: "Public domain",
    isCommunityMirror: false,
    provenanceNote: null,
  },
  metric: {
    id: "svi:rpl",
    code: "rpl_themes",
    label: "SVI percentile",
    unit: null,
    measureType: "COMPOSITE_INDEX",
    higherIsWorse: true,
    interpretation: null,
  },
  release: { id: "svi:2022", releaseLabel: "2022", vintage: "2022", releasedAt: null, frozenAt: null, sourceUrl: null },
  frozenBadge: null,
};

function unit(
  code: string,
  stateFips: string,
  value: number | null,
  policyScore: number | null,
  extra: Partial<BivariateUnitInput> = {}
): BivariateUnitInput {
  return {
    geoId: `STATE:${stateFips}`,
    code,
    name: code,
    stateFips,
    lat: null,
    lon: null,
    value,
    suppression: "NONE",
    footnote: null,
    policyScore,
    policyLabel: policyScore === null ? null : `Policy ${policyScore}`,
    ...extra,
  };
}

const RESULT: BivariateResponse = {
  ...buildBivariate({
    metric: { measureType: "COMPOSITE_INDEX", datasetSlug: "cdc-svi" },
    scale: "STATE",
    baseline: "nation",
    units: [
      unit("CA", "06", 0.1, 2),
      unit("TX", "48", 0.2, 0),
      unit("NY", "36", 0.3, 1),
      unit("WY", "56", 0.9, null),
      unit("NM", "35", 0.4, 2, { suppression: "SMALL_CELL", footnote: "n<10" }),
    ],
  }),
  pillarId: "title_ix",
  domain: "harassment",
  provenance: PROVENANCE,
  state: null,
};

const EXPORT_PARAMS = { metric: "svi:rpl", domain: "harassment", pillar: "ix", baseline: "nation" as const };

function view(props: Partial<Parameters<typeof BivariateExplorerView>[0]> = {}) {
  return renderToStaticMarkup(
    createElement(BivariateExplorerView, {
      result: RESULT,
      palette: PALETTE,
      sideBySide: false,
      onToggleSideBySide: () => {},
      activeCode: null,
      onActivate: () => {},
      selectedCode: null,
      onSelect: () => {},
      exportParams: EXPORT_PARAMS,
      ...props,
    })
  );
}

describe("swatchFor / buildBivariateMapData", () => {
  it("maps every code to its palette swatch", () => {
    expect(swatchFor(PALETTE, "A1")).toEqual(PALETTE.bivariate[0][0]);
    expect(swatchFor(PALETTE, "B2")).toEqual(PALETTE.bivariate[1][1]);
    expect(swatchFor(PALETTE, "C3")).toEqual(PALETTE.bivariate[2][2]);
  });

  it("labels the blended map with the full A1–C3 code", () => {
    const data = buildBivariateMapData(RESULT.cells, PALETTE, "bivariate");
    expect(data.get("CA")?.shortLabel).toBe("C1");
    expect(data.get("TX")?.shortLabel).toBe("A2");
    expect(data.get("CA")?.ariaLabel).toMatch(/C1/);
  });

  it("splits into single-variable maps for the side-by-side view", () => {
    const policy = buildBivariateMapData(RESULT.cells, PALETTE, "policy");
    const metric = buildBivariateMapData(RESULT.cells, PALETTE, "metric");
    expect(policy.get("CA")?.shortLabel).toBe("C");
    expect(metric.get("CA")?.shortLabel).toBe("1");
    // WY has a value but no coding: hatched on the policy map, classed on the metric map.
    expect(policy.get("WY")).toMatchObject({ pattern: "diagonal", shortLabel: "—" });
    expect(metric.get("WY")?.pattern).toBe("none");
  });

  it("cross-hatches suppressed units without exposing the value", () => {
    const data = buildBivariateMapData(RESULT.cells, PALETTE, "bivariate");
    const nm = data.get("NM")!;
    expect(nm).toMatchObject({ pattern: "cross", shortLabel: "S" });
    expect(nm.tooltip.join(" ")).toMatch(/Suppressed/);
    expect(nm.tooltip.join(" ")).not.toContain("0.4");
  });
});

describe("legendRows", () => {
  it("orders rows high tertile first, columns A → C", () => {
    const rows = legendRows(RESULT.grid);
    expect(rows.map((r) => r.map((c) => c.code))).toEqual([
      ["A3", "B3", "C3"],
      ["A2", "B2", "C2"],
      ["A1", "B1", "C1"],
    ]);
    expect(rows[0][2].count).toBe(0); // C3 empty: the upper-third state is not coded
    expect(rows[2][2].count).toBe(1); // C1 = CA
  });
});

describe("moveGridFocus", () => {
  it("implements the WAI-ARIA grid roving-focus keys and clamps at the edges", () => {
    expect(moveGridFocus(1, 1, "ArrowUp")).toEqual([0, 1]);
    expect(moveGridFocus(1, 1, "ArrowDown")).toEqual([2, 1]);
    expect(moveGridFocus(1, 1, "ArrowLeft")).toEqual([1, 0]);
    expect(moveGridFocus(1, 1, "ArrowRight")).toEqual([1, 2]);
    expect(moveGridFocus(0, 0, "ArrowUp")).toEqual([0, 0]);
    expect(moveGridFocus(2, 2, "ArrowDown")).toEqual([2, 2]);
    expect(moveGridFocus(2, 1, "Home")).toEqual([2, 0]);
    expect(moveGridFocus(0, 1, "End")).toEqual([0, 2]);
    expect(moveGridFocus(1, 1, "Tab")).toEqual([1, 1]);
  });
});

describe("scatterLayout", () => {
  it("places points by policy band and percentile, deterministically", () => {
    const layout = scatterLayout(RESULT.points, 360, 260, 36);
    expect(layout.points).toHaveLength(RESULT.points.length);
    const low = layout.points.reduce((a, b) => (a.percentRank <= b.percentRank ? a : b));
    const high = layout.points.reduce((a, b) => (a.percentRank >= b.percentRank ? a : b));
    expect(low.cy).toBe(260 - 36);
    expect(high.percentRank).toBe(2 / 3);
    expect(high.cy).toBe(Math.round((260 - 36 - (2 / 3) * (260 - 72)) * 10) / 10);
    for (const p of layout.points) {
      const xi = ["A", "B", "C"].indexOf(p.policyClass);
      const centre = 36 + ((360 - 72) / 3) * (xi + 0.5);
      expect(Math.abs(p.cx - centre)).toBeLessThan((360 - 72) / 3 / 2);
    }
    expect(scatterLayout(RESULT.points).points).toEqual(layout.points);
  });
});

describe("URL helpers", () => {
  it("builds the bivariate API query", () => {
    const q = new URLSearchParams(bivariateQuery({ pillar: "ix", baseline: "nation" }));
    expect(q.get("pillar")).toBe("ix");
    expect(q.get("baseline")).toBeNull();

    const full = new URLSearchParams(
      bivariateQuery({ pillar: "ix", metric: "m1", domain: "harassment", baseline: "state", scale: "COUNTY", state: "CA" })
    );
    expect(Object.fromEntries(full)).toEqual({
      pillar: "ix",
      metric: "m1",
      domain: "harassment",
      baseline: "state",
      scale: "COUNTY",
      state: "CA",
    });
  });

  it("builds export links and omits empty params", () => {
    expect(exportHref("geojson", "bivariate", { metric: "m1", domain: null })).toBe(
      "/api/geo/export?format=geojson&view=bivariate&metric=m1"
    );
    expect(exportHref("csv", "drilldown", { state: "CA", scale: "COUNTY", baseline: "nation" })).toBe(
      "/api/geo/export?format=csv&view=drilldown&state=CA&scale=COUNTY&baseline=nation"
    );
  });
});

describe("BivariateExplorerView markup", () => {
  it("renders a keyboard-operable 3×3 legend grid with codes and counts", () => {
    const html = view();
    expect(html).toContain('data-testid="bivariate-explorer"');
    expect(html).toContain('role="grid"');
    expect((html.match(/role="row"/g) ?? []).length).toBe(3);
    expect((html.match(/role="gridcell"/g) ?? []).length).toBe(9);
    for (const code of ["A1", "A2", "A3", "B1", "B2", "B3", "C1", "C2", "C3"]) {
      expect(html).toContain(`data-code="${code}"`);
    }
    // Roving tabindex: exactly one cell is in the tab order.
    expect((html.match(/role="gridcell"[^>]*tabindex="0"/g) ?? []).length).toBe(1);
    expect((html.match(/role="gridcell"[^>]*tabindex="-1"/g) ?? []).length).toBe(8);
    expect(html).toContain('aria-label="C1: Strong coded protection, lower third of the metric. 1 unit."');
  });

  it("offers the side-by-side toggle as a pressed button and links both exports", () => {
    const html = view();
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain("Side by side");
    expect(html).toContain("format=geojson&amp;view=bivariate");
    expect(html).toContain("format=csv&amp;view=bivariate");
    expect(html).toContain("download");
  });

  it("replaces the blended map with two single-variable maps when side by side", () => {
    const blended = view();
    const side = view({ sideBySide: true });
    expect(blended).not.toContain('data-testid="bivariate-side-by-side"');
    expect(side).toContain('data-testid="bivariate-side-by-side"');
    expect(side).toContain('aria-pressed="true"');
    expect(side).toContain("Coded harassment protection by state");
    expect(side).toContain("SVI percentile tertile by state");
  });

  it("states the association-only caveat and the baseline actually applied", () => {
    const html = view();
    expect(html).toContain("association only, not cause");
    expect(html).toContain("nationwide percentiles");
    expect(html).toContain("bill volume");
  });

  it("reports suppression as a count and never prints the suppressed value", () => {
    const html = view();
    expect(html).toMatch(/1 suppressed \(no values shown\)/);
    expect(html).not.toContain("0.4");
  });

  it("renders the grid and scatter even without a map (sub-state scales)", () => {
    const html = view({ result: { ...RESULT, scale: "COUNTY" } });
    expect(html).toContain('role="grid"');
    expect(html).toContain("Scatterplot:");
    expect(html).not.toContain("Coded harassment protection by state");
  });

  it("keeps export query params (filters / baseline / scale) on both download links", () => {
    const html = view({
      exportParams: { ...EXPORT_PARAMS, baseline: "state", scale: "COUNTY", state: "CA" },
    });
    expect(html).toContain("baseline=state");
    expect(html).toContain("scale=COUNTY");
    expect(html).toContain("state=CA");
  });
});

describe("BivariateLegendGrid", () => {
  it("marks the active code as selected", () => {
    const html = renderToStaticMarkup(
      createElement(BivariateLegendGrid, {
        grid: RESULT.grid,
        palette: PALETTE,
        activeCode: "B2" as const,
        onActivate: () => {},
      })
    );
    expect((html.match(/aria-selected="true"/g) ?? []).length).toBe(1);
    expect(html).toContain('data-code="B2"');
  });
});
