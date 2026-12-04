/**
 * `runGeoIngest` — one adapter invocation for a spatial dataset:
 *
 *   1. validate the manifest and apply metric guardrails,
 *   2. open an `IngestRun` row with source `geo:<slug>` (which
 *      `getPublicFreshness` excludes, so annual geo loads never make the
 *      legislative freshness banner look current),
 *   3. register GeoDataset / GeoDatasetPillar / GeoMetric,
 *   4. load the adapter payload, apply observation guardrails, drop rows
 *      that reference unknown metrics or geo units,
 *   5. create/refresh the GeoDatasetRelease and write units, crosswalks and
 *      observations with chunked set-based upserts,
 *   6. close the run as SUCCESS, or FAILED with an error class (never the raw
 *      message, which can carry keys or URLs) and rethrow.
 */
import type { PrismaClient } from "@prisma/client";
import {
  applyObservationGuardrails,
  DEFAULT_NIBRS_COVERAGE_FLOOR,
  enforceMetricGuardrails,
  validateCoverageFloor,
  type GuardedMetric,
} from "./ethics";
import { parseGeoManifest } from "./manifest";
import type {
  GeoAdapter,
  GeoCrosswalkInput,
  GeoDatasetManifest,
  GeoIngestResult,
} from "./types";
import { writeGeoRows, type GeoObservationRow, type WriteGeoRowsOptions } from "./upsert";

export const GEO_SOURCE_PREFIX = "geo:";

export function geoIngestSource(slug: string): string {
  return `${GEO_SOURCE_PREFIX}${slug}`;
}

export function geoMetricId(slug: string, code: string): string {
  return `${slug}:${code}`;
}

export function geoReleaseId(slug: string, label: string): string {
  return `${slug}:${label}`;
}

export interface RunGeoIngestOptions extends WriteGeoRowsOptions {
  prisma: PrismaClient;
  /**
   * NIBRS population-coverage floor (0–1). Defaults to
   * `AppFeatureConfig.nibrsCoverageFloor`, else 0.8.
   */
  coverageFloor?: number;
  signal?: AbortSignal;
}

export function classifyGeoIngestError(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : String(error);
  if (name === "GeoManifestError") return "InvalidManifest";
  if (name === "SafeFetchError") return "UpstreamFetchBlocked";
  if (error instanceof RangeError) return "InvalidValue";
  if (/timeout|aborted|AbortError/i.test(message)) return "UpstreamTimeout";
  if (/request failed|status \d{3}/i.test(message)) return "UpstreamError";
  if (/no .*rows|no .*supplied|requires/i.test(message)) return "MissingInput";
  if (/P20\d{2}|prisma|database|violates|constraint/i.test(message)) return "DatabaseError";
  return "Unknown";
}

async function resolveCoverageFloor(
  prisma: PrismaClient,
  explicit: number | undefined
): Promise<number> {
  if (explicit !== undefined) return validateCoverageFloor(explicit);
  try {
    const cfg = await prisma.appFeatureConfig.findUnique({
      where: { id: "default" },
      select: { nibrsCoverageFloor: true },
    });
    if (cfg && typeof cfg.nibrsCoverageFloor === "number") {
      return validateCoverageFloor(cfg.nibrsCoverageFloor);
    }
  } catch {
    // Table missing on an older schema: fall back to the default floor.
  }
  return DEFAULT_NIBRS_COVERAGE_FLOOR;
}

export async function registerGeoDataset(
  prisma: PrismaClient,
  manifest: GeoDatasetManifest,
  metrics: readonly GuardedMetric[]
): Promise<void> {
  const datasetData = {
    slug: manifest.slug,
    name: manifest.name,
    sourceAgency: manifest.sourceAgency,
    sourceUrl: manifest.sourceUrl,
    license: manifest.license,
    redistributable: manifest.redistributable,
    description: manifest.description,
    defaultScale: manifest.defaultScale,
    isCommunityMirror: manifest.isCommunityMirror,
    provenanceNote: manifest.provenanceNote,
  };
  await prisma.$transaction(async (tx) => {
    await tx.geoDataset.upsert({
      where: { id: manifest.slug },
      create: { id: manifest.slug, ...datasetData },
      update: datasetData,
    });
    await tx.geoDatasetPillar.deleteMany({
      where: { datasetId: manifest.slug, pillarId: { notIn: manifest.pillars } },
    });
    await tx.geoDatasetPillar.createMany({
      data: manifest.pillars.map((pillarId) => ({ datasetId: manifest.slug, pillarId })),
      skipDuplicates: true,
    });
    for (const m of metrics.map((metric) => enforceMetricGuardrails(metric, manifest.slug).metric)) {
      const data = {
        label: m.label,
        unit: m.unit,
        measureType: m.measureType,
        higherIsWorse: m.higherIsWorse,
        interpretation: m.interpretation,
        description: m.description,
        isDefault: m.isDefault,
      };
      await tx.geoMetric.upsert({
        where: { id: geoMetricId(manifest.slug, m.code) },
        create: {
          id: geoMetricId(manifest.slug, m.code),
          datasetId: manifest.slug,
          code: m.code,
          ...data,
        },
        update: data,
      });
    }
  });
}

export async function runGeoIngest(
  adapter: GeoAdapter,
  options: RunGeoIngestOptions
): Promise<GeoIngestResult> {
  const { prisma } = options;
  const manifest = parseGeoManifest(adapter.manifest, adapter.manifest?.slug ?? "manifest");
  const slug = manifest.slug;
  const run = await prisma.ingestRun.create({
    data: { source: geoIngestSource(slug), status: "RUNNING" },
    select: { id: true },
  });

  try {
    const warnings: string[] = [];
    const guarded = manifest.metrics.map((m) => {
      const r = enforceMetricGuardrails(m, slug);
      if (r.overridden) warnings.push(`higherIsWorse forced to null for ${m.code}`);
      return r.metric;
    });
    const coverageFloor = await resolveCoverageFloor(prisma, options.coverageFloor);

    await registerGeoDataset(prisma, manifest, guarded);

    const payload = await adapter.load({ manifest, signal: options.signal });
    warnings.push(...(payload.warnings ?? []));
    let dropped = payload.dropped ?? 0;

    // Geo units: in the payload, or already in the database.
    const knownUnits = new Set(payload.units.map((u) => u.id));
    const referenced = new Set<string>();
    for (const o of payload.observations) referenced.add(o.geoUnitId);
    for (const u of payload.units) if (u.parentId) referenced.add(u.parentId);
    for (const c of payload.crosswalks ?? []) {
      referenced.add(c.fromGeoUnitId);
      referenced.add(c.toGeoUnitId);
    }
    const missing = [...referenced].filter((id) => !knownUnits.has(id));
    if (missing.length > 0) {
      const existing = await prisma.geoUnit.findMany({
        where: { id: { in: missing } },
        select: { id: true },
      });
      for (const e of existing) knownUnits.add(e.id);
    }
    // A parent in neither the payload nor the DB would violate the FK.
    const units = payload.units.map((u) => {
      if (u.parentId && !knownUnits.has(u.parentId)) {
        warnings.push(`parent ${u.parentId} of ${u.id} is unknown; stored without parent`);
        return { ...u, parentId: null };
      }
      return u;
    });

    const metricIds = new Map(guarded.map((m) => [m.code, geoMetricId(slug, m.code)]));
    const observations: GeoObservationRow[] = [];
    let suppressed = 0;
    for (const input of payload.observations) {
      const metricId = metricIds.get(input.metricCode);
      if (!metricId || !knownUnits.has(input.geoUnitId)) {
        dropped++;
        continue;
      }
      const { observation } = applyObservationGuardrails(input, { coverageFloor });
      if (observation.suppression !== "NONE") suppressed++;
      observations.push({
        metricId,
        geoUnitId: observation.geoUnitId,
        value: observation.value,
        ciLow: observation.ciLow,
        ciHigh: observation.ciHigh,
        numerator: observation.numerator,
        denominator: observation.denominator,
        coverage: observation.coverage,
        suppression: observation.suppression,
        periodStart: observation.periodStart,
        periodEnd: observation.periodEnd,
        footnote: observation.footnote,
      });
    }

    const crosswalks: GeoCrosswalkInput[] = [];
    for (const c of payload.crosswalks ?? []) {
      if (knownUnits.has(c.fromGeoUnitId) && knownUnits.has(c.toGeoUnitId)) crosswalks.push(c);
      else dropped++;
    }

    const releaseLabel = payload.release?.label ?? manifest.release.label;
    const releaseId = geoReleaseId(slug, releaseLabel);
    const releasedAtIso = payload.release?.releasedAt ?? manifest.release.releasedAt;
    const releaseData = {
      vintage: payload.release?.vintage ?? manifest.release.vintage,
      releasedAt: releasedAtIso ? new Date(releasedAtIso) : null,
      frozenAt: manifest.frozenAt ? new Date(manifest.frozenAt) : null,
      contentSha256: payload.release?.contentSha256 ?? null,
      sourceUrl: payload.release?.sourceUrl ?? manifest.sourceUrl,
    };
    await prisma.geoDatasetRelease.upsert({
      where: { id: releaseId },
      create: {
        id: releaseId,
        datasetId: slug,
        releaseLabel,
        ...releaseData,
        isCurrent: false,
      },
      update: releaseData,
    });

    const written = await writeGeoRows(
      prisma,
      { units, releaseId, observations, crosswalks },
      options
    );

    await prisma.$transaction([
      prisma.geoDatasetRelease.updateMany({
        where: { datasetId: slug, id: { not: releaseId } },
        data: { isCurrent: false },
      }),
      prisma.geoDatasetRelease.update({
        where: { id: releaseId },
        data: { isCurrent: true, recordCount: observations.length },
      }),
    ]);

    await prisma.ingestRun.update({
      where: { id: run.id },
      data: {
        status: "SUCCESS",
        finishedAt: new Date(),
        upserted: observations.length,
        skipped: suppressed,
        dropped,
        pillarCounts: Object.fromEntries(manifest.pillars.map((p) => [p, observations.length])),
      },
    });

    return {
      runId: run.id,
      datasetId: slug,
      releaseId,
      units: written.units,
      observations: observations.length,
      crosswalks: crosswalks.length,
      suppressed,
      dropped,
      warnings,
    };
  } catch (error) {
    await prisma.ingestRun
      .update({
        where: { id: run.id },
        data: {
          status: "FAILED",
          finishedAt: new Date(),
          errorClass: classifyGeoIngestError(error),
        },
      })
      .catch(() => undefined);
    throw error;
  }
}
