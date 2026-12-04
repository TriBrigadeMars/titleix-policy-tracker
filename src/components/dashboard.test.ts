import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/components/public-data-freshness", () => ({ PublicDataFreshness: () => null }));

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CustomDataContext, Dashboard, type CustomContextRow } from "./dashboard";
import type { PublicFreshness } from "@/lib/queries";
import { defaultViewState, type ViewState } from "@/lib/view-state";
import type { Jurisdiction } from "@/types";

const JURISDICTIONS = [
  { id: "j-us", code: "US", name: "Federal", level: "FEDERAL" },
  { id: "j-ca", code: "CA", name: "California", level: "STATE" },
  { id: "j-tx", code: "TX", name: "Texas", level: "STATE" },
] as Jurisdiction[];

const CONTEXT: CustomContextRow = {
  layer: "user:ds1",
  datasetName: "Climate Survey",
  fieldLabel: "Rate",
  unit: "%",
  visibility: "INTERNAL",
  cells: {
    US: { valueText: "No data", kind: "NO_DATA" },
    CA: { valueText: "12%", kind: "CLASS" },
    TX: { valueText: "Suppressed", kind: "SUPPRESSED" },
  },
};

const VIEW: ViewState = { ...defaultViewState(), j: ["US", "CA", "TX"], p: ["ix", "vi"], l: "user:ds1" };

function cellOrder(html: string): string[] {
  return [...html.matchAll(/<td data-code="([A-Z]+)"[^>]*>([^<]*)<\/td>/g)].map((m) => `${m[1]}=${m[2]}`);
}

describe("CustomDataContext", () => {
  it("renders one labelled row aligned to the compared jurisdictions", () => {
    const html = renderToStaticMarkup(
      createElement(CustomDataContext, {
        context: CONTEXT,
        jurisdictions: JURISDICTIONS,
        heatmapHref: "/heatmap?l=user:ds1",
        removeHref: "/?j=US,CA,TX",
      })
    );
    expect(html).toContain("Custom Data Context");
    expect(html).toContain("<caption");
    expect(html).toContain('scope="row"');
    expect(html).toContain("Rate (%)");
    expect(cellOrder(html)).toEqual(["US=No data", "CA=12%", "TX=Suppressed"]);
    // Missing / suppressed values are muted text, never colour-only.
    expect(html).toMatch(/<td data-code="US" class="[^"]*italic[^"]*">No data<\/td>/);
    expect(html).toContain('href="/heatmap?l=user:ds1"');
    expect(html).toContain("Remove custom data row");
    expect(html).not.toContain("aria-live");
  });

  it("falls back to No data for a jurisdiction without a cell", () => {
    const html = renderToStaticMarkup(
      createElement(CustomDataContext, {
        context: { ...CONTEXT, cells: {} },
        jurisdictions: JURISDICTIONS.slice(1, 2),
        heatmapHref: "/heatmap",
        removeHref: "/",
      })
    );
    expect(cellOrder(html)).toEqual(["CA=No data"]);
  });
});

describe("Dashboard custom data context", () => {
  const base = {
    canEdit: false,
    jurisdictions: JURISDICTIONS,
    selectedCodes: ["US", "CA", "TX"],
    issueTags: [],
    instruments: [],
    cellNotes: [],
    freshness: {} as PublicFreshness,
    viewState: VIEW,
  };

  it("adds the band below the matrix with view-preserving links", () => {
    const html = renderToStaticMarkup(createElement(Dashboard, { ...base, customContext: CONTEXT }));
    expect(html).toContain('data-testid="custom-data-context"');
    expect(html).toContain('href="/heatmap?j=US,CA,TX&amp;p=ix,vi&amp;l=user:ds1"');
    expect(html).toContain('href="/?j=US,CA,TX&amp;p=ix,vi"');
  });

  it("renders nothing extra without a context or with fewer than two columns", () => {
    expect(renderToStaticMarkup(createElement(Dashboard, base))).not.toContain("custom-data-context");
    expect(
      renderToStaticMarkup(
        createElement(Dashboard, { ...base, selectedCodes: ["CA"], customContext: CONTEXT })
      )
    ).not.toContain("custom-data-context");
  });
});
