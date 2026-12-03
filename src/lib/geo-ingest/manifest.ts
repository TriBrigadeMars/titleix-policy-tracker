import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import {
  GEO_SCALES,
  MEASURE_TYPES,
  PILLAR_IDS,
  type GeoDatasetManifest,
} from "./types";
import { isIncidentLikeMetric } from "./ethics";

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const METRIC_CODE_RE = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;

const metricSchema = z.object({
  code: z.string().regex(METRIC_CODE_RE, "metric code must be snake_case"),
  label: z.string().min(1),
  unit: z.string().min(1).nullable().default(null),
  measureType: z.enum(MEASURE_TYPES),
  higherIsWorse: z.boolean().nullable(),
  interpretation: z.string().min(1).nullable().default(null),
  description: z.string().min(1).nullable().default(null),
  isDefault: z.boolean().default(false),
  sourceColumn: z.string().min(1).nullable().default(null),
});

const releaseSchema = z.object({
  label: z.string().min(1),
  vintage: z.string().min(1),
  releasedAt: z.iso.datetime().nullable().default(null),
});

export const geoDatasetManifestSchema = z
  .object({
    slug: z.string().regex(SLUG_RE, "slug must be kebab-case"),
    name: z.string().min(1),
    sourceAgency: z.string().min(1),
    sourceUrl: z.url({ protocol: /^https$/ }),
    license: z.string().min(1).nullable().default(null),
    redistributable: z.boolean(),
    description: z.string().min(1).nullable().default(null),
    defaultScale: z.enum(GEO_SCALES),
    pillars: z.array(z.enum(PILLAR_IDS)).min(1),
    metrics: z.array(metricSchema).min(1),
    frozenAt: z.iso.datetime().nullable(),
    isCommunityMirror: z.boolean(),
    provenanceNote: z.string().min(1).nullable(),
    release: releaseSchema,
  })
  .strict()
  .superRefine((m, ctx) => {
    const codes = new Set<string>();
    m.metrics.forEach((metric, i) => {
      if (codes.has(metric.code)) {
        ctx.addIssue({
          code: "custom",
          path: ["metrics", i, "code"],
          message: `duplicate metric code "${metric.code}"`,
        });
      }
      codes.add(metric.code);
      // Reported-incident counts reflect reporting infrastructure as much as
      // harm. A manifest may not claim a direction for them.
      if (isIncidentLikeMetric(metric, m.slug) && metric.higherIsWorse !== null) {
        ctx.addIssue({
          code: "custom",
          path: ["metrics", i, "higherIsWorse"],
          message: `reported-incident metric "${metric.code}" must set higherIsWorse to null`,
        });
      }
    });
    if (m.metrics.filter((x) => x.isDefault).length > 1) {
      ctx.addIssue({
        code: "custom",
        path: ["metrics"],
        message: "at most one metric may be the default",
      });
    }
    if (new Set(m.pillars).size !== m.pillars.length) {
      ctx.addIssue({ code: "custom", path: ["pillars"], message: "duplicate pillar" });
    }
    if (m.isCommunityMirror && !m.provenanceNote) {
      ctx.addIssue({
        code: "custom",
        path: ["provenanceNote"],
        message: "community mirrors must carry a provenance note",
      });
    }
  });

export class GeoManifestError extends Error {
  constructor(
    message: string,
    readonly issues: readonly string[]
  ) {
    super(message);
    this.name = "GeoManifestError";
  }
}

/** Validate an unknown value (parsed JSON) as a dataset manifest. */
export function parseGeoManifest(input: unknown, label = "manifest"): GeoDatasetManifest {
  const result = geoDatasetManifestSchema.safeParse(input);
  if (!result.success) {
    const issues = result.error.issues.map(
      (i) => `${i.path.join(".") || "(root)"}: ${i.message}`
    );
    throw new GeoManifestError(`Invalid geo dataset ${label}: ${issues.join("; ")}`, issues);
  }
  return result.data as GeoDatasetManifest;
}

export const DEFAULT_DATASETS_DIR = path.resolve(process.cwd(), "datasets");

/** Load and validate `datasets/<slug>.json`. The file's slug must match. */
export function loadGeoManifest(
  fileSlug: string,
  datasetsDir: string = DEFAULT_DATASETS_DIR
): GeoDatasetManifest {
  if (!SLUG_RE.test(fileSlug)) {
    throw new GeoManifestError(`Invalid manifest file slug "${fileSlug}"`, []);
  }
  const file = path.join(datasetsDir, `${fileSlug}.json`);
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
  const manifest = parseGeoManifest(raw, file);
  if (manifest.slug !== fileSlug) {
    throw new GeoManifestError(
      `Manifest ${file} declares slug "${manifest.slug}" but its file name is "${fileSlug}"`,
      []
    );
  }
  return manifest;
}

/** Load every `*.json` manifest in `datasetsDir`, sorted by file name. */
export function loadAllGeoManifests(
  datasetsDir: string = DEFAULT_DATASETS_DIR
): Map<string, GeoDatasetManifest> {
  const out = new Map<string, GeoDatasetManifest>();
  const files = fs
    .readdirSync(datasetsDir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  for (const f of files) {
    const manifest = loadGeoManifest(f.slice(0, -".json".length), datasetsDir);
    if (out.has(manifest.slug)) {
      throw new GeoManifestError(`Duplicate dataset slug "${manifest.slug}" in ${f}`, []);
    }
    out.set(manifest.slug, manifest);
  }
  return out;
}
