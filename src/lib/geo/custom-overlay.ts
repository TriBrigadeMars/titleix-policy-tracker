/**
 * Custom-dataset overlays (`?l=user:<datasetId>`) for `/heatmap` and `/`.
 *
 * Server-only. Loads one `CustomDataset` the viewer may see, picks the field
 * to show, and classifies every state / territory into the same explicit bins
 * the spatial overlays use (`binObservation`), so zero, missing and
 * suppressed values are never confused with a low class.
 *
 * Gating, all enforced here (a hidden dataset is reported exactly like a
 * missing one, so PRIVATE ids stay undiscoverable):
 *   - `customImportsEnabled` must be on;
 *   - the viewer must be signed in (custom data is never public-anonymous,
 *     matching `/api/custom-datasets`);
 *   PRIVATE  → owner or ADMIN
 *   INTERNAL → EDITOR and above
 *   PUBLIC   → only once approved (`approvedById` AND `approvedAt` set)
 *
 * Only STATE-keyed datasets render: a state hex map cannot honestly show
 * county / tract / campus rows, and summing them would invent a statistic.
 */
import type { SuppressionReason } from "@prisma/client";
import { prisma } from "@/lib/db";
import {
  NO_DATA_LABEL,
  binObservation,
  classRangeLabels,
  computeClassBreaks,
  formatGeoValue,
  type GeoBin,
} from "@/lib/geo/queries";
import { US_MAP_SHAPES, type GeoShape } from "@/lib/geo/us-states-svg";
import { SEQUENTIAL_CLASS_COUNT } from "@/lib/appearance/map-palettes";
import { hasRole, type UserRole } from "@/lib/roles";
import { customLayerValue, parseCustomLayer } from "@/lib/view-state";

// ── Access ──────────────────────────────────────────────────────────────

export interface OverlayViewer {
  id: string;
  role: UserRole;
}

export interface CustomDatasetAccess {
  visibility: string;
  ownerId: string | null;
  approvedById: string | null;
  approvedAt: Date | string | null;
}

function isSetApprovalId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isSetApprovalAt(value: Date | string | null | undefined): boolean {
  if (value instanceof Date) return Number.isFinite(value.getTime());
  return typeof value === "string" && value.trim().length > 0 && Number.isFinite(Date.parse(value));
}

/** PUBLIC counts only when both approval columns are set. */
export function isApprovedPublicDataset(dataset: CustomDatasetAccess): boolean {
  return dataset.visibility === "PUBLIC" && isSetApprovalId(dataset.approvedById) && isSetApprovalAt(dataset.approvedAt);
}

export function canViewCustomDataset(
  viewer: OverlayViewer | null | undefined,
  dataset: CustomDatasetAccess
): boolean {
  if (!viewer?.id) return false;
  if (viewer.role === "ADMIN") return true;
  switch (dataset.visibility) {
    case "PRIVATE":
      return dataset.ownerId !== null && dataset.ownerId === viewer.id;
    case "INTERNAL":
      return hasRole(viewer.role, "EDITOR");
    case "PUBLIC":
      return isApprovedPublicDataset(dataset);
    default:
      return false;
  }
}

/** Prisma `where` matching `canViewCustomDataset`, or `null` for "nothing". */
export function customDatasetVisibleWhere(viewer: OverlayViewer | null | undefined) {
  if (!viewer?.id) return null;
  if (viewer.role === "ADMIN") return {};
  const visible: Record<string, unknown>[] = [
    { visibility: "PUBLIC", approvedAt: { not: null }, approvedById: { not: null } },
    { visibility: "PRIVATE", ownerId: viewer.id },
  ];
  if (hasRole(viewer.role, "EDITOR")) visible.push({ visibility: "INTERNAL" });
  return { OR: visible };
}

// ── Field + value classification (pure) ─────────────────────────────────

export interface OverlayFieldInput {
  name: string;
  label: string;
  dataType: string;
  isGeoKey: boolean;
  isMetric: boolean;
  unit: string | null;
}

/**
 * The field the map shows: the first numeric metric, else the first numeric
 * field, else the first flagged metric, else the first non-geo field
 * (categorical). Fields are expected in `sortOrder`.
 */
export function pickOverlayField<T extends OverlayFieldInput>(fields: readonly T[]): T | null {
  const candidates = fields.filter((f) => !f.isGeoKey);
  return (
    candidates.find((f) => f.isMetric && f.dataType === "number") ??
    candidates.find((f) => f.dataType === "number") ??
    candidates.find((f) => f.isMetric) ??
    candidates[0] ??
    null
  );
}

type Suppression = Exclude<SuppressionReason, "NONE">;

const SUPPRESSION_TOKENS: Record<string, Suppression> = {
  s: "SUPPRESSED",
  "*": "SUPPRESSED",
  "**": "SUPPRESSED",
  suppressed: "SUPPRESSED",
  "small cell": "SMALL_CELL",
  ph: "PH",
  gq: "GQ",
  unstable: "UNSTABLE",
  "low coverage": "LOW_COVERAGE",
  "not reported": "NOT_REPORTED",
  nr: "NOT_REPORTED",
};

const NO_DATA_TOKENS = new Set(["", "na", "n/a", "null", "none", "-", "—", "missing", "no data"]);
const MAX_CATEGORY_LENGTH = 80;

export type OverlayCell =
  | { kind: "number"; value: number }
  | { kind: "category"; label: string }
  | { kind: "suppressed"; reason: Suppression }
  | { kind: "nodata" };

/** Classify one raw JSON value for a numeric or categorical field. */
export function classifyOverlayValue(raw: unknown, numeric: boolean): OverlayCell {
  if (raw === null || raw === undefined) return { kind: "nodata" };
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return { kind: "nodata" };
    return numeric ? { kind: "number", value: raw } : { kind: "category", label: String(raw) };
  }
  if (typeof raw === "boolean") {
    return numeric ? { kind: "nodata" } : { kind: "category", label: raw ? "Yes" : "No" };
  }
  if (typeof raw !== "string") return { kind: "nodata" };

  const text = raw.trim();
  const token = text.toLowerCase();
  if (NO_DATA_TOKENS.has(token)) return { kind: "nodata" };
  if (numeric) {
    const reason = SUPPRESSION_TOKENS[token];
    if (reason) return { kind: "suppressed", reason };
    const cleaned = text.replace(/,/g, "").replace(/%$/, "");
    if (/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(cleaned)) {
      const value = Number(cleaned);
      if (Number.isFinite(value)) return { kind: "number", value };
    }
    return { kind: "nodata" };
  }
  return { kind: "category", label: text.slice(0, MAX_CATEGORY_LENGTH) };
}

// ── Overlay model (serializable) ────────────────────────────────────────

export interface CustomOverlayRow {
  geoId: string;
  code: string;
  name: string;
  kind: GeoShape["kind"];
  /** Numeric value for CLASS / ZERO bins of numeric fields, else null. */
  value: number | null;
  /** Category label for categorical fields, else null. */
  category: string | null;
  /** Visible text for the table, drawer and context row. */
  valueText: string;
  bin: GeoBin;
}

export interface CustomOverlayCategory {
  label: string;
  /** Ramp class (0..SEQUENTIAL_CLASS_COUNT-1). */
  classIndex: number;
  /** Short text code shown inside the map tile so colour is never alone. */
  code: string;
  count: number;
}

export interface CustomOverlayContextCell {
  valueText: string;
  kind: GeoBin["kind"];
}

export interface CustomOverlay {
  /** Canonical `l` value, e.g. `user:ck123`. */
  layer: string;
  dataset: {
    id: string;
    name: string;
    description: string | null;
    visibility: string;
    committedAt: string | null;
    sourceUrl: string | null;
  };
  field: { name: string; label: string; unit: string | null; dataType: string };
  valueKind: "numeric" | "categorical";
  /** Numeric quantile breaks (empty for categorical). */
  breaks: number[];
  /** Legend labels per numeric class (empty for categorical). */
  classLabels: string[];
  /** Legend for categorical fields (empty for numeric). */
  categories: CustomOverlayCategory[];
  /** One row per mapped state / district / territory (no federal tile). */
  rows: CustomOverlayRow[];
  /** Rows linked to a jurisdiction id (e.g. the federal `US` jurisdiction). */
  byJurisdictionId: Record<string, CustomOverlayContextCell>;
  /** Geo keys that appeared more than once; the first row (by rowIndex) wins. */
  duplicateKeys: number;
  /** True when the row cap was hit and some rows were not read. */
  truncated: boolean;
}

export interface OverlayRowInput {
  geoKey: string | null;
  jurisdictionId: string | null;
  values: unknown;
}

export interface BuildCustomOverlayInput {
  dataset: CustomOverlay["dataset"];
  field: OverlayFieldInput;
  rows: readonly OverlayRowInput[];
  truncated?: boolean;
}

const CATEGORY_CODES = ["A", "B", "C", "D", "E"] as const;
export const OTHER_CATEGORY_LABEL = "Other";

function valueOf(values: unknown, field: string): unknown {
  if (values === null || typeof values !== "object" || Array.isArray(values)) return undefined;
  return Object.hasOwn(values, field) ? (values as Record<string, unknown>)[field] : undefined;
}

function noDataBin(): GeoBin {
  return { kind: "NO_DATA", classIndex: null, label: NO_DATA_LABEL, suppression: null };
}

/** Pure: classify a dataset's rows for every mapped shape. */
export function buildCustomOverlay(input: BuildCustomOverlayInput): CustomOverlay {
  const { field } = input;
  const numeric = field.dataType === "number";
  const unit = field.unit ?? null;

  const byGeo = new Map<string, OverlayCell>();
  const byJurisdiction = new Map<string, OverlayCell>();
  let duplicateKeys = 0;
  for (const row of input.rows) {
    const cell = classifyOverlayValue(valueOf(row.values, field.name), numeric);
    if (row.geoKey) {
      if (byGeo.has(row.geoKey)) duplicateKeys++;
      else byGeo.set(row.geoKey, cell);
    }
    if (row.jurisdictionId && !byJurisdiction.has(row.jurisdictionId)) {
      byJurisdiction.set(row.jurisdictionId, cell);
    }
  }

  const shapes = US_MAP_SHAPES.filter((s) => s.kind !== "federal");
  const mapped = shapes.map((s) => byGeo.get(s.geoId));

  let breaks: number[] = [];
  let categories: CustomOverlayCategory[] = [];
  let classOf: (label: string) => CustomOverlayCategory | undefined = () => undefined;

  if (numeric) {
    breaks = computeClassBreaks(
      mapped.flatMap((c) => (c?.kind === "number" ? [c.value] : []))
    );
  } else {
    const counts = new Map<string, number>();
    for (const c of mapped) {
      if (c?.kind === "category") counts.set(c.label, (counts.get(c.label) ?? 0) + 1);
    }
    const ranked = [...counts.entries()].sort((a, b) =>
      b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0
    );
    // Up to five swatches; beyond that the tail shares an "Other" swatch.
    const overflow = ranked.length > SEQUENTIAL_CLASS_COUNT;
    const named = overflow ? ranked.slice(0, SEQUENTIAL_CLASS_COUNT - 1) : ranked;
    categories = named.map(([label, count], i) => ({
      label,
      classIndex: i,
      code: CATEGORY_CODES[i],
      count,
    }));
    if (overflow) {
      const rest = ranked.slice(SEQUENTIAL_CLASS_COUNT - 1).reduce((n, [, c]) => n + c, 0);
      categories.push({
        label: OTHER_CATEGORY_LABEL,
        classIndex: SEQUENTIAL_CLASS_COUNT - 1,
        code: CATEGORY_CODES[SEQUENTIAL_CLASS_COUNT - 1],
        count: rest,
      });
    }
    // A real category named "Other" must keep its own swatch; only unmatched
    // labels in the tail fall back to the synthetic Other bucket.
    const byLabel = new Map(categories.slice(0, named.length).map((c) => [c.label, c]));
    const other = overflow ? categories[categories.length - 1] : undefined;
    classOf = (label) => byLabel.get(label) ?? other;
  }

  const toContext = (cell: OverlayCell | undefined): { bin: GeoBin; value: number | null; category: string | null; valueText: string } => {
    if (!cell || cell.kind === "nodata") {
      return { bin: noDataBin(), value: null, category: null, valueText: NO_DATA_LABEL };
    }
    if (cell.kind === "suppressed") {
      const bin = binObservation(
        { value: null, ciLow: null, ciHigh: null, coverage: null, suppression: cell.reason, footnote: null },
        breaks
      );
      return { bin, value: null, category: null, valueText: bin.label };
    }
    if (cell.kind === "number") {
      const bin = binObservation(
        { value: cell.value, ciLow: null, ciHigh: null, coverage: null, suppression: "NONE", footnote: null },
        breaks
      );
      return {
        bin,
        value: cell.value,
        category: null,
        valueText: bin.kind === "ZERO" ? formatGeoValue(0, unit) : formatGeoValue(cell.value, unit),
      };
    }
    const cat = classOf(cell.label);
    return {
      bin: { kind: "CLASS", classIndex: cat?.classIndex ?? 0, label: cell.label, suppression: null },
      value: null,
      category: cell.label,
      valueText: cell.label,
    };
  };

  const rows: CustomOverlayRow[] = shapes.map((shape, i) => {
    const ctx = toContext(mapped[i]);
    return {
      geoId: shape.geoId,
      code: shape.code,
      name: shape.name,
      kind: shape.kind,
      value: ctx.value,
      category: ctx.category,
      valueText: ctx.valueText,
      bin: ctx.bin,
    };
  });

  const byJurisdictionId: Record<string, CustomOverlayContextCell> = {};
  for (const [id, cell] of byJurisdiction) {
    const ctx = toContext(cell);
    byJurisdictionId[id] = { valueText: ctx.valueText, kind: ctx.bin.kind };
  }

  return {
    layer: customLayerValue(input.dataset.id),
    dataset: input.dataset,
    field: { name: field.name, label: field.label, unit, dataType: field.dataType },
    valueKind: numeric ? "numeric" : "categorical",
    breaks,
    classLabels: numeric ? classRangeLabels(breaks, unit) : [],
    categories,
    rows,
    byJurisdictionId,
    duplicateKeys,
    truncated: input.truncated ?? false,
  };
}

/**
 * Context-row cells for compared jurisdictions, keyed by code: a jurisdiction
 * linked by id wins (that is how `US` gets a value), then the state row by
 * code. Anything else reads "No data".
 */
export function customContextCells(
  overlay: CustomOverlay,
  jurisdictions: readonly { id: string; code: string }[]
): Record<string, CustomOverlayContextCell> {
  const byCode = new Map(overlay.rows.map((r) => [r.code, r]));
  const out: Record<string, CustomOverlayContextCell> = {};
  for (const j of jurisdictions) {
    const linked = overlay.byJurisdictionId[j.id];
    const row = byCode.get(j.code);
    out[j.code] = linked
      ? linked
      : row
        ? { valueText: row.valueText, kind: row.bin.kind }
        : { valueText: NO_DATA_LABEL, kind: "NO_DATA" };
  }
  return out;
}

// ── Loaders ─────────────────────────────────────────────────────────────

export type CustomOverlayDb = Pick<
  typeof prisma,
  "customDataset" | "customDatasetRow" | "customDatasetImport"
>;

export interface CustomOverlayGate {
  customImportsEnabled: boolean;
}

/** Bound on rows classified for one overlay (a state dataset needs ~56). */
export const MAX_OVERLAY_ROWS = 5_000;
/** Bound on datasets offered in the layer selector. */
export const MAX_OVERLAY_OPTIONS = 50;

export interface CustomOverlayOption {
  layer: string;
  datasetId: string;
  name: string;
  visibility: string;
}

export type CustomOverlayResult =
  | { status: "ok"; overlay: CustomOverlay }
  /** Disabled module, unknown id, or no access: indistinguishable on purpose. */
  | { status: "unavailable"; layer: string }
  /** Visible, but not renderable on a state map (wrong geo, no field, no rows). */
  | { status: "unsupported"; layer: string; reason: string }
  | { status: "error"; layer: string };

/** Human `dropped` entry for a non-ok result, for the ignored-param notice. */
export function overlayDroppedLabel(result: Exclude<CustomOverlayResult, { status: "ok" }>): string {
  return result.status === "unsupported"
    ? `l=${result.layer} (${result.reason})`
    : `l=${result.layer} (custom data not available)`;
}

function iso(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  return d instanceof Date ? d.toISOString() : d;
}

/** Datasets the viewer may overlay on the state map (STATE-keyed, committed). */
export async function listCustomOverlayOptions(
  viewer: OverlayViewer | null | undefined,
  gate: CustomOverlayGate,
  db: CustomOverlayDb = prisma
): Promise<CustomOverlayOption[]> {
  if (!gate.customImportsEnabled) return [];
  const visible = customDatasetVisibleWhere(viewer);
  if (visible === null) return [];
  const rows = await db.customDataset.findMany({
    where: { AND: [visible, { geoKind: "STATE" }, { activeImportId: { not: null } }] },
    orderBy: { name: "asc" },
    take: MAX_OVERLAY_OPTIONS,
    select: {
      id: true,
      name: true,
      visibility: true,
      ownerId: true,
      approvedById: true,
      approvedAt: true,
    },
  });
  // Defense in depth: re-check every row with the in-memory rule.
  return rows
    .filter((d) => canViewCustomDataset(viewer, d))
    .map((d) => ({
      layer: customLayerValue(d.id),
      datasetId: d.id,
      name: d.name,
      visibility: d.visibility,
    }));
}

/**
 * Resolve `l` into a classified overlay, enforcing the feature flag and
 * visibility. Never throws: database failures come back as `error`.
 */
export async function loadCustomOverlay(
  layer: string,
  viewer: OverlayViewer | null | undefined,
  gate: CustomOverlayGate,
  db: CustomOverlayDb = prisma
): Promise<CustomOverlayResult> {
  const datasetId = parseCustomLayer(layer);
  const canonical = datasetId ? customLayerValue(datasetId) : layer;
  if (!datasetId || !gate.customImportsEnabled || !viewer?.id) {
    return { status: "unavailable", layer: canonical };
  }

  try {
    const visible = customDatasetVisibleWhere(viewer);
    if (visible === null) {
      return { status: "unavailable", layer: canonical };
    }
    const dataset = await db.customDataset.findFirst({
      where: { AND: [{ id: datasetId }, visible] },
      select: {
        id: true,
        name: true,
        description: true,
        visibility: true,
        ownerId: true,
        approvedById: true,
        approvedAt: true,
        geoKind: true,
        activeImportId: true,
        fields: {
          orderBy: { sortOrder: "asc" },
          select: { name: true, label: true, dataType: true, isGeoKey: true, isMetric: true, unit: true },
        },
      },
    });
    if (!dataset || !canViewCustomDataset(viewer, dataset)) {
      return { status: "unavailable", layer: canonical };
    }
    if (dataset.geoKind !== "STATE") {
      return { status: "unsupported", layer: canonical, reason: "not a state-level dataset" };
    }
    if (!dataset.activeImportId) {
      return { status: "unsupported", layer: canonical, reason: "no committed import yet" };
    }
    const field = pickOverlayField(dataset.fields);
    if (!field) {
      return { status: "unsupported", layer: canonical, reason: "no value field to map" };
    }

    const [activeImport, rows] = await Promise.all([
      db.customDatasetImport.findUnique({
        where: { id: dataset.activeImportId },
        select: { committedAt: true, sourceUrl: true },
      }),
      db.customDatasetRow.findMany({
        where: { datasetId: dataset.id, importId: dataset.activeImportId },
        orderBy: { rowIndex: "asc" },
        // Read one sentinel row so exactly MAX_OVERLAY_ROWS is not misreported
        // as truncated; only the bounded set below reaches classification.
        take: MAX_OVERLAY_ROWS + 1,
        select: { geoKey: true, jurisdictionId: true, values: true },
      }),
    ]);

    if (rows.length === 0) {
      return { status: "unsupported", layer: canonical, reason: "no rows to map" };
    }

    return {
      status: "ok",
      overlay: buildCustomOverlay({
        dataset: {
          id: dataset.id,
          name: dataset.name,
          description: dataset.description,
          visibility: dataset.visibility,
          committedAt: iso(activeImport?.committedAt),
          sourceUrl: activeImport?.sourceUrl ?? null,
        },
        field,
        rows: rows.slice(0, MAX_OVERLAY_ROWS),
        truncated: rows.length > MAX_OVERLAY_ROWS,
      }),
    };
  } catch (error) {
    console.error("[custom-overlay] load failed", error);
    return { status: "error", layer: canonical };
  }
}
