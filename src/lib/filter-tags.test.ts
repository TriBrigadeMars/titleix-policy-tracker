import { describe, expect, it } from "vitest";
import { orderFilterTags } from "./filter-tags";

describe("orderFilterTags", () => {
  it("orders by pillar, then sortOrder, with children right after their parent", () => {
    const rows = [
      { id: "7", slug: "t7-coverage", sortOrder: 1, pillarId: "title_vii", parentId: null },
      { id: "dv", slug: "dating-dv-stalking", sortOrder: 2, pillarId: "title_ix", parentId: "h" },
      { id: "h", slug: "harassment", sortOrder: 4, pillarId: "title_ix", parentId: null },
      { id: "c", slug: "coverage", sortOrder: 1, pillarId: "title_ix", parentId: null },
      { id: "sa", slug: "campus-sa-clery", sortOrder: 1, pillarId: "title_ix", parentId: "h" },
      { id: "orphan", slug: "orphan", sortOrder: 9, pillarId: "title_ix", parentId: "missing" },
    ];
    expect(orderFilterTags(rows, ["title_ix", "title_vii"]).map((r) => r.slug)).toEqual([
      "coverage",
      "harassment",
      "campus-sa-clery",
      "dating-dv-stalking",
      "orphan",
      "t7-coverage",
    ]);
  });
});
