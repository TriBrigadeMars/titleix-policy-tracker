import { cache } from "react";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { PILLARS, PILLAR_IDS, pillarTokenForId, type Pillar } from "@/lib/view-state";

/**
 * Deployment feature flags (blueprint Track 4.2, Layer 3).
 *
 *   effective = env ceiling ∩ `AppFeatureConfig` row (id = "default")
 *
 * The env ceiling is fixed at deploy/launch time and cannot be widened from the
 * admin UI, so an air-gapped desktop build stays air-gapped even if the DB row
 * says otherwise. Every server reader goes through `getFeatureConfig()`.
 */

export const FEATURE_CONFIG_ID = "default";

/** Canonical pillar ids, in catalog order. */
export const PILLAR_ID_VALUES = PILLARS.map((p) => PILLAR_IDS[p]);

/** Optional modules gated by `TITLEIX_MODULES` besides pillars. */
export const MODULES = ["stance", "geo", "library", "imports"] as const;
export type FeatureModule = (typeof MODULES)[number];

/** Title IX is the core product; it can never be switched off. */
export const CORE_PILLAR_ID = "title_ix";

export interface StoredFeatureConfig {
  enabledPillars: string[];
  stanceEnabled: boolean;
  geoEnabled: boolean;
  libraryEnabled: boolean;
  customImportsEnabled: boolean;
  nibrsCoverageFloor: number;
}

/** Mirrors the column defaults on `AppFeatureConfig` in `prisma/schema.prisma`. */
export const DEFAULT_STORED_FEATURE_CONFIG: Readonly<StoredFeatureConfig> = Object.freeze({
  enabledPillars: [CORE_PILLAR_ID],
  stanceEnabled: false,
  geoEnabled: true,
  libraryEnabled: false,
  customImportsEnabled: false,
  nibrsCoverageFloor: 0.8,
});

export interface FeatureCeiling {
  /** `null` = no ceiling (env var unset): everything the DB enables is allowed. */
  pillars: string[] | null;
  modules: FeatureModule[] | null;
  /** `false` when `TITLEIX_NETWORK_LAYERS` is `off` / `false` / `0` / `no`. */
  networkLayers: boolean;
  /** Unrecognized `TITLEIX_MODULES` entries, for the admin page. */
  unknown: string[];
}

export interface FeatureConfig {
  /** Canonical pillar ids, catalog order, always containing `title_ix`. */
  enabledPillars: string[];
  /** Same pillars as URL tokens (`ix`, `vi`, ...), for `parseView`. */
  enabledPillarTokens: Pillar[];
  stanceEnabled: boolean;
  geoEnabled: boolean;
  libraryEnabled: boolean;
  customImportsEnabled: boolean;
  /** Whether remote map/network layers may load (false on air-gapped desktop). */
  networkLayersEnabled: boolean;
  nibrsCoverageFloor: number;
}

const OFF_VALUES = new Set(["off", "false", "0", "no", "disabled"]);

/** Accepts canonical ids, URL tokens and a few lenient spellings. */
const PILLAR_ENV_ALIASES: Record<string, string> = {
  ...Object.fromEntries(PILLARS.map((p) => [p, PILLAR_IDS[p]])),
  ...Object.fromEntries(PILLAR_ID_VALUES.map((id) => [id, id])),
  ada504: "ada_504",
  "504": "ada_504",
};

function normalizePillarEntry(entry: string): string | null {
  return PILLAR_ENV_ALIASES[entry.toLowerCase().replace(/-/g, "_")] ?? null;
}

/**
 * Parse the env ceiling. `TITLEIX_MODULES` lists every pillar (`ix`, `title_vi`,
 * ...) and module (`stance`, `geo`, `library`, `imports`) the deployment may
 * use; unset or blank means "no ceiling".
 */
export function parseFeatureCeiling(
  env: Record<string, string | undefined> = process.env
): FeatureCeiling {
  const rawModules = env.TITLEIX_MODULES?.trim();
  const rawNetwork = env.TITLEIX_NETWORK_LAYERS?.trim().toLowerCase();
  const networkLayers = !(rawNetwork && OFF_VALUES.has(rawNetwork));

  if (!rawModules) {
    return { pillars: null, modules: null, networkLayers, unknown: [] };
  }

  const pillars: string[] = [];
  const modules: FeatureModule[] = [];
  const unknown: string[] = [];
  for (const part of rawModules.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const pillar = normalizePillarEntry(entry);
    if (pillar) {
      if (!pillars.includes(pillar)) pillars.push(pillar);
      continue;
    }
    const mod = entry.toLowerCase();
    if ((MODULES as readonly string[]).includes(mod)) {
      if (!modules.includes(mod as FeatureModule)) modules.push(mod as FeatureModule);
      continue;
    }
    unknown.push(entry);
  }
  return { pillars, modules, networkLayers, unknown };
}

/** Coerce a possibly partial / malformed DB row into a full stored config. */
export function normalizeStoredFeatureConfig(
  row: Partial<Record<keyof StoredFeatureConfig, unknown>> | null | undefined
): StoredFeatureConfig {
  const d = DEFAULT_STORED_FEATURE_CONFIG;
  if (!row) return { ...d, enabledPillars: [...d.enabledPillars] };
  const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);
  const pillars = Array.isArray(row.enabledPillars)
    ? row.enabledPillars.filter(
        (p): p is string =>
          typeof p === "string" && (PILLAR_ID_VALUES as readonly string[]).includes(p)
      )
    : [...d.enabledPillars];
  const floor =
    typeof row.nibrsCoverageFloor === "number" && Number.isFinite(row.nibrsCoverageFloor)
      ? Math.min(1, Math.max(0, row.nibrsCoverageFloor))
      : d.nibrsCoverageFloor;
  return {
    enabledPillars: [...new Set(pillars)],
    stanceEnabled: bool(row.stanceEnabled, d.stanceEnabled),
    geoEnabled: bool(row.geoEnabled, d.geoEnabled),
    libraryEnabled: bool(row.libraryEnabled, d.libraryEnabled),
    customImportsEnabled: bool(row.customImportsEnabled, d.customImportsEnabled),
    nibrsCoverageFloor: floor,
  };
}

/** Pure `ceiling ∩ stored`. Title IX is always kept. */
export function computeEffectiveConfig(
  stored: StoredFeatureConfig,
  ceiling: FeatureCeiling
): FeatureConfig {
  const allowedPillar = (id: string) =>
    id === CORE_PILLAR_ID || ceiling.pillars === null || ceiling.pillars.includes(id);
  const allowedModule = (m: FeatureModule) =>
    ceiling.modules === null || ceiling.modules.includes(m);

  const enabled = new Set(stored.enabledPillars.filter(allowedPillar));
  enabled.add(CORE_PILLAR_ID);
  const enabledPillars = PILLAR_ID_VALUES.filter((id) => enabled.has(id));
  const enabledPillarTokens = enabledPillars.flatMap((id) => {
    const token = pillarTokenForId(id);
    return token ? [token] : [];
  });

  return {
    enabledPillars,
    enabledPillarTokens,
    stanceEnabled: stored.stanceEnabled && allowedModule("stance"),
    geoEnabled: stored.geoEnabled && allowedModule("geo"),
    libraryEnabled: stored.libraryEnabled && allowedModule("library"),
    customImportsEnabled: stored.customImportsEnabled && allowedModule("imports"),
    networkLayersEnabled: ceiling.networkLayers,
    nibrsCoverageFloor: stored.nibrsCoverageFloor,
  };
}

const featureConfigSelect = {
  enabledPillars: true,
  stanceEnabled: true,
  geoEnabled: true,
  libraryEnabled: true,
  customImportsEnabled: true,
  nibrsCoverageFloor: true,
} as const;

/** The stored row (defaults when absent). Throws on DB errors. */
export async function getStoredFeatureConfig(): Promise<StoredFeatureConfig> {
  const row = await prisma.appFeatureConfig.findUnique({
    where: { id: FEATURE_CONFIG_ID },
    select: featureConfigSelect,
  });
  return normalizeStoredFeatureConfig(row);
}

/**
 * Effective feature config for this request (memoized per server request via
 * React `cache()`). A missing or unreadable row (e.g. migrations not yet
 * applied) falls back to the schema defaults rather than failing the page; the
 * env ceiling is still applied.
 */
export const getFeatureConfig = cache(async (): Promise<FeatureConfig> => {
  let stored: StoredFeatureConfig;
  try {
    stored = await getStoredFeatureConfig();
  } catch (error) {
    console.error("[feature-config] falling back to defaults:", error);
    stored = normalizeStoredFeatureConfig(null);
  }
  return computeEffectiveConfig(stored, parseFeatureCeiling());
});

/** PATCH body for `/api/admin/feature-config`. Every field optional; unknown keys rejected. */
export const featureConfigPatchSchema = z
  .object({
    enabledPillars: z
      .array(z.enum(PILLAR_ID_VALUES as [string, ...string[]]))
      .max(PILLAR_ID_VALUES.length)
      .refine((v) => v.includes(CORE_PILLAR_ID), {
        message: "title_ix cannot be disabled",
      }),
    stanceEnabled: z.boolean(),
    geoEnabled: z.boolean(),
    libraryEnabled: z.boolean(),
    customImportsEnabled: z.boolean(),
    nibrsCoverageFloor: z.number().min(0).max(1),
  })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "No fields to update" });

export type FeatureConfigPatch = z.infer<typeof featureConfigPatchSchema>;

/**
 * Upsert the singleton row. The caller must already have authorized an ADMIN.
 * Values above the env ceiling are stored but stay inactive until the
 * ceiling allows them (the response reports both).
 */
export async function updateFeatureConfig(
  patch: FeatureConfigPatch,
  updatedById: string
): Promise<{ stored: StoredFeatureConfig; effective: FeatureConfig }> {
  const data = {
    ...patch,
    ...(patch.enabledPillars
      ? { enabledPillars: PILLAR_ID_VALUES.filter((id) => patch.enabledPillars!.includes(id)) }
      : {}),
    updatedById,
  };
  const row = await prisma.appFeatureConfig.upsert({
    where: { id: FEATURE_CONFIG_ID },
    create: { id: FEATURE_CONFIG_ID, ...data },
    update: data,
    select: featureConfigSelect,
  });
  const stored = normalizeStoredFeatureConfig(row);
  return { stored, effective: computeEffectiveConfig(stored, parseFeatureCeiling()) };
}
