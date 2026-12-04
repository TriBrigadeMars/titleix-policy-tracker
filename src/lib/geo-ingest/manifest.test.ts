import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  GeoManifestError,
  loadAllGeoManifests,
  loadGeoManifest,
  parseGeoManifest,
} from "./manifest";

const EXPECTED_SLUGS = [
  "acs-disability",
  "cdc-dhds",
  "cejst-pedp",
  "chr-2025",
  "city-health-dashboard",
  "clery-ipeds",
  "crdc-lea",
  "crt-forward",
  "dhs-program",
  "dol-ofccp",
  "eeoc-charges",
  "eji-2024",
  "fbi-cde",
  "hrsa-hpsa",
  "nisvs-2016-17",
  "ocr-pending",
  "svi-2022",
  "un-sdg-521",
  "who-vaw",
  "yrbss",
];

const GLOBAL_COUNTRY_SLUGS = ["dhs-program", "un-sdg-521", "who-vaw"];

const NON_REDISTRIBUTABLE = new Set([
  "chr-2025",
  "city-health-dashboard",
  "crt-forward",
  // Global sources: redistribution terms not yet verified.
  ...GLOBAL_COUNTRY_SLUGS,
]);

function base(): Record<string, unknown> {
  return {
    slug: "test-set",
    name: "Test",
    sourceAgency: "Agency",
    sourceUrl: "https://example.gov/data",
    license: null,
    redistributable: true,
    description: null,
    defaultScale: "STATE",
    pillars: ["title_ix"],
    metrics: [
      {
        code: "m_one",
        label: "M one",
        unit: "percent",
        measureType: "SURVEY_PREVALENCE",
        higherIsWorse: true,
        interpretation: null,
        description: null,
        isDefault: true,
        sourceColumn: null,
      },
    ],
    frozenAt: null,
    isCommunityMirror: false,
    provenanceNote: null,
    release: { label: "2024", vintage: "2024", releasedAt: null },
  };
}

function withMetric(patch: Record<string, unknown>): Record<string, unknown> {
  const m = base();
  m.metrics = [{ ...(m.metrics as Record<string, unknown>[])[0], ...patch }];
  return m;
}

describe("checked-in datasets/*.json manifests", () => {
  const all = loadAllGeoManifests();

  it("loads all twenty checked-in manifests and each slug matches its file name", () => {
    expect([...all.keys()]).toEqual(EXPECTED_SLUGS);
  });

  it("never claims a direction for reported-incident metrics", () => {
    for (const m of all.values()) {
      for (const metric of m.metrics) {
        if (metric.measureType === "REPORTED_INCIDENT") expect(metric.higherIsWorse).toBeNull();
      }
    }
    for (const slug of [
      "clery-ipeds",
      "fbi-cde",
      "crdc-lea",
      "cdc-dhds",
      "acs-disability",
      "eeoc-charges",
      "dol-ofccp",
    ]) {
      expect(all.get(slug)!.metrics.every((x) => x.higherIsWorse === null)).toBe(true);
    }
  });

  it("records the dataset-level facts the blueprint requires", () => {
    expect(all.get("chr-2025")!.redistributable).toBe(false);
    expect(all.get("city-health-dashboard")!.redistributable).toBe(false);
    expect(all.get("crt-forward")!.redistributable).toBe(false);
    for (const slug of EXPECTED_SLUGS.filter((s) => !NON_REDISTRIBUTABLE.has(s))) {
      expect(all.get(slug)!.redistributable, slug).toBe(true);
    }
    expect(all.get("cejst-pedp")!.isCommunityMirror).toBe(true);
    expect(all.get("cejst-pedp")!.frozenAt).toBe("2025-01-22T00:00:00.000Z");
    expect(all.get("ocr-pending")!.frozenAt).toBe("2025-01-14T00:00:00.000Z");
    expect(all.get("crdc-lea")!.pillars).toEqual(["title_ix", "title_vi", "ada_504"]);
    expect(all.get("crdc-lea")!.defaultScale).toBe("LEA");
    expect(all.get("crdc-lea")!.metrics.filter((m) => m.code.startsWith("crdc_504_"))).toHaveLength(3);
    expect(all.get("cdc-dhds")!.pillars).toEqual(["ada_504"]);
    expect(all.get("cdc-dhds")!.defaultScale).toBe("STATE");
    expect(all.get("cdc-dhds")!.metrics.every((m) => m.measureType === "SURVEY_PREVALENCE")).toBe(true);
    expect(all.get("acs-disability")!.pillars).toEqual(["ada_504"]);
    expect(all.get("acs-disability")!.defaultScale).toBe("STATE");
    expect(
      all.get("acs-disability")!.metrics.filter((m) => m.measureType === "SURVEY_PREVALENCE")
    ).toHaveLength(2);
    expect(all.get("clery-ipeds")!.defaultScale).toBe("CAMPUS");
    expect(all.get("svi-2022")!.metrics.every((x) => x.measureType === "COMPOSITE_INDEX")).toBe(true);
    expect(all.get("nisvs-2016-17")!.metrics.every((x) => x.measureType === "SURVEY_PREVALENCE")).toBe(true);
    expect(all.get("yrbss")!.metrics.every((x) => x.measureType === "SURVEY_PREVALENCE")).toBe(true);
    expect(all.get("ocr-pending")!.metrics.every((x) => x.measureType === "ENFORCEMENT_PROCESS")).toBe(true);
    expect(all.get("fbi-cde")!.metrics.every((x) => x.measureType === "REPORTED_INCIDENT")).toBe(true);
    expect(all.get("crdc-lea")!.metrics.every((x) => x.measureType === "ADMIN_COUNT")).toBe(true);
  });

  it("keeps the global SV/DV datasets at COUNTRY scale only", () => {
    for (const slug of GLOBAL_COUNTRY_SLUGS) {
      const m = all.get(slug)!;
      expect(m.defaultScale, slug).toBe("COUNTRY");
      expect(m.pillars, slug).toEqual(["title_ix"]);
      expect(m.metrics.every((x) => x.measureType === "SURVEY_PREVALENCE" && x.higherIsWorse === true), slug).toBe(true);
      expect(m.metrics.every((x) => x.unit === "percent"), slug).toBe(true);
    }
    const nonCountry = [...all.values()].filter((m) => !GLOBAL_COUNTRY_SLUGS.includes(m.slug));
    expect(nonCountry.every((m) => m.defaultScale !== "COUNTRY")).toBe(true);
  });

  it("has exactly one default metric per dataset", () => {
    for (const m of all.values()) {
      expect(m.metrics.filter((x) => x.isDefault), m.slug).toHaveLength(1);
    }
  });
});

describe("parseGeoManifest", () => {
  it("accepts a valid manifest and fills defaults", () => {
    const raw = base();
    delete (raw.metrics as Record<string, unknown>[])[0].sourceColumn;
    const m = parseGeoManifest(raw);
    expect(m.metrics[0].sourceColumn).toBeNull();
    expect(m.slug).toBe("test-set");
  });

  it.each([
    ["non-kebab slug", { slug: "Bad_Slug" }],
    ["http source URL", { sourceUrl: "http://example.gov/data" }],
    ["unknown scale", { defaultScale: "GALAXY" }],
    ["unknown pillar", { pillars: ["title_xx"] }],
    ["empty pillars", { pillars: [] }],
    ["duplicate pillars", { pillars: ["title_ix", "title_ix"] }],
    ["bad frozenAt", { frozenAt: "January 14" }],
    ["missing redistributable", { redistributable: undefined }],
    ["unknown key", { extra: 1 }],
    ["community mirror without provenance", { isCommunityMirror: true, provenanceNote: null }],
  ])("rejects %s", (_label, patch) => {
    expect(() => parseGeoManifest({ ...base(), ...patch })).toThrow(GeoManifestError);
  });

  it("rejects a reported-incident metric that claims a direction", () => {
    expect(() =>
      parseGeoManifest(withMetric({ measureType: "REPORTED_INCIDENT", higherIsWorse: true }))
    ).toThrow(/higherIsWorse to null/);
    expect(() =>
      parseGeoManifest(withMetric({ measureType: "REPORTED_INCIDENT", higherIsWorse: false }))
    ).toThrow(GeoManifestError);
  });

  it("rejects a directional metric in an incident-source dataset (CRDC)", () => {
    const raw = withMetric({ measureType: "ADMIN_COUNT", higherIsWorse: true });
    raw.slug = "crdc-lea";
    expect(() => parseGeoManifest(raw)).toThrow(/higherIsWorse/);
  });

  it("rejects duplicate metric codes and multiple defaults", () => {
    const raw = base();
    const metric = (raw.metrics as Record<string, unknown>[])[0];
    raw.metrics = [metric, { ...metric }];
    expect(() => parseGeoManifest(raw)).toThrow(/duplicate metric code/);
    raw.metrics = [metric, { ...metric, code: "m_two" }];
    expect(() => parseGeoManifest(raw)).toThrow(/at most one metric/);
  });
});

describe("loadGeoManifest", () => {
  it("rejects a manifest whose slug differs from its file name", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "geo-manifest-"));
    try {
      fs.writeFileSync(path.join(dir, "other-name.json"), JSON.stringify(base()));
      expect(() => loadGeoManifest("other-name", dir)).toThrow(/file name/);
      fs.writeFileSync(path.join(dir, "test-set.json"), JSON.stringify(base()));
      expect(loadGeoManifest("test-set", dir).slug).toBe("test-set");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects path-like slugs", () => {
    expect(() => loadGeoManifest("../package")).toThrow(GeoManifestError);
  });
});
