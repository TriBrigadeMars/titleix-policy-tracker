/**
 * Census American Community Survey 5-Year disability tables at state and
 * county scales:
 *
 *   - `S1810`  disability characteristics (subject table)
 *   - `B18101` sex by age by disability status
 *   - `B18120` employment status by disability status
 *
 * Fetched from `api.census.gov` through `safeFetch` with an explicit host
 * allowlist. An optional `CENSUS_API_KEY` is sent as a query parameter and is
 * stripped from every stored URL and error message.
 *
 * Census sentinels (`-666666666`, `-888888888`, `-999999999`), blanks and
 * nulls become NULL with `NOT_REPORTED`, never 0. Derived shares are stored
 * only when both inputs are reported and the share lands in 0–100 %.
 */
import manifestJson from "../../../../datasets/acs-disability.json";
import { padCode, parseDelimitedRows, safeFetchDataset, sha256Hex } from "../bulk";
import { parseGeoManifest } from "../manifest";
import type { SafeFetchOptions } from "@/lib/net/safe-fetch";
import type {
  GeoAdapter,
  GeoAdapterPayload,
  GeoObservationInput,
  SuppressionReason,
} from "../types";
import { geoUnitId, lookupState, UnitSet } from "./common";

export const ACS_MANIFEST = parseGeoManifest(manifestJson, "datasets/acs-disability.json");

export const ACS_API_HOST = "api.census.gov";
export const ACS_ALLOWED_HOSTS: readonly string[] = [ACS_API_HOST];
export const CENSUS_API_KEY_ENV = "CENSUS_API_KEY";

export const ACS_TABLES = ["S1810", "B18101", "B18120"] as const;
export type AcsTable = (typeof ACS_TABLES)[number];

export const ACS_SCALES = ["STATE", "COUNTY"] as const;
export type AcsScale = (typeof ACS_SCALES)[number];

/** Subject tables live under `acs/acs5/subject`; detailed tables under `acs/acs5`. */
export const ACS_TABLE_PATHS: Readonly<Record<AcsTable, string>> = {
  S1810: "acs/acs5/subject",
  B18101: "acs/acs5",
  B18120: "acs/acs5",
};

/** A plain ACS estimate variable, e.g. `S1810_C03_001E` or `B18120_008E`. */
export const CENSUS_VARIABLE_RE = /^[A-Z]\d{4,5}(?:_C\d{2})?_\d{3}E$/;

export const CENSUS_SENTINELS: ReadonlySet<number> = new Set([
  -666666666,
  -888888888,
  -999999999,
]);

export type AcsCell = string | number | null;
export type AcsMatrix = ReadonlyArray<ReadonlyArray<AcsCell>>;

export interface AcsRequest {
  table: AcsTable;
  scale: AcsScale;
  /** ACS 5-year vintage end year, e.g. 2023 → `/data/2023/acs/acs5/...`. */
  vintage: number;
  /** Variable codes to request; defaults to the manifest's variables for the table. */
  variables?: readonly string[];
  /** Optional state FIPS filter for county requests. */
  withinState?: string;
}

export interface AcsDerivedMetric {
  code: string;
  table: AcsTable;
  numerator: string;
  denominator: string;
  multiplier: number;
}

/**
 * Shares computed from two reported variables. They are emitted only when
 * both inputs are reported, so a suppressed numerator or denominator stays
 * NULL, and only when the share lands inside [0, multiplier] (0–100 % for a
 * multiplier of 100): a negative or >100 % result means malformed upstream
 * cells, never a real share.
 */
export const ACS_DERIVED_METRICS: readonly AcsDerivedMetric[] = [
  {
    code: "disability_share",
    table: "S1810",
    numerator: "S1810_C03_001E",
    denominator: "S1810_C02_001E",
    multiplier: 100,
  },
  {
    code: "disability_employment_share",
    table: "B18120",
    numerator: "B18120_008E",
    denominator: "B18120_006E",
    multiplier: 100,
  },
];

function assertRequest(request: AcsRequest): void {
  if (!ACS_TABLES.includes(request.table)) {
    throw new Error(`Unknown ACS table ${String(request.table)}`);
  }
  if (!ACS_SCALES.includes(request.scale)) {
    throw new Error(`Unknown ACS scale ${String(request.scale)}`);
  }
  if (!Number.isInteger(request.vintage) || request.vintage < 2005) {
    throw new RangeError(`ACS vintage must be an integer year >= 2005 (got ${request.vintage})`);
  }
}

/** Variables a request must ask for, in stable order (NAME added at fetch). */
export function acsRequestVariables(request: AcsRequest): string[] {
  assertRequest(request);
  const out = new Set<string>();
  if (request.variables) {
    for (const raw of request.variables) {
      const variable = String(raw).trim().toUpperCase();
      if (variable) out.add(variable);
    }
    return [...out];
  }
  for (const metric of ACS_MANIFEST.metrics) {
    const source = metric.sourceColumn?.trim().toUpperCase() ?? "";
    if (!CENSUS_VARIABLE_RE.test(source) || !source.startsWith(request.table)) continue;
    out.add(source);
  }
  for (const derived of ACS_DERIVED_METRICS) {
    if (derived.table !== request.table) continue;
    out.add(derived.numerator);
    out.add(derived.denominator);
  }
  return [...out];
}

/** Census API URL for one table/scale/vintage, without the API key. */
export function acsRequestUrl(request: AcsRequest): string {
  const url = new URL(
    `https://${ACS_API_HOST}/data/${request.vintage}/${ACS_TABLE_PATHS[request.table]}`
  );
  const variables = acsRequestVariables(request);
  if (variables.length === 0) {
    throw new Error(`ACS ${request.table} request has no variables to fetch`);
  }
  url.searchParams.set("get", ["NAME", ...variables].join(","));
  url.searchParams.set("for", request.scale === "STATE" ? "state:*" : "county:*");
  if (request.scale === "COUNTY" && request.withinState) {
    url.searchParams.set("in", `state:${padCode(request.withinState, 2)}`);
  }
  return url.href;
}

/**
 * Map one Census cell. Sentinels, blanks, nulls and non-numeric text are
 * `NOT_REPORTED` with a NULL value. `0` is a genuine reported zero.
 */
export function censusCell(raw: AcsCell | undefined): {
  value: number | null;
  suppression: SuppressionReason;
} {
  if (raw === null || raw === undefined) return { value: null, suppression: "NOT_REPORTED" };
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || CENSUS_SENTINELS.has(raw)) {
      return { value: null, suppression: "NOT_REPORTED" };
    }
    return { value: raw, suppression: "NONE" };
  }
  const text = raw.trim();
  if (text === "") return { value: null, suppression: "NOT_REPORTED" };
  const n = Number(text.replace(/,/g, ""));
  if (!Number.isFinite(n) || CENSUS_SENTINELS.has(n)) {
    return { value: null, suppression: "NOT_REPORTED" };
  }
  return { value: n, suppression: "NONE" };
}

function headerIndex(header: readonly string[], column: string): number {
  return header.indexOf(column);
}

function cellText(row: readonly AcsCell[], index: number): string {
  if (index < 0) return "";
  const raw = row[index];
  return raw === null || raw === undefined ? "" : String(raw).trim();
}

function directMetricByVariable(): Map<string, string> {
  const byVariable = new Map<string, string>();
  for (const metric of ACS_MANIFEST.metrics) {
    const source = metric.sourceColumn?.trim().toUpperCase() ?? "";
    if (CENSUS_VARIABLE_RE.test(source)) byVariable.set(source, metric.code);
  }
  return byVariable;
}

/**
 * Parse one Census JSON response (header row + data rows) into geo units and
 * observations. Also accepts the same shape from an inline CSV/JSON fixture.
 */
export function parseAcsMatrix(matrix: AcsMatrix, request: AcsRequest): GeoAdapterPayload {
  assertRequest(request);
  if (matrix.length === 0) return { units: [], observations: [], dropped: 0 };

  const header = matrix[0].map((cell) => String(cell ?? "").trim());
  const stateIdx = headerIndex(header, "state");
  if (stateIdx < 0) {
    throw new Error(`Census ACS ${request.table} response is missing the "state" column`);
  }
  const countyIdx = headerIndex(header, "county");
  if (request.scale === "COUNTY" && countyIdx < 0) {
    throw new Error(`Census ACS ${request.table} county response is missing the "county" column`);
  }
  const nameIdx = headerIndex(header, "NAME");

  const requested = acsRequestVariables(request);
  const variables = requested.filter((v) => header.includes(v));
  if (requested.length > 0 && variables.length === 0) {
    throw new Error(
      `Census ACS ${request.table} response header is missing every requested variable (${requested.join(", ")})`
    );
  }
  const byVariable = directMetricByVariable();
  const unmappedVariables = variables.filter((v) => !byVariable.has(v));
  const derived = ACS_DERIVED_METRICS.filter(
    (d) => d.table === request.table && variables.includes(d.numerator) && variables.includes(d.denominator)
  );

  const units = new UnitSet();
  const observations: GeoObservationInput[] = [];
  const seen = new Set<string>();
  const periodStart = request.vintage - 4;
  const periodEnd = request.vintage;
  let dropped = 0;

  for (const row of matrix.slice(1)) {
    if (!row.length) continue;
    const unitId = resolveUnitId(row, request, stateIdx, countyIdx, nameIdx, units);
    if (!unitId) {
      dropped++;
      continue;
    }

    const values = new Map<string, number | null>();
    for (const variable of variables) {
      const { value, suppression } = censusCell(row[headerIndex(header, variable)]);
      values.set(variable, value);
      const metricCode = byVariable.get(variable);
      if (!metricCode) continue;
      const key = `${metricCode}\u0000${unitId}`;
      if (seen.has(key)) {
        dropped++;
        continue;
      }
      seen.add(key);
      observations.push({
        metricCode,
        geoUnitId: unitId,
        value,
        suppression,
        periodStart,
        periodEnd,
      });
    }

    for (const metric of derived) {
      const key = `${metric.code}\u0000${unitId}`;
      if (seen.has(key)) {
        dropped++;
        continue;
      }
      seen.add(key);
      const numerator = values.get(metric.numerator);
      const denominator = values.get(metric.denominator);
      // Both inputs reported, denominator positive, numerator non-negative,
      // and the share within [0, multiplier] (0–100 % for a multiplier of
      // 100). Anything else is malformed data and stays NULL.
      const computable =
        numerator !== null &&
        numerator !== undefined &&
        numerator >= 0 &&
        denominator !== null &&
        denominator !== undefined &&
        denominator > 0 &&
        (numerator / denominator) * metric.multiplier <= metric.multiplier;
      observations.push(
        computable
          ? {
              metricCode: metric.code,
              geoUnitId: unitId,
              value: (numerator / denominator) * metric.multiplier,
              numerator,
              denominator,
              suppression: "NONE",
              periodStart,
              periodEnd,
            }
          : {
              metricCode: metric.code,
              geoUnitId: unitId,
              value: null,
              suppression: "NOT_REPORTED",
              periodStart,
              periodEnd,
            }
      );
    }
  }

  return {
    units: units.list(),
    observations,
    dropped,
    warnings: unmappedVariables.length
      ? [`ACS ${request.table} variables without a metric: ${unmappedVariables.join(", ")}`]
      : [],
  };
}

function resolveUnitId(
  row: readonly AcsCell[],
  request: AcsRequest,
  stateIdx: number,
  countyIdx: number,
  nameIdx: number,
  units: UnitSet
): string | null {
  const stateRaw = cellText(row, stateIdx);
  if (!/^\d{1,2}$/.test(stateRaw)) return null;
  const stateFips = padCode(stateRaw, 2);

  if (request.scale === "STATE") {
    const state = lookupState(stateFips);
    return state ? units.addState(state) : null;
  }

  const countyRaw = cellText(row, countyIdx);
  if (!/^\d{1,3}$/.test(countyRaw)) return null;
  const fips5 = `${stateFips}${padCode(countyRaw, 3)}`;
  const name = cellText(row, nameIdx) || null;
  const state = lookupState(stateFips);
  const label = name ?? (state ? `${state.name} county ${fips5.slice(2)}` : `County ${fips5}`);
  units.addCounty(fips5, label);
  return geoUnitId("COUNTY", fips5);
}

/** Parse an inline fixture: Census JSON (array of arrays) or delimited CSV/TSV. */
export function matrixFromText(text: string): AcsMatrix {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    const json = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(json)) throw new Error("Census ACS fixture was not a JSON array");
    return json.map((row) =>
      Array.isArray(row)
        ? row.map((cell) =>
            cell === null || cell === undefined
              ? null
              : typeof cell === "number"
                ? cell
                : String(cell)
          )
        : [String(row)]
    );
  }
  return parseDelimitedRows(trimmed);
}

export interface AcsFixture {
  request: AcsRequest;
  /** Census JSON (array of arrays) or delimited CSV/TSV text. */
  data: string | AcsMatrix;
}

export type AcsDisabilitySource =
  | {
      kind: "api";
      requests: readonly AcsRequest[];
      /** Defaults to `process.env.CENSUS_API_KEY`. */
      apiKey?: string;
      fetchOptions?: SafeFetchOptions;
    }
  | { kind: "fixtures"; fixtures: readonly AcsFixture[] };

/** Remove a secret from text (URLs, error messages), including encoded forms. */
function redact(text: string, secret: string): string {
  if (!secret) return text;
  const variants = new Set([secret, encodeURIComponent(secret), encodeURIComponent(secret).replace(/%20/g, "+")]);
  let out = text;
  for (const variant of variants) {
    if (variant) out = out.split(variant).join("[REDACTED]");
  }
  return out;
}

function errorText(err: unknown): string {
  const parts: string[] = [];
  if (err instanceof Error) {
    parts.push(err.message);
    if (err.stack) parts.push(err.stack);
  } else {
    parts.push(String(err));
  }
  if (err && typeof err === "object" && "url" in err) {
    const url = (err as { url?: unknown }).url;
    if (typeof url === "string") parts.push(url);
  }
  return parts.join("\n");
}

interface FetchedMatrix {
  matrix: AcsMatrix;
  sha: string;
  cleanUrl: string;
  vintage: number;
}

async function fetchAcsMatrix(
  request: AcsRequest,
  source: Extract<AcsDisabilitySource, { kind: "api" }>
): Promise<FetchedMatrix> {
  const key = (source.apiKey ?? process.env[CENSUS_API_KEY_ENV] ?? "").trim();
  const cleanUrl = acsRequestUrl(request);
  const target = new URL(cleanUrl);
  if (key) target.searchParams.set("key", key);
  try {
    const dl = await safeFetchDataset(target.href, {
      ...source.fetchOptions,
      allowedHosts: ACS_ALLOWED_HOSTS,
    });
    const text = dl.text.trim();
    if (!text.startsWith("[")) {
      throw new Error("Census ACS API response was not a JSON array");
    }
    return {
      matrix: matrixFromText(text),
      sha: dl.contentSha256,
      cleanUrl: redact(cleanUrl, key),
      vintage: request.vintage,
    };
  } catch (err) {
    if (!key) {
      if (err instanceof Error) throw err;
      throw new Error(String(err));
    }
    // Always wrap: SafeFetchError.url can carry the keyed request even when
    // `message` does not, and URLSearchParams may encode the key.
    throw new Error(`Census ACS request failed: ${redact(errorText(err), key)}`);
  }
}

interface Aggregate {
  units: UnitSet;
  observations: GeoObservationInput[];
  dropped: number;
  warnings: string[];
  vintages: Set<number>;
}

function addPayload(agg: Aggregate, payload: GeoAdapterPayload): void {
  for (const unit of payload.units) agg.units.add(unit);
  agg.observations.push(...payload.observations);
  agg.dropped += payload.dropped ?? 0;
  agg.warnings.push(...(payload.warnings ?? []));
}

function finishAggregate(agg: Aggregate): GeoAdapterPayload {
  if (agg.vintages.size === 0) {
    throw new Error("Census ACS adapter received no state or county requests");
  }
  const vintage = Math.max(...agg.vintages);
  return {
    units: agg.units.list(),
    observations: agg.observations,
    dropped: agg.dropped,
    warnings: agg.warnings,
    release: { label: String(vintage), vintage: String(vintage) },
  };
}

export function createAcsDisabilityAdapter(options: { source: AcsDisabilitySource }): GeoAdapter {
  return {
    manifest: ACS_MANIFEST,
    async load() {
      const source = options.source;
      const agg: Aggregate = {
        units: new UnitSet(),
        observations: [],
        dropped: 0,
        warnings: [],
        vintages: new Set<number>(),
      };

      if (source.kind === "fixtures") {
        if (source.fixtures.length === 0) throw new Error("Census ACS fixture list is empty");
        const hashes: string[] = [];
        for (const fixture of source.fixtures) {
          const matrix =
            typeof fixture.data === "string" ? matrixFromText(fixture.data) : fixture.data;
          hashes.push(
            sha256Hex(typeof fixture.data === "string" ? fixture.data : JSON.stringify(fixture.data))
          );
          agg.vintages.add(fixture.request.vintage);
          addPayload(agg, parseAcsMatrix(matrix, fixture.request));
        }
        const payload = finishAggregate(agg);
        return {
          ...payload,
          release: {
            ...payload.release,
            contentSha256: sha256Hex(hashes.join("")),
            sourceUrl: null,
          },
        };
      }

      if (source.requests.length === 0) throw new Error("Census ACS request list is empty");
      const hashes: string[] = [];
      let firstUrl: string | null = null;
      for (const request of source.requests) {
        const fetched = await fetchAcsMatrix(request, source);
        hashes.push(fetched.sha);
        firstUrl ??= fetched.cleanUrl;
        agg.vintages.add(fetched.vintage);
        addPayload(agg, parseAcsMatrix(fetched.matrix, request));
      }
      const payload = finishAggregate(agg);
      return {
        ...payload,
        release: {
          ...payload.release,
          contentSha256: sha256Hex(hashes.join("")),
          sourceUrl: firstUrl,
        },
      };
    },
  };
}
