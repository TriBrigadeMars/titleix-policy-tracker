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
}));

vi.mock("@/lib/auth", () => ({ auth }));
vi.mock("@/lib/queries", () => ({
  getJurisdictions,
  getHeatmapSummaries,
  getIssueTags,
  getDefaultComparisonCodes,
  getPublicFreshness,
  getInstrumentsForComparison,
  getCellNotesForComparison,
  getComparisonFilterSummary,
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

describe("public comparison matrix page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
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
