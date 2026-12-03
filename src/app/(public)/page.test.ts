import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  auth,
  getJurisdictions,
  getHeatmapSummaries,
  getIssueTags,
  getDefaultComparisonCodes,
  getPublicFreshness,
  getInstrumentsForComparison,
  getCellNotesForComparison,
  getComparisonFilterSummary,
  getFeatureConfig,
  getFilterIssueTags,
  resolveSavedViewQuery,
} = vi.hoisted(() => ({
  auth: vi.fn(),
  getJurisdictions: vi.fn(),
  getHeatmapSummaries: vi.fn(),
  getIssueTags: vi.fn(),
  getDefaultComparisonCodes: vi.fn(),
  getPublicFreshness: vi.fn(),
  getInstrumentsForComparison: vi.fn(async () => []),
  getCellNotesForComparison: vi.fn(async () => []),
  getComparisonFilterSummary: vi.fn(async () => []),
  getFeatureConfig: vi.fn(),
  getFilterIssueTags: vi.fn(),
  resolveSavedViewQuery: vi.fn(),
}));

const DEFAULT_FEATURE_CONFIG = {
  enabledPillars: ["title_ix"],
  enabledPillarTokens: ["ix"],
  stanceEnabled: false,
  geoEnabled: true,
  libraryEnabled: false,
  customImportsEnabled: false,
  networkLayersEnabled: true,
  nibrsCoverageFloor: 0.8,
};

vi.mock("@/lib/feature-config", () => ({ getFeatureConfig }));
// The heatmap's optional spatial overlays (owned by the geo track) must not
// boot a real database here.
vi.mock("@/lib/geo/queries", () => ({
  listGeoMetricOptions: vi.fn(async () => []),
  getStateSummary: vi.fn(async () => null),
}));
vi.mock("@/lib/filter-tags", () => ({ getFilterIssueTags }));
vi.mock("@/lib/saved-views.server", () => ({ resolveSavedViewQuery }));

vi.mock("@/lib/auth", () => ({ auth }));
vi.mock("@/lib/queries", async () => ({
  getJurisdictions,
  getHeatmapSummaries,
  getIssueTags,
  getDefaultComparisonCodes,
  getPublicFreshness,
  getInstrumentsForComparison,
  getCellNotesForComparison,
  getComparisonFilterSummary,
  // The real queries.ts wrapper also adds `pillarIds`; the base mapping is
  // enough to check what the page passes through.
  viewStateToFilter: (await import("@/lib/view-state")).viewStateToFilter,
}));

import type { ReactElement, ReactNode } from "react";
import { Dashboard } from "@/components/dashboard";
import { PublicReadOnlyNote } from "@/components/public-readonly-note";
import { StateHeatmap } from "@/components/state-heatmap";
import Home from "./page";
import HeatmapPage from "./heatmap/page";

const EDITOR_SESSION = {
  user: {
    id: "editor-1",
    role: "EDITOR",
    name: "Ed",
    email: "ed@example.com",
    image: null,
  },
};

const READER_SESSION = {
  user: {
    id: "reader-1",
    role: "READER",
    name: "Rea",
    email: "rea@example.com",
    image: null,
  },
};

/** Walk a rendered element tree looking for the first element of `type`. */
function findByType(node: ReactNode, type: unknown): ReactElement | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findByType(child, type);
      if (found) return found;
    }
    return null;
  }
  if (node == null || typeof node !== "object" || !("type" in node)) {
    return null;
  }
  const element = node as ReactElement;
  if (element.type === type) return element;

  const props = element.props as { children?: ReactNode };
  return props.children === undefined
    ? null
    : findByType(props.children, type);
}

const JURISDICTIONS = [
  { id: "j-us", code: "US", name: "Federal", level: "FEDERAL" },
  { id: "j-ca", code: "CA", name: "California", level: "STATE" },
  { id: "j-tx", code: "TX", name: "Texas", level: "STATE" },
];

const TAGS = [
  { id: "tag-cov", slug: "coverage", label: "Coverage", sortOrder: 1, description: null },
  { id: "tag-ath", slug: "athletics", label: "Athletics", sortOrder: 2, description: null },
];

function dashboardProps(tree: ReactNode): Record<string, unknown> {
  const dashboard = findByType(tree, Dashboard);
  if (!dashboard) throw new Error("Dashboard not rendered");
  return dashboard.props as Record<string, unknown>;
}

/** The `canEdit` prop handed to `Dashboard`, or `undefined` if not rendered. */
function canEditProp(tree: ReactNode): unknown {
  const dashboard = findByType(tree, Dashboard);
  if (!dashboard) return undefined;
  return (dashboard.props as { canEdit?: unknown }).canEdit;
}

const FILTER_TAGS = [
  { id: "tag-cov", slug: "coverage", label: "Coverage", pillarId: "title_ix", parentSlug: null },
  { id: "tag-ath", slug: "athletics", label: "Athletics", pillarId: "title_ix", parentSlug: null },
  { id: "tag-har", slug: "harassment", label: "Harassment", pillarId: "title_ix", parentSlug: null },
  {
    id: "tag-dv",
    slug: "dating-dv-stalking",
    label: "Dating violence",
    pillarId: "title_ix",
    parentSlug: "harassment",
  },
];
const MATRIX_TAGS_WITH_HARASSMENT = [
  ...TAGS,
  { id: "tag-har", slug: "harassment", label: "Harassment", sortOrder: 4, description: null },
];

describe("public comparison matrix page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getFeatureConfig.mockResolvedValue(DEFAULT_FEATURE_CONFIG);
    getFilterIssueTags.mockResolvedValue([]);
    resolveSavedViewQuery.mockResolvedValue(null);
    getJurisdictions.mockResolvedValue([]);
    getIssueTags.mockResolvedValue([]);
    getDefaultComparisonCodes.mockResolvedValue([]);
    getPublicFreshness.mockResolvedValue({
      lastSuccessfulRunAt: null,
      lastSuccessfulSource: null,
      lastFailedRunAt: null,
      lastFailedErrorClass: null,
      oldestLastCheckedAt: null,
      newestLastCheckedAt: null,
    });
  });

  it("renders the matrix read-only with no session", async () => {
    auth.mockResolvedValue(null);

    const tree = await Home({ searchParams: Promise.resolve({}) });

    expect(findByType(tree, Dashboard)).not.toBeNull();
    expect(canEditProp(tree)).toBe(false);
    // No session means no fabricated role and no editor chrome.
    expect(findByType(tree, PublicReadOnlyNote)).not.toBeNull();
  });

  it("renders the matrix read-only for a signed-in READER", async () => {
    auth.mockResolvedValue(READER_SESSION);

    const tree = await Home({ searchParams: Promise.resolve({}) });

    expect(canEditProp(tree)).toBe(false);
  });

  it("enables editing for a signed-in EDITOR", async () => {
    auth.mockResolvedValue(EDITOR_SESSION);

    const tree = await Home({ searchParams: Promise.resolve({}) });

    expect(canEditProp(tree)).toBe(true);
    expect(findByType(tree, PublicReadOnlyNote)).toBeNull();
  });

  it("keeps the unfiltered default path unchanged", async () => {
    auth.mockResolvedValue(null);
    getJurisdictions.mockResolvedValue(JURISDICTIONS);
    getIssueTags.mockResolvedValue(TAGS);

    const tree = await Home({ searchParams: Promise.resolve({ j: "US,CA" }) });

    expect(getInstrumentsForComparison).toHaveBeenCalledWith({
      jurisdictionIds: ["j-us", "j-ca"],
    });
    expect(getCellNotesForComparison).toHaveBeenCalledWith({
      jurisdictionIds: ["j-us", "j-ca"],
    });
    expect(getComparisonFilterSummary).not.toHaveBeenCalled();
    const props = dashboardProps(tree);
    expect(props.selectedCodes).toEqual(["US", "CA"]);
    expect(props.issueTags).toEqual(TAGS);
    expect(props.filterSummary).toBeUndefined();
    expect(props.dropped).toEqual([]);
  });

  it("parses every view param and pushes filters into the queries", async () => {
    auth.mockResolvedValue(null);
    getJurisdictions.mockResolvedValue(JURISDICTIONS);
    getIssueTags.mockResolvedValue(TAGS);

    const tree = await Home({
      searchParams: Promise.resolve({
        j: "US,TX",
        st: "enjoined",
        t: "athletics",
        rv: "all",
        bogus: "1",
      }),
    });

    const filter = {
      statuses: ["ENJOINED"],
      types: [],
      sources: [],
      reviewState: "verified",
      tagIds: ["tag-ath"],
      tagLogic: "or",
    };
    expect(getInstrumentsForComparison).toHaveBeenCalledWith({
      jurisdictionIds: ["j-us", "j-tx"],
      filter,
    });
    expect(getComparisonFilterSummary).toHaveBeenCalledWith(
      ["j-us", "j-tx"],
      filter
    );
    expect(getCellNotesForComparison).toHaveBeenCalledWith({
      jurisdictionIds: ["j-us", "j-tx"],
      issueTagIds: ["tag-ath"],
    });

    const props = dashboardProps(tree);
    expect((props.viewState as { st: string[] }).st).toEqual(["enjoined"]);
    // Anonymous viewers cannot widen the review state.
    expect((props.viewState as { rv: string }).rv).toBe("verified");
    expect(props.dropped).toEqual(["rv=all"]);
    expect(props.issueTags).toEqual([TAGS[1]]);
    expect(props.allIssueTags).toEqual(TAGS);
  });

  it("drops unsupported pillars instead of querying as if Title VI data existed", async () => {
    auth.mockResolvedValue(null);
    getJurisdictions.mockResolvedValue(JURISDICTIONS);
    getIssueTags.mockResolvedValue(TAGS);

    const tree = await Home({
      searchParams: Promise.resolve({ j: "US,CA", p: "vi,vii,ada" }),
    });

    expect(getInstrumentsForComparison).toHaveBeenCalledWith({
      jurisdictionIds: ["j-us", "j-ca"],
    });
    expect(getComparisonFilterSummary).not.toHaveBeenCalled();
    const props = dashboardProps(tree);
    expect((props.viewState as { p: string[] }).p).toEqual(["ix"]);
    expect(props.dropped).toEqual(["p=vi", "p=vii", "p=ada"]);
    expect(props.filterSummary).toBeUndefined();
  });

  it("passes feature flags and role to the filter UI", async () => {
    auth.mockResolvedValue(EDITOR_SESSION);
    getFeatureConfig.mockResolvedValue({
      ...DEFAULT_FEATURE_CONFIG,
      enabledPillars: ["title_ix", "ada_504"],
      enabledPillarTokens: ["ix", "ada"],
      stanceEnabled: true,
    });

    const tree = await Home({ searchParams: Promise.resolve({}) });

    expect(getFilterIssueTags).toHaveBeenCalledWith(["title_ix", "ada_504"]);
    expect(dashboardProps(tree).filterOptions).toEqual({
      enabledPillars: ["ix", "ada"],
      stanceEnabled: true,
      canSeeAllReviewStates: true,
      viewerRole: "EDITOR",
    });
  });

  it("accepts enabled pillars and stance only when the feature config allows them", async () => {
    auth.mockResolvedValue(null);
    getJurisdictions.mockResolvedValue(JURISDICTIONS);
    getFeatureConfig.mockResolvedValue({
      ...DEFAULT_FEATURE_CONFIG,
      enabledPillars: ["title_ix", "ada_504"],
      enabledPillarTokens: ["ix", "ada"],
    });

    const tree = await Home({
      searchParams: Promise.resolve({ j: "US,CA", p: "ix,ada,vi", sd: "protective", e: "k12" }),
    });

    const props = dashboardProps(tree);
    const state = props.viewState as { p: string[]; sd: string[]; e: string[] };
    expect(state.p).toEqual(["ix", "ada"]);
    expect(state.e).toEqual(["k12"]);
    expect(state.sd).toEqual([]);
    expect(props.dropped).toEqual(["p=vi", "sd=protective"]);
    expect(getComparisonFilterSummary).toHaveBeenCalled();
  });

  it("resolves a sub-tag filter and shows its parent matrix row", async () => {
    auth.mockResolvedValue(null);
    getJurisdictions.mockResolvedValue(JURISDICTIONS);
    getIssueTags.mockResolvedValue(MATRIX_TAGS_WITH_HARASSMENT);
    getFilterIssueTags.mockResolvedValue(FILTER_TAGS);

    const tree = await Home({
      searchParams: Promise.resolve({ j: "US,CA", t: "dating-dv-stalking" }),
    });

    expect(getInstrumentsForComparison).toHaveBeenCalledWith({
      jurisdictionIds: ["j-us", "j-ca"],
      filter: expect.objectContaining({ tagIds: ["tag-dv"] }),
    });
    const props = dashboardProps(tree);
    expect(props.dropped).toEqual([]);
    expect((props.issueTags as { slug: string }[]).map((t) => t.slug)).toEqual(["harassment"]);
    expect(props.filterTags).toEqual(FILTER_TAGS);
  });

  it("expands ?v=<id> into the saved view, letting explicit params win", async () => {
    auth.mockResolvedValue(READER_SESSION);
    getJurisdictions.mockResolvedValue(JURISDICTIONS);
    getIssueTags.mockResolvedValue(TAGS);
    resolveSavedViewQuery.mockResolvedValue("j=TX,CA&st=passed,effective&t=athletics");

    const tree = await Home({
      searchParams: Promise.resolve({ v: "view-1", j: "US,CA" }),
    });

    expect(resolveSavedViewQuery).toHaveBeenCalledWith("view-1", {
      id: "reader-1",
      role: "READER",
    });
    const props = dashboardProps(tree);
    const state = props.viewState as { j: string[]; st: string[]; t: string[] };
    expect(props.selectedCodes).toEqual(["US", "CA"]);
    expect(state.st).toEqual(["passed", "effective"]);
    expect(state.t).toEqual(["athletics"]);
    expect(props.dropped).toEqual([]);
    // The menu needs the id so deleting the currently-open view can inline
    // its filters instead of leaving a dead `?v=` in the URL.
    expect(props.currentViewId).toBe("view-1");
  });

  it("reports an unknown or private ?v= and keeps the rest of the URL", async () => {
    auth.mockResolvedValue(null);
    getJurisdictions.mockResolvedValue(JURISDICTIONS);
    resolveSavedViewQuery.mockResolvedValue(null);

    const tree = await Home({
      searchParams: Promise.resolve({ v: "nope", j: "US,TX", st: "proposed" }),
    });

    expect(resolveSavedViewQuery).toHaveBeenCalledWith("nope", null);
    const props = dashboardProps(tree);
    expect(props.dropped).toEqual(["v=nope"]);
    expect(props.currentViewId).toBeNull();
    expect(props.selectedCodes).toEqual(["US", "TX"]);
    expect((props.viewState as { st: string[] }).st).toEqual(["proposed"]);
  });

  it("degrades when the saved-view lookup throws", async () => {
    auth.mockResolvedValue(null);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    resolveSavedViewQuery.mockRejectedValue(new Error("db down"));

    const tree = await Home({ searchParams: Promise.resolve({ v: "x" }) });

    expect(dashboardProps(tree).dropped).toEqual(["v=x"]);
    expect(dashboardProps(tree).currentViewId).toBeNull();
    spy.mockRestore();
  });

  it("clamps rv=all from a saved view for anonymous and READER viewers", async () => {
    auth.mockResolvedValue(READER_SESSION);
    getJurisdictions.mockResolvedValue(JURISDICTIONS);
    resolveSavedViewQuery.mockResolvedValue("st=passed&rv=all");

    const tree = await Home({
      searchParams: Promise.resolve({ v: "view-rv" }),
    });

    const props = dashboardProps(tree);
    expect((props.viewState as { rv: string; st: string[] }).rv).toBe("verified");
    expect((props.viewState as { st: string[] }).st).toEqual(["passed"]);
    expect(props.dropped).toEqual(["rv=all"]);
  });

  it("drops sd from a saved view when stance is disabled", async () => {
    auth.mockResolvedValue(null);
    getJurisdictions.mockResolvedValue(JURISDICTIONS);
    resolveSavedViewQuery.mockResolvedValue("sd=protective&e=k12&st=passed");

    const tree = await Home({
      searchParams: Promise.resolve({ v: "view-sd" }),
    });

    const props = dashboardProps(tree);
    const state = props.viewState as { sd: string[]; e: string[]; st: string[] };
    expect(state.sd).toEqual([]);
    expect(state.e).toEqual(["k12"]);
    expect(state.st).toEqual(["passed"]);
    expect(props.dropped).toEqual(["sd=protective"]);
  });

  it("lets an editor widen the review state", async () => {
    auth.mockResolvedValue(EDITOR_SESSION);
    getJurisdictions.mockResolvedValue(JURISDICTIONS);

    const tree = await Home({
      searchParams: Promise.resolve({ j: "US,CA", rv: "all" }),
    });

    expect((dashboardProps(tree).viewState as { rv: string }).rv).toBe("all");
  });
});

describe("public heatmap page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getHeatmapSummaries.mockResolvedValue([]);
    getIssueTags.mockResolvedValue(TAGS);
    getPublicFreshness.mockResolvedValue({
      lastSuccessfulRunAt: null,
      lastSuccessfulSource: null,
      lastFailedRunAt: null,
      lastFailedErrorClass: null,
      oldestLastCheckedAt: null,
      newestLastCheckedAt: null,
    });
  });

  it("still renders the heatmap with no session", async () => {
    auth.mockResolvedValue(null);

    const tree = await HeatmapPage();

    expect(findByType(tree, StateHeatmap)).not.toBeNull();
    expect(findByType(tree, PublicReadOnlyNote)).not.toBeNull();
  });

  it("hides the public note for a signed-in user", async () => {
    auth.mockResolvedValue(EDITOR_SESSION);

    const tree = await HeatmapPage();

    expect(findByType(tree, StateHeatmap)).not.toBeNull();
    expect(findByType(tree, PublicReadOnlyNote)).toBeNull();
  });

  it("calls the unfiltered summaries with no params", async () => {
    auth.mockResolvedValue(null);

    await HeatmapPage({ searchParams: Promise.resolve({}) });

    expect(getHeatmapSummaries).toHaveBeenCalledWith();
    expect(getIssueTags).not.toHaveBeenCalled();
  });

  it("clamps rv=all for anonymous heatmap viewers", async () => {
    auth.mockResolvedValue(null);

    const tree = await HeatmapPage({
      searchParams: Promise.resolve({ rv: "all", st: "proposed" }),
    });

    expect(getHeatmapSummaries).toHaveBeenCalledWith(
      expect.objectContaining({ reviewState: "verified", statuses: ["PROPOSED"] })
    );
    const heatmap = findByType(tree, StateHeatmap);
    const props = heatmap!.props as { viewState: { rv: string }; dropped: string[] };
    expect(props.viewState.rv).toBe("verified");
    expect(props.dropped).toEqual(["rv=all"]);
  });

  it("filters summaries and passes the view state to the map", async () => {
    auth.mockResolvedValue(null);

    const tree = await HeatmapPage({
      searchParams: Promise.resolve({ st: "proposed", t: "coverage" }),
    });

    expect(getHeatmapSummaries).toHaveBeenCalledWith(
      expect.objectContaining({ statuses: ["PROPOSED"], tagIds: ["tag-cov"] })
    );
    const heatmap = findByType(tree, StateHeatmap);
    const props = heatmap!.props as { viewState: { st: string[] } };
    expect(props.viewState.st).toEqual(["proposed"]);
  });
});
