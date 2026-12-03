import { describe, expect, it } from "vitest";
import {
  BUILTIN_PRESETS,
  LOCAL_VIEWS_STORAGE_KEY,
  MAX_LOCAL_VIEWS,
  addLocalView,
  applySavedView,
  availablePresets,
  canonicalizeViewQuery,
  mergeViewQuery,
  normalizeLocalViewLibrary,
  readLocalViews,
  readViewId,
  removeLocalView,
  savedViewCreateSchema,
  savedViewHref,
  writeLocalViews,
  type LocalSavedView,
} from "./saved-views";
import { MAX_VIEW_QUERY_LENGTH, parseView, PILLARS } from "./view-state";

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    data,
  };
}

function localView(i: number): LocalSavedView {
  return { id: `local-${i}`, name: `View ${i}`, query: "st=passed", createdAt: new Date(i).toISOString() };
}

describe("built-in presets", () => {
  it("ships the four curated presets with canonical queries", () => {
    expect(BUILTIN_PRESETS.map((p) => p.name)).toEqual([
      "Campus SV/DV & Harassment",
      "Athletics & Coverage Disputes",
      "Active Enacted Law Only",
      "Title IX + ADA Intersection",
    ]);
    for (const preset of BUILTIN_PRESETS) {
      expect(canonicalizeViewQuery(preset.query)).toBe(preset.query);
      // Never collides with a Prisma cuid.
      expect(preset.id).toContain("-");
    }
  });

  it("only offers the ADA preset when the ADA pillar is enabled", () => {
    expect(availablePresets(["ix"]).map((p) => p.id)).not.toContain("preset-ix-ada");
    expect(availablePresets(["ix", "ada"]).map((p) => p.id)).toContain("preset-ix-ada");
  });

  it("parses each preset cleanly with every pillar enabled", () => {
    for (const preset of BUILTIN_PRESETS) {
      const { dropped } = parseView(new URLSearchParams(preset.query), {
        enabledPillars: PILLARS,
      });
      expect(dropped).toEqual([]);
    }
  });
});

describe("canonicalizeViewQuery", () => {
  it("drops unknown params and v, sorts lists, keeps rv for later clamping", () => {
    expect(canonicalizeViewQuery("?v=abc&st=effective,passed&bogus=1&rv=all&e=k12")).toBe(
      "e=k12&st=passed,effective&rv=all"
    );
  });

  it("rejects over-long input", () => {
    expect(canonicalizeViewQuery("t=" + "a".repeat(2100))).toBeNull();
  });

  it("rejects input exactly one over the cap instead of silently storing a blank view", () => {
    // Realistic long queries: many 64-char tag slugs. `parseView` measures the
    // percent-encoded length (commas become %2C), and so does this check.
    const slug = (i: number) => "x".repeat(63) + i.toString(36);
    const atCap = "t=" + Array.from({ length: 29 }, (_, i) => slug(i)).join(",");
    expect(new URLSearchParams(atCap).toString().length).toBeLessThanOrEqual(
      MAX_VIEW_QUERY_LENGTH
    );
    expect(canonicalizeViewQuery(atCap)).toBe(atCap);
    const overCap = "t=" + Array.from({ length: 30 }, (_, i) => slug(i)).join(",");
    expect(new URLSearchParams(overCap).toString().length).toBeGreaterThan(
      MAX_VIEW_QUERY_LENGTH
    );
    expect(canonicalizeViewQuery(overCap)).toBeNull();
    // The schema-level MAX+1 tolerance exists for a leading `?`.
    expect(canonicalizeViewQuery("?" + atCap)).toBe(atCap);
  });
});

describe("?v= resolution helpers", () => {
  it("lets explicit URL params override the saved view", () => {
    expect(
      mergeViewQuery("t=athletics&st=passed", { v: "x", j: "US,CA", st: "proposed" })
    ).toEqual({ t: "athletics", st: "proposed", j: "US,CA" });
  });

  it("keeps rv/sd from the saved view so parseView can clamp them later", () => {
    expect(mergeViewQuery("rv=all&sd=protective&st=passed", { v: "x" })).toEqual({
      rv: "all",
      sd: "protective",
      st: "passed",
    });
  });

  it("reads a bounded v id", () => {
    expect(readViewId({ v: " abc " })).toBe("abc");
    expect(readViewId({ v: ["a", "b"] })).toBe("a");
    expect(readViewId({ v: "" })).toBeNull();
    expect(readViewId({ v: "x".repeat(81) })).toBeNull();
    expect(readViewId({})).toBeNull();
  });

  it("applySavedView keeps the current columns unless the view has its own", () => {
    expect(applySavedView({ j: ["US", "TX"] }, "st=passed").state.j).toEqual(["US", "TX"]);
    expect(applySavedView({ j: ["US", "TX"] }, "j=CA,NY&st=passed").state.j).toEqual(["CA", "NY"]);
  });

  it("builds hrefs: ?v for server views, inline query for local views", () => {
    expect(
      savedViewHref("/", { id: "preset-enacted-law", kind: "builtin", query: "st=passed,effective" }, ["US", "CA"])
    ).toBe("/?v=preset-enacted-law&j=US,CA");
    expect(
      savedViewHref("/", { id: "abc", kind: "shared", query: "j=TX,NY&st=passed" }, ["US", "CA"])
    ).toBe("/?v=abc");
    expect(savedViewHref("/", { id: "local-1", kind: "local", query: "e=k12" }, ["US"])).toBe(
      "/?e=k12&j=US"
    );
    expect(savedViewHref("/", { id: "local-2", kind: "local", query: "" }, [])).toBe("/");
  });
});

describe("local view library", () => {
  it("normalizes untrusted data: bad entries, duplicates, cap", () => {
    const raw = {
      version: 1,
      views: [
        { id: "a", name: " Mine ", query: "st=passed&junk=1", createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "a", name: "dupe", query: "" },
        { id: "", name: "no id", query: "" },
        { id: "b", name: "no query" },
        "garbage",
        ...Array.from({ length: 40 }, (_, i) => localView(i)),
      ],
    };
    const lib = normalizeLocalViewLibrary(raw);
    expect(lib.views).toHaveLength(MAX_LOCAL_VIEWS);
    expect(lib.views[0]).toEqual({
      id: "a",
      name: "Mine",
      query: "st=passed",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    expect(normalizeLocalViewLibrary(null).views).toEqual([]);
    expect(normalizeLocalViewLibrary({ views: "nope" }).views).toEqual([]);
  });

  it("reads and writes titleix:views:v1, surviving corrupt or missing storage", () => {
    const storage = memoryStorage();
    expect(readLocalViews(storage)).toEqual([]);
    expect(writeLocalViews(storage, [localView(1)])).toBe(true);
    expect(JSON.parse(storage.data.get(LOCAL_VIEWS_STORAGE_KEY)!)).toEqual({
      version: 1,
      views: [localView(1)],
    });
    expect(readLocalViews(storage)).toEqual([localView(1)]);

    expect(readLocalViews(memoryStorage({ [LOCAL_VIEWS_STORAGE_KEY]: "{not json" }))).toEqual([]);
    expect(readLocalViews(null)).toEqual([]);
    expect(writeLocalViews(null, [])).toBe(false);
    const throwing = { setItem: () => { throw new Error("quota"); } };
    expect(writeLocalViews(throwing, [localView(1)])).toBe(false);
  });

  it("adds (prepending, canonicalized) and refuses when full instead of evicting", () => {
    const now = new Date("2026-12-03T00:00:00.000Z");
    const added = addLocalView([localView(1)], { name: " Campus ", query: "?st=effective,passed" }, { now, id: "local-x" });
    expect(added).toEqual({
      ok: true,
      view: { id: "local-x", name: "Campus", query: "st=passed,effective", createdAt: now.toISOString() },
      views: [
        { id: "local-x", name: "Campus", query: "st=passed,effective", createdAt: now.toISOString() },
        localView(1),
      ],
    });

    const full = Array.from({ length: MAX_LOCAL_VIEWS }, (_, i) => localView(i));
    const refused = addLocalView(full, { name: "one more", query: "" });
    expect(refused.ok).toBe(false);

    expect(addLocalView([], { name: "  ", query: "" }).ok).toBe(false);
    expect(removeLocalView([localView(1), localView(2)], "local-1")).toEqual([localView(2)]);
  });

  it("generates ids when none is given", () => {
    const added = addLocalView([], { name: "x", query: "" });
    expect(added.ok && added.view.id.startsWith("local-")).toBe(true);
  });

  it("refuses saving the exact same view twice but allows reusing a name", () => {
    const views = [localView(1)]; // name "View 1", query "st=passed"
    const dup = addLocalView(views, { name: "View 1", query: "st=passed" });
    expect(dup.ok).toBe(false);
    expect(!dup.ok && dup.error).toBe("You already saved this exact view in this browser.");

    const renamed = addLocalView(views, { name: "View 1", query: "st=enjoined" }, { id: "local-z" });
    expect(renamed.ok).toBe(true);
    const sameName = addLocalView([], { name: "View 1", query: "st=passed" }, { id: "local-y" });
    expect(sameName.ok).toBe(true);
  });
});

describe("savedViewCreateSchema", () => {
  it("trims names and rejects unknown keys", () => {
    const ok = savedViewCreateSchema.safeParse({ name: "  Mine ", query: "st=passed" });
    expect(ok.success && ok.data.name).toBe("Mine");
    expect(savedViewCreateSchema.safeParse({ name: "", query: "" }).success).toBe(false);
    expect(savedViewCreateSchema.safeParse({ name: "a", query: "", ownerId: "x" }).success).toBe(false);
  });
});
