import { describe, expect, it } from "vitest";
import {
  INSTRUMENT_STATUS_VALUES,
  INSTRUMENT_TYPE_VALUES,
  MAX_VIEW_QUERY_LENGTH,
  PILLARS,
  activeFilterChips,
  buildViewHref,
  countActiveFilters,
  defaultViewState,
  isDefaultFilters,
  parseView,
  resetFilters,
  serializeView,
  viewStateToFilter,
  KNOWN_SOURCES,
  pillarTokenForId,
  sourcesWithoutDemo,
  statusPresetFor,
  type ViewState,
  customLayerValue,
  parseCustomLayer,
} from "./view-state";

const CATALOG = ["coverage", "athletics", "grievance", "harassment"];

function view(patch: Partial<ViewState> = {}): ViewState {
  return { ...defaultViewState(), ...patch };
}

describe("vocabulary", () => {
  it("derives upper-case enum values from the lower-case arrays", () => {
    expect(INSTRUMENT_STATUS_VALUES).toEqual([
      "PROPOSED",
      "PASSED",
      "EFFECTIVE",
      "ENJOINED",
      "FAILED",
      "VETOED",
      "REPEALED",
    ]);
    expect(INSTRUMENT_TYPE_VALUES).toEqual([
      "BILL",
      "STATUTE",
      "REGULATION",
      "GUIDANCE",
      "EXECUTIVE_ORDER",
      "LITIGATION",
      "ORDINANCE",
    ]);
  });
});

describe("parseView", () => {
  it("returns defaults for an empty query", () => {
    expect(parseView(new URLSearchParams())).toEqual({
      state: defaultViewState(),
      dropped: [],
    });
  });

  it("accepts a Next searchParams record with array values", () => {
    const { state, dropped } = parseView({
      j: ["US", "ca"],
      st: ["passed", "Enjoined"],
      it: "statute",
      other: undefined,
    });
    expect(state.j).toEqual(["US", "CA"]);
    expect(state.st).toEqual(["passed", "enjoined"]);
    expect(state.it).toEqual(["statute"]);
    expect(dropped).toEqual([]);
  });

  it("keeps j in column order and caps it at 8", () => {
    const { state, dropped } = parseView(
      new URLSearchParams("j=TX,US,CA,NY,FL,WA,OR,IL,MI,OH")
    );
    expect(state.j).toEqual(["TX", "US", "CA", "NY", "FL", "WA", "OR", "IL"]);
    expect(dropped).toEqual(["j=MI", "j=OH"]);
  });

  it("defaults p to ix and maps the title-ix alias", () => {
    expect(parseView(new URLSearchParams("p=title-ix")).state.p).toEqual(["ix"]);
    const bad = parseView(new URLSearchParams("p=xyz"));
    expect(bad.state.p).toEqual(["ix"]);
    expect(bad.dropped).toEqual(["p=xyz"]);
  });

  it("drops Phase 0-unsupported pillars instead of treating them as an active filter", () => {
    for (const raw of ["vi", "vii", "ada", "vi,vii,ada"]) {
      const { state, dropped } = parseView(new URLSearchParams(`p=${raw}`));
      expect(state.p).toEqual(["ix"]);
      expect(isDefaultFilters(state)).toBe(true);
      expect(dropped.length).toBeGreaterThan(0);
      expect(dropped.every((d) => d.startsWith("p="))).toBe(true);
      expect(activeFilterChips(state).some((c) => c.id.startsWith("p:"))).toBe(
        false
      );
    }
    const mixed = parseView(new URLSearchParams("p=ix,vi,ada"));
    expect(mixed.state.p).toEqual(["ix"]);
    expect(mixed.dropped).toEqual(["p=vi", "p=ada"]);
    expect(activeFilterChips(mixed.state)).toEqual([]);
  });

  it("accepts every pillar when enabledPillars lists them (Phase 1)", () => {
    const { state, dropped } = parseView(new URLSearchParams("p=ada,vi"), {
      enabledPillars: PILLARS,
    });
    expect(state.p).toEqual(["vi", "ada"]);
    expect(dropped).toEqual([]);
    expect(activeFilterChips(state).map((c) => c.label)).toEqual([
      "Pillar: Title VI",
      "Pillar: ADA / Section 504",
    ]);
  });

  it("keeps j column order for repeated keys and upper-cases codes", () => {
    const params = new URLSearchParams();
    params.append("j", "tx");
    params.append("j", "US,tx,ca");
    const { state } = parseView(params);
    expect(state.j).toEqual(["TX", "US", "CA"]);
  });

  it("uses last-wins for repeated scalar tl and rv params", () => {
    const params = new URLSearchParams();
    params.append("tl", "and");
    params.append("tl", "or");
    params.append("rv", "all");
    params.append("rv", "verified");
    const { state, dropped } = parseView(params, { role: "EDITOR" });
    expect(state.tl).toBe("or");
    expect(state.rv).toBe("verified");
    expect(dropped).toEqual([]);
  });

  it("drops malformed tags, including markup, instead of keeping them", () => {
    const { state, dropped } = parseView(
      new URLSearchParams("t=<script>alert(1)</script>,coverage"),
      { tagCatalog: CATALOG }
    );
    expect(state.t).toEqual(["coverage"]);
    expect(dropped).toEqual(["t=<script>alert(1)</script>"]);
  });

  it("validates tags against the catalog and sorts by catalog order", () => {
    const { state, dropped } = parseView(
      new URLSearchParams("t=harassment,nope,coverage"),
      { tagCatalog: CATALOG }
    );
    expect(state.t).toEqual(["coverage", "harassment"]);
    expect(dropped).toEqual(["t=nope"]);
  });

  it("parses tl and drops invalid values", () => {
    expect(
      parseView(new URLSearchParams("t=coverage,athletics&tl=AND"), {
        tagCatalog: CATALOG,
      }).state.tl
    ).toBe("and");
    const bad = parseView(new URLSearchParams("t=coverage,athletics&tl=xor"), {
      tagCatalog: CATALOG,
    });
    expect(bad.state.tl).toBe("or");
    expect(bad.dropped).toEqual(["tl=xor"]);
  });

  it("ignores tag logic unless at least two tags are selected", () => {
    expect(parseView(new URLSearchParams("tl=and")).state.tl).toBe("or");
    expect(
      parseView(new URLSearchParams("t=coverage&tl=and"), { tagCatalog: CATALOG }).state.tl
    ).toBe("or");
    expect(
      parseView(new URLSearchParams("t=coverage,athletics&tl=and"), {
        tagCatalog: CATALOG,
      }).state.tl
    ).toBe("and");
    expect(serializeView(view({ tl: "and", t: ["coverage"] }))).toBe("t=coverage");
    expect(activeFilterChips(view({ tl: "and" }))).toEqual([]);
  });

  it("drops unknown statuses and types instead of throwing", () => {
    const { state, dropped } = parseView(
      new URLSearchParams("st=passed,maybe&it=bill,court_order")
    );
    expect(state.st).toEqual(["passed"]);
    expect(state.it).toEqual(["bill"]);
    expect(dropped).toEqual(["it=court_order", "st=maybe"]);
  });

  it("clamps rv=all to verified for anonymous users and readers", () => {
    for (const role of [undefined, null, "READER"]) {
      const { state, dropped } = parseView(new URLSearchParams("rv=all"), {
        role,
      });
      expect(state.rv).toBe("verified");
      expect(dropped).toEqual(["rv=all"]);
    }
  });

  it("allows rv=all for editors and admins", () => {
    for (const role of ["EDITOR", "ADMIN"]) {
      const { state, dropped } = parseView(new URLSearchParams("rv=all"), {
        role,
      });
      expect(state.rv).toBe("all");
      expect(dropped).toEqual([]);
    }
  });

  it("normalizes and validates sources", () => {
    const { state, dropped } = parseView(
      new URLSearchParams("src=LegiScan,congress,bad source!")
    );
    expect(state.src).toEqual(["congress", "legiscan"]);
    expect(dropped).toEqual(["src=bad source!"]);
  });

  it("resets non-j filters when the raw query is over the cap", () => {
    const params = new URLSearchParams();
    params.set("j", "US,CA");
    params.set("src", "x".repeat(MAX_VIEW_QUERY_LENGTH));
    const { state, dropped } = parseView(params);
    expect(state).toEqual(view({ j: ["US", "CA"] }));
    expect(dropped).toEqual(["query too long; filters reset"]);
  });
});

describe("serializeView", () => {
  it("omits defaults entirely", () => {
    expect(serializeView(defaultViewState())).toBe("");
  });

  it("keeps the legacy j format with literal commas", () => {
    expect(serializeView(view({ j: ["US", "CA"] }))).toBe("j=US,CA");
  });

  it("uses fixed key order and catalog-sorted lists", () => {
    expect(
      serializeView(
        view({
          j: ["TX", "US"],
          p: ["ada", "ix"],
          t: ["harassment", "athletics"],
          tl: "and",
          it: ["statute", "bill"],
          st: ["repealed", "proposed"],
          rv: "all",
          src: ["legiscan", "congress"],
        }),
        { tagCatalog: CATALOG }
      )
    ).toBe(
      "j=TX,US&p=ix,ada&t=athletics,harassment&tl=and&it=bill,statute&st=proposed,repealed&rv=all&src=congress,legiscan"
    );
  });

  it("round-trips through parseView", () => {
    const state = view({
      j: ["US", "NY"],
      st: ["enjoined"],
      t: ["athletics"],
      src: ["fixture"],
    });
    const parsed = parseView(new URLSearchParams(serializeView(state)), {
      tagCatalog: CATALOG,
    });
    expect(parsed).toEqual({ state, dropped: [] });
  });

  it("falls back to j only when the output would exceed the cap", () => {
    const tags = Array.from({ length: 40 }, (_, i) => `tag-${"x".repeat(55)}-${i}`);
    expect(serializeView(view({ j: ["US", "CA"], t: tags, l: "user:ds1" }))).toBe("j=US,CA");
    expect(
      serializeView(
        view({
          j: ["US", "CA"],
          t: tags,
          e: ["k12", "postsec"],
          sd: ["protective", "restrictive"],
        })
      )
    ).toBe("j=US,CA");
  });

  it("falls back to the bare default when j alone would exceed the cap", () => {
    // Only reachable for a hand-built state (parseView caps j at 8 codes of
    // 64 chars); the serializer must never emit an over-cap query string.
    const codes = Array.from(
      { length: 40 },
      (_, i) => `JURISDICTION-${i}`.padEnd(60, "x")
    );
    expect(codes.join(",").length).toBeGreaterThan(MAX_VIEW_QUERY_LENGTH);
    expect(serializeView(view({ j: codes, st: ["passed"] }))).toBe("");
  });

  it("encodes list values so a later parse cannot treat them as extra keys", () => {
    expect(serializeView(view({ src: ["a&b=c"] }))).toBe("src=a%26b%3Dc");
    const parsed = parseView(new URLSearchParams("src=a%26b%3Dc"));
    expect(parsed.state.src).toEqual([]);
    expect(parsed.dropped).toEqual(["src=a&b=c"]);
  });
});

describe("buildViewHref", () => {
  it("returns the bare pathname for defaults", () => {
    expect(buildViewHref("/", defaultViewState())).toBe("/");
  });

  it("patches j while preserving other params", () => {
    const state = view({ j: ["US", "CA"], st: ["passed"], it: ["bill"] });
    expect(buildViewHref("/", state, { j: ["US", "TX", "NY"] })).toBe(
      "/?j=US,TX,NY&it=bill&st=passed"
    );
    expect(buildViewHref("/", state, { j: [] })).toBe("/?it=bill&st=passed");
  });

  it("removing the last active chip yields the clean default URL", () => {
    const state = view({ j: ["US", "CA"], st: ["passed"] });
    const chips = activeFilterChips(state);
    expect(chips).toHaveLength(1);
    // j survives; no trailing "?" and no leftover params.
    expect(buildViewHref("/", state, chips[0].patch)).toBe("/?j=US,CA");

    const tagState = view({ t: ["coverage"] });
    const tagChips = activeFilterChips(tagState);
    expect(tagChips).toHaveLength(1);
    expect(buildViewHref("/heatmap", tagState, tagChips[0].patch)).toBe(
      "/heatmap"
    );
  });
});

describe("filter helpers", () => {
  it("detects default filters regardless of j", () => {
    expect(isDefaultFilters(view({ j: ["US", "CA"] }))).toBe(true);
    expect(isDefaultFilters(view({ tl: "and" }))).toBe(true);
    expect(isDefaultFilters(view({ st: ["passed"] }))).toBe(false);
    expect(isDefaultFilters(view({ rv: "all" }))).toBe(false);
  });

  it("counts active filter values", () => {
    expect(countActiveFilters(defaultViewState())).toBe(0);
    expect(
      countActiveFilters(view({ st: ["passed", "effective"], tl: "and" }))
    ).toBe(2);
    expect(
      countActiveFilters(
        view({ t: ["coverage", "athletics"], tl: "and", st: ["passed"] })
      )
    ).toBe(4);
  });

  it("resetFilters keeps only j", () => {
    expect(
      resetFilters(view({ j: ["US", "CA"], st: ["passed"], rv: "all" }))
    ).toEqual(view({ j: ["US", "CA"] }));
  });

  it("builds removable chips with patches that remove one value", () => {
    const state = view({ st: ["passed", "enjoined"], t: ["athletics"] });
    const chips = activeFilterChips(state, new Map([["athletics", "Athletics"]]));
    expect(chips.map((c) => c.label)).toEqual([
      "Issue: Athletics",
      "Status: Passed",
      "Status: Enjoined",
    ]);
    expect(chips[2].description).toBe("Status is Enjoined");
    expect(chips[2].patch).toEqual({ st: ["passed"] });
  });

  it("maps a view to query filters with resolved tag ids", () => {
    expect(
      viewStateToFilter(
        view({
          st: ["passed"],
          it: ["statute"],
          t: ["athletics", "coverage"],
          tl: "and",
          src: ["legiscan"],
        }),
        [
          { id: "tag-ath", slug: "athletics" },
          { id: "tag-cov", slug: "coverage" },
        ]
      )
    ).toEqual({
      statuses: ["PASSED"],
      types: ["STATUTE"],
      sources: ["legiscan"],
      reviewState: "verified",
      tagIds: ["tag-ath", "tag-cov"],
      tagLogic: "and",
    });
  });
});

describe("setting (e) and stance (sd)", () => {
  it("parses settings and keeps them in catalog order", () => {
    const { state, dropped } = parseView(
      new URLSearchParams("e=employment,k12,daycare")
    );
    expect(state.e).toEqual(["k12", "employment"]);
    expect(dropped).toEqual(["e=daycare"]);
  });

  it("drops stance unless stanceEnabled", () => {
    const off = parseView(new URLSearchParams("sd=protective"));
    expect(off.state.sd).toEqual([]);
    expect(off.dropped).toEqual(["sd=protective"]);

    const on = parseView(new URLSearchParams("sd=uncoded,protective,meh"), {
      stanceEnabled: true,
    });
    expect(on.state.sd).toEqual(["protective", "uncoded"]);
    expect(on.dropped).toEqual(["sd=meh"]);
  });

  it("round-trips e and sd in a fixed key order", () => {
    const state = view({
      j: ["US", "CA"],
      t: ["athletics"],
      e: ["postsec"],
      st: ["passed"],
      sd: ["restrictive"],
    });
    const query = serializeView(state, { tagCatalog: CATALOG });
    expect(query).toBe("j=US,CA&t=athletics&e=postsec&st=passed&sd=restrictive");
    expect(
      parseView(new URLSearchParams(query), { tagCatalog: CATALOG, stanceEnabled: true }).state
    ).toEqual(state);
  });

  it("counts, chips and resets e / sd", () => {
    const state = view({ e: ["k12"], sd: ["procedural"] });
    expect(isDefaultFilters(state)).toBe(false);
    expect(countActiveFilters(state)).toBe(2);
    const chips = activeFilterChips(state);
    expect(chips.map((c) => c.label)).toEqual([
      "Setting: K-12",
      "Stance: Procedural",
    ]);
    expect(chips[0].patch).toEqual({ e: [] });
    expect(resetFilters(state)).toEqual(defaultViewState());
  });

  it("labels expanded instrument types readably", () => {
    const chips = activeFilterChips(view({ it: ["executive_order"] }));
    expect(chips[0].label).toBe("Type: Executive order");
  });
});

describe("status presets and sources", () => {
  it("recognizes each quick preset regardless of order", () => {
    expect(statusPresetFor([])).toBe("all");
    expect(statusPresetFor(["effective", "passed"])).toBe("law");
    expect(statusPresetFor(["proposed"])).toBe("pending");
    expect(statusPresetFor(["enjoined"])).toBe("court");
    expect(statusPresetFor(["repealed", "failed", "vetoed"])).toBe("dead");
    expect(statusPresetFor(["passed"])).toBe("custom");
  });

  it("hides demo data by listing every real source", () => {
    expect(sourcesWithoutDemo(KNOWN_SOURCES)).toEqual([
      "congress",
      "federalregister",
      "legiscan",
      "openstates",
    ]);
  });

  it("maps canonical pillar ids back to URL tokens", () => {
    expect(pillarTokenForId("ada_504")).toBe("ada");
    expect(pillarTokenForId("title_ix")).toBe("ix");
    expect(pillarTokenForId("nope")).toBeNull();
  });
});

describe("custom overlay layer (l=user:<id>)", () => {
  it("parses a well-formed user layer and normalizes the prefix", () => {
    expect(parseCustomLayer("user:ckabc123")).toBe("ckabc123");
    expect(parseCustomLayer(" USER:ck_a-1 ")).toBe("ck_a-1");
    const { state, dropped } = parseView({ l: "User:ckabc123" });
    expect(state.l).toBe("user:ckabc123");
    expect(dropped).toEqual([]);
  });

  it("drops malformed layers instead of keeping them", () => {
    for (const bad of [
      "ckabc",
      "user:",
      "user:a/b",
      "user:<x>",
      "user:a.b",
      "user:abc&p=vi",
      "user:..",
      "metric:abc",
      `user:${"a".repeat(65)}`,
    ]) {
      expect(parseCustomLayer(bad)).toBeNull();
      const { state, dropped } = parseView({ l: bad });
      expect(state.l).toBeUndefined();
      expect(dropped).toEqual([`l=${bad}`]);
    }
  });

  it("drops l with other non-j filters when the raw query is over the cap", () => {
    const params = new URLSearchParams();
    params.set("j", "US,CA");
    params.set("l", "user:ds1");
    params.set("src", "x".repeat(MAX_VIEW_QUERY_LENGTH));
    const { state, dropped } = parseView(params);
    expect(state).toEqual(view({ j: ["US", "CA"] }));
    expect(state.l).toBeUndefined();
    expect(dropped).toEqual(["query too long; filters reset"]);
  });

  it("leaves the default state untouched when absent or blank", () => {
    expect(parseView({}).state).toEqual(defaultViewState());
    expect("l" in parseView({ l: "" }).state).toBe(false);
  });

  it("is not a filter: defaults, counts and reset ignore it", () => {
    const state: ViewState = { ...defaultViewState(), l: "user:ds1" };
    expect(isDefaultFilters(state)).toBe(true);
    expect(countActiveFilters(state)).toBe(0);
    expect(activeFilterChips(state)).toEqual([]);
    expect(resetFilters({ ...state, st: ["passed"] }).l).toBe("user:ds1");
  });

  it("serializes after every filter and round-trips with multi-pillar views", () => {
    const { state } = parseView(
      { j: "US,CA", p: "vi,ix,ada", st: "passed", l: "user:ds1" },
      { enabledPillars: PILLARS }
    );
    expect(state.p).toEqual(["ix", "vi", "ada"]);
    const query = serializeView(state);
    expect(query).toBe("j=US,CA&p=ix,vi,ada&st=passed&l=user:ds1");
    expect(parseView(new URLSearchParams(query), { enabledPillars: PILLARS }).state).toEqual(state);
    expect(buildViewHref("/heatmap", state, { l: undefined })).toBe("/heatmap?j=US,CA&p=ix,vi,ada&st=passed");
  });

  it("never serializes a hand-built invalid layer", () => {
    expect(serializeView({ ...defaultViewState(), l: "user:../x" })).toBe("");
    expect(customLayerValue("abc")).toBe("user:abc");
  });

  it("accounts for %2C expansion so serialized links near MAX_VIEW_QUERY_LENGTH round-trip", () => {
    // 32 tags of length 60 → literal query < 2000, but URLSearchParams (%2C) > 2000.
    const longTags = Array.from({ length: 32 }, (_, i) => `t${String(i).padStart(2, "0")}-${"a".repeat(56)}`);
    const query = serializeView(view({ j: ["US", "CA"], t: longTags }));
    expect(new URLSearchParams(query).toString().length).toBeLessThanOrEqual(MAX_VIEW_QUERY_LENGTH);
    const reparsed = parseView(new URLSearchParams(query));
    expect(reparsed.dropped).toEqual([]);
    expect(reparsed.state.j).toEqual(["US", "CA"]);
  });
});
