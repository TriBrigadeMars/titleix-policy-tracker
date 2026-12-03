import { beforeEach, describe, expect, it, vi } from "vitest";

const { findUnique, upsert } = vi.hoisted(() => ({
  findUnique: vi.fn(),
  upsert: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: { appFeatureConfig: { findUnique, upsert } },
}));

import {
  DEFAULT_STORED_FEATURE_CONFIG,
  computeEffectiveConfig,
  featureConfigPatchSchema,
  getFeatureConfig,
  normalizeStoredFeatureConfig,
  parseFeatureCeiling,
  updateFeatureConfig,
} from "./feature-config";

const ALL_ON = {
  enabledPillars: ["title_ix", "title_vi", "title_vii", "ada_504"],
  stanceEnabled: true,
  geoEnabled: true,
  libraryEnabled: true,
  customImportsEnabled: true,
  nibrsCoverageFloor: 0.8,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("parseFeatureCeiling", () => {
  it("has no ceiling when TITLEIX_MODULES is unset or blank", () => {
    expect(parseFeatureCeiling({})).toEqual({
      pillars: null,
      modules: null,
      networkLayers: true,
      unknown: [],
    });
    expect(parseFeatureCeiling({ TITLEIX_MODULES: "  " }).pillars).toBeNull();
  });

  it("accepts pillar tokens, canonical ids and modules; reports unknowns", () => {
    expect(
      parseFeatureCeiling({ TITLEIX_MODULES: "ix, title-vii,ADA,stance,geo,warp" })
    ).toEqual({
      pillars: ["title_ix", "title_vii", "ada_504"],
      modules: ["stance", "geo"],
      networkLayers: true,
      unknown: ["warp"],
    });
  });

  it.each(["off", "false", "OFF", "0", "no"])(
    "disables network layers for TITLEIX_NETWORK_LAYERS=%s",
    (value) => {
      expect(parseFeatureCeiling({ TITLEIX_NETWORK_LAYERS: value }).networkLayers).toBe(false);
    }
  );

  it("keeps network layers for other values", () => {
    expect(parseFeatureCeiling({ TITLEIX_NETWORK_LAYERS: "on" }).networkLayers).toBe(true);
  });
});

describe("computeEffectiveConfig", () => {
  it("is the intersection of the env ceiling and the stored row", () => {
    const effective = computeEffectiveConfig(
      ALL_ON,
      parseFeatureCeiling({ TITLEIX_MODULES: "ix,vii,stance", TITLEIX_NETWORK_LAYERS: "off" })
    );
    expect(effective).toEqual({
      enabledPillars: ["title_ix", "title_vii"],
      enabledPillarTokens: ["ix", "vii"],
      stanceEnabled: true,
      geoEnabled: false,
      libraryEnabled: false,
      customImportsEnabled: false,
      networkLayersEnabled: false,
      nibrsCoverageFloor: 0.8,
    });
  });

  it("cannot enable modules or extra pillars omitted from TITLEIX_MODULES", () => {
    const effective = computeEffectiveConfig(
      ALL_ON,
      parseFeatureCeiling({ TITLEIX_MODULES: "ix,vi" })
    );
    expect(effective.enabledPillars).toEqual(["title_ix", "title_vi"]);
    expect(effective.stanceEnabled).toBe(false);
    expect(effective.geoEnabled).toBe(false);
    expect(effective.libraryEnabled).toBe(false);
    expect(effective.customImportsEnabled).toBe(false);
  });

  it("cannot turn network layers on from stored config when the env ceiling is off", () => {
    expect(
      computeEffectiveConfig(ALL_ON, parseFeatureCeiling({ TITLEIX_NETWORK_LAYERS: "off" }))
        .networkLayersEnabled
    ).toBe(false);
  });

  it("never widens past the stored row", () => {
    const effective = computeEffectiveConfig(
      normalizeStoredFeatureConfig(null),
      parseFeatureCeiling({ TITLEIX_MODULES: "ix,vi,vii,ada,stance,library" })
    );
    expect(effective.enabledPillars).toEqual(["title_ix"]);
    expect(effective.stanceEnabled).toBe(false);
    expect(effective.libraryEnabled).toBe(false);
  });

  it("always keeps Title IX, in catalog order", () => {
    const effective = computeEffectiveConfig(
      { ...ALL_ON, enabledPillars: ["ada_504", "title_vi"] },
      parseFeatureCeiling({ TITLEIX_MODULES: "ada,vi" })
    );
    expect(effective.enabledPillars).toEqual(["title_ix", "title_vi", "ada_504"]);
    expect(effective.enabledPillarTokens).toEqual(["ix", "vi", "ada"]);
  });
});

describe("normalizeStoredFeatureConfig", () => {
  it("falls back to the schema defaults", () => {
    expect(normalizeStoredFeatureConfig(null)).toEqual(DEFAULT_STORED_FEATURE_CONFIG);
  });

  it("drops unknown pillars and clamps the NIBRS floor", () => {
    expect(
      normalizeStoredFeatureConfig({
        enabledPillars: ["title_ix", "title_xx", "title_ix"],
        stanceEnabled: "yes",
        nibrsCoverageFloor: 4,
      })
    ).toMatchObject({
      enabledPillars: ["title_ix"],
      stanceEnabled: false,
      nibrsCoverageFloor: 1,
    });
  });
});

describe("getFeatureConfig", () => {
  it("reads the singleton row and applies the env ceiling", async () => {
    vi.stubEnv("TITLEIX_MODULES", "ix,vi");
    findUnique.mockResolvedValue(ALL_ON);
    const config = await getFeatureConfig();
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "default" } })
    );
    expect(config.enabledPillarTokens).toEqual(["ix", "vi"]);
    expect(config.stanceEnabled).toBe(false);
  });

  it("falls back to defaults when the DB is unavailable", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    findUnique.mockRejectedValue(new Error("relation does not exist"));
    const config = await getFeatureConfig();
    expect(config.enabledPillars).toEqual(["title_ix"]);
    expect(config.geoEnabled).toBe(true);
    spy.mockRestore();
  });
});

describe("featureConfigPatchSchema / updateFeatureConfig", () => {
  it("rejects disabling Title IX, unknown keys and empty bodies", () => {
    expect(featureConfigPatchSchema.safeParse({ enabledPillars: ["title_vi"] }).success).toBe(false);
    expect(featureConfigPatchSchema.safeParse({ bogus: true }).success).toBe(false);
    expect(featureConfigPatchSchema.safeParse({}).success).toBe(false);
    expect(featureConfigPatchSchema.safeParse({ nibrsCoverageFloor: 1.5 }).success).toBe(false);
    expect(featureConfigPatchSchema.safeParse({ stanceEnabled: true }).success).toBe(true);
    expect(
      featureConfigPatchSchema.safeParse({ networkLayersEnabled: true }).success
    ).toBe(false);
  });

  it("upserts the singleton with the editor id and catalog-ordered pillars", async () => {
    upsert.mockResolvedValue({ ...ALL_ON, enabledPillars: ["title_ix", "ada_504"] });
    const result = await updateFeatureConfig(
      { enabledPillars: ["ada_504", "title_ix"], stanceEnabled: true },
      "admin-1"
    );
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "default" },
        create: {
          id: "default",
          enabledPillars: ["title_ix", "ada_504"],
          stanceEnabled: true,
          updatedById: "admin-1",
        },
        update: {
          enabledPillars: ["title_ix", "ada_504"],
          stanceEnabled: true,
          updatedById: "admin-1",
        },
      })
    );
    expect(result.stored.enabledPillars).toEqual(["title_ix", "ada_504"]);
    expect(result.effective.enabledPillarTokens).toEqual(["ix", "ada"]);
  });
});
