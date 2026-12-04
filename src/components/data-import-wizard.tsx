"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { LibraryRole } from "@/components/library-shell";

/**
 * Five-step "Pipe In Data" wizard (blueprint Track 3.3).
 *
 *   1. Upload / Connect      POST /api/imports
 *   2. Auto-Detect & Map     POST /api/imports/[id]/preview
 *   3. Validate & Preview    (response body from step 2)
 *   4. Commit                POST /api/imports/[id]/commit
 *   5. Overlay & Toggle      heatmap / matrix links
 *
 * The server routes are the authority for validation and authorization. This
 * component mirrors only what it must to keep the form honest: the 25 MB cap,
 * the role-based visibility choices, and the mandatory County-vs-ZCTA choice
 * when a 5-digit code column is ambiguous.
 *
 * Response shapes are read defensively (see `normalizeCreateResponse`,
 * `normalizePreviewResponse`, `normalizeCommitResponse`) so a small envelope
 * change cannot strand a user mid-import.
 */

export const IMPORT_STEPS = [
  { id: 1, title: "Upload / Connect", hint: "File or URL" },
  { id: 2, title: "Auto-Detect & Map", hint: "Columns and geography" },
  { id: 3, title: "Validate & Preview", hint: "Diff before writing" },
  { id: 4, title: "Commit", hint: "Write rows atomically" },
  { id: 5, title: "Overlay & Toggle", hint: "Map and matrix" },
] as const;

export type WizardStep = 1 | 2 | 3 | 4 | 5;

// ── Dataset configuration ──────────────────────────────────────────────────

export const IMPORT_GEO_KINDS = [
  "NONE",
  "STATE",
  "COUNTY",
  "TRACT",
  "BLOCK_GROUP",
  "ZCTA",
  "CAMPUS",
  "BILL",
] as const;
export type ImportGeoKind = (typeof IMPORT_GEO_KINDS)[number];

export const IMPORT_FIELD_TYPES = ["string", "number", "boolean", "date"] as const;
export type ImportFieldType = (typeof IMPORT_FIELD_TYPES)[number];

export const IMPORT_VISIBILITIES = ["PRIVATE", "INTERNAL", "PUBLIC"] as const;
export type ImportVisibility = (typeof IMPORT_VISIBILITIES)[number];

export const IMPORT_VISIBILITY_LABELS: Record<ImportVisibility, string> = {
  PRIVATE: "Private (only me)",
  INTERNAL: "Internal (editors and admins)",
  PUBLIC: "Public (requires ADMIN approval)",
};

/**
 * Visibilities a role may choose for a new dataset. READERs stay private;
 * EDITORs may share internally; PUBLIC is an ADMIN-only pick (the API also
 * refuses to publish without an admin).
 */
export function allowedImportVisibilities(role: LibraryRole): ImportVisibility[] {
  if (role === "ADMIN") return ["PRIVATE", "INTERNAL", "PUBLIC"];
  if (role === "EDITOR") return ["PRIVATE", "INTERNAL"];
  return ["PRIVATE"];
}

export const IMPORT_SOURCE_KINDS = ["FILE", "URL", "ARCGIS", "DATAPACKAGE"] as const;
export type ImportSourceKind = (typeof IMPORT_SOURCE_KINDS)[number];

/** Remote source kind -> the `mode` accepted by `POST /api/imports`. */
export function remoteImportMode(
  sourceKind: Exclude<ImportSourceKind, "FILE">
): "url" | "arcgis" | "datapackage" {
  if (sourceKind === "ARCGIS") return "arcgis";
  if (sourceKind === "DATAPACKAGE") return "datapackage";
  return "url";
}

// ── Client-side upload validation ──────────────────────────────────────────

/** Mirror of the server's 25 MB cap for custom dataset uploads. */
export const MAX_IMPORT_BYTES = 25 * 1024 * 1024;

export const IMPORT_ACCEPT =
  ".csv,.tsv,.json,.geojson,.topojson,text/csv,text/tab-separated-values,application/json,application/geo+json";

export const IMPORT_EXTENSIONS = [".csv", ".tsv", ".json", ".geojson", ".topojson"] as const;

/** Returns a human-readable rejection message for an oversized file, or null. */
export function importFileSizeError(file: File | null): string | null {
  if (file && file.size > MAX_IMPORT_BYTES) {
    const mb = file.size / (1024 * 1024);
    return `"${file.name}" is ${mb.toFixed(1)} MB; the upload limit is 25 MB.`;
  }
  return null;
}

/** Remote sources must be fetched over TLS; http/javascript URLs are refused. */
export function isHttpsImportUrl(value: string): boolean {
  return /^https:\/\//i.test(value.trim());
}

/** Size + extension check run before the bytes leave the browser. */
export function importFileError(file: File | null): string | null {
  if (!file) return null;
  const sizeError = importFileSizeError(file);
  if (sizeError) return sizeError;
  const lower = file.name.toLowerCase();
  const accepted =
    lower.endsWith("datapackage.json") ||
    IMPORT_EXTENSIONS.some((ext) => lower.endsWith(ext));
  if (!accepted) {
    return `"${file.name}" is not a supported dataset file. Use CSV, TSV, JSON, GeoJSON, TopoJSON or datapackage.json.`;
  }
  return null;
}

// ── Detection & preview shapes ─────────────────────────────────────────────

export interface ImportDetection {
  geoKind: ImportGeoKind;
  geoColumn: string | null;
  billColumn: string | null;
  /** 4-digit Excel-stripped FIPS values recovered by zero-padding to 5 digits. */
  zeroPadRecoveries: number;
  /** True when a 5-digit column could be either County FIPS or a ZCTA. */
  needsDisambiguation: boolean;
  candidates: ImportGeoKind[];
  note: string | null;
}

export type DisambiguationChoice = "COUNTY" | "ZCTA";

export interface ImportFieldDraft {
  name: string;
  label: string;
  dataType: ImportFieldType;
  isGeoKey: boolean;
  isMetric: boolean;
}

export interface ImportSession {
  importId: string;
  datasetId: string;
  datasetName: string | null;
  /** Visibility actually stored (a requested PUBLIC may have been downgraded). */
  visibility: ImportVisibility | null;
  detection: ImportDetection;
  fields: ImportFieldDraft[];
  columns: string[];
  /** Server explanation when a requested visibility was downgraded. */
  notice: string | null;
}

export interface ImportPreviewSummary {
  rowCount: number;
  validCount: number;
  insertCount: number;
  replaceCount: number;
  rejectedCount: number;
  columns: string[];
  sampleRows: Record<string, unknown>[];
  hasErrorsCsv: boolean;
}

export interface ImportCommitSummary {
  importId: string | null;
  datasetId: string | null;
  committedCount: number;
}

// ── Pure helpers ───────────────────────────────────────────────────────────

export function isImportGeoKind(value: unknown): value is ImportGeoKind {
  return typeof value === "string" && (IMPORT_GEO_KINDS as readonly string[]).includes(value);
}

export function isImportFieldType(value: unknown): value is ImportFieldType {
  return typeof value === "string" && (IMPORT_FIELD_TYPES as readonly string[]).includes(value);
}

export function isImportVisibility(value: unknown): value is ImportVisibility {
  return typeof value === "string" && (IMPORT_VISIBILITIES as readonly string[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function num(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

/**
 * Normalize the detection block returned by `POST /api/imports`. Unknown or
 * missing fields degrade to `NONE` / zero so the wizard can still render.
 */
export function normalizeDetection(raw: unknown): ImportDetection {
  const r = isRecord(raw) ? raw : {};
  const candidates = Array.isArray(r.candidates)
    ? r.candidates.filter(isImportGeoKind)
    : [];
  const geoKind = isImportGeoKind(r.geoKind)
    ? r.geoKind
    : isImportGeoKind(r.kind)
      ? r.kind
      : isImportGeoKind(r.detectedKind)
        ? r.detectedKind
        : "NONE";
  const zeroPadRecoveries = num(
    r.zeroPadRecoveries ?? r.zeroPadRecovered ?? r.zeroPaddedCount ?? r.zeroPadFipsCount
  );
  return {
    geoKind,
    geoColumn: str(r.geoColumn) ?? str(r.column) ?? str(r.detectedColumn),
    billColumn: str(r.billColumn) ?? str(r.instrumentColumn),
    zeroPadRecoveries,
    needsDisambiguation:
      r.needsDisambiguation === true ||
      (candidates.includes("COUNTY") && candidates.includes("ZCTA")),
    candidates,
    note: str(r.note) ?? str(r.message),
  };
}

/**
 * Sentence tail for the step-2 zero-pad recovery notice, or null when the
 * notice must stay hidden (no recoveries, or a count that is not a number).
 */
export function zeroPadRecoverySuffix(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  return `${count === 1 ? "4-digit Excel FIPS code" : "4-digit Excel FIPS codes"} recovered by zero-padding to 5 digits.`;
}

/** True when the wizard must force an explicit County-vs-ZCTA choice. */
export function requiresGeoDisambiguation(detection: ImportDetection | null): boolean {
  return detection?.needsDisambiguation === true;
}

/** County FIPS vs ZCTA when the user had to pick; otherwise the detected kind. */
export function resolvedGeoKind(
  detection: ImportDetection | null,
  choice: DisambiguationChoice | null
): ImportGeoKind | null {
  if (requiresGeoDisambiguation(detection)) {
    return choice;
  }
  if (choice) return choice;
  if (!detection || detection.geoKind === "NONE") return null;
  return detection.geoKind;
}

/**
 * Gating helper for "Next: Preview". A detected ambiguity blocks progress until
 * the user picks County FIPS or ZCTA; everything else may continue.
 */
export function canContinueFromMapping(
  detection: ImportDetection | null,
  choice: DisambiguationChoice | null
): boolean {
  if (!detection) return false;
  if (!requiresGeoDisambiguation(detection)) return true;
  return choice === "COUNTY" || choice === "ZCTA";
}

function normalizeField(raw: unknown): ImportFieldDraft | null {
  if (typeof raw === "string" && raw.trim()) {
    const name = raw.trim();
    return { name, label: name, dataType: "string", isGeoKey: false, isMetric: false };
  }
  if (!isRecord(raw)) return null;
  const name = str(raw.name) ?? str(raw.key) ?? str(raw.column);
  if (!name) return null;
  return {
    name,
    label: str(raw.label) ?? name,
    dataType: isImportFieldType(raw.dataType) ? raw.dataType : "string",
    isGeoKey: raw.isGeoKey === true,
    isMetric: raw.isMetric === true,
  };
}

function draftFields(rawFields: unknown, columns: string[], geoColumn: string | null): ImportFieldDraft[] {
  const list = Array.isArray(rawFields) ? rawFields : [];
  const drafts = list
    .map(normalizeField)
    .filter((field): field is ImportFieldDraft => field !== null);
  if (drafts.length === 0) {
    return columns.map((name) => ({
      name,
      label: name,
      dataType: "string" as const,
      isGeoKey: name === geoColumn,
      isMetric: false,
    }));
  }
  if (geoColumn) {
    for (const field of drafts) {
      if (field.name === geoColumn) field.isGeoKey = true;
    }
  }
  return drafts;
}

function columnsFromSample(rows: Record<string, unknown>[]): string[] {
  const seen: string[] = [];
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!seen.includes(key)) seen.push(key);
    }
  }
  return seen;
}

function parseColumns(raw: unknown): string[] {
  return Array.isArray(raw)
    ? raw.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];
}

/**
 * Read the create response. Accepts `{ importId, datasetId, detection, fields }`,
 * `{ import: { id, datasetId }, dataset: { id, fields } }`, or a flat record
 * that simply carries `id` plus `detection`. Returns null when no import id is
 * present, which is the one thing the wizard cannot continue without.
 */
export function normalizeCreateResponse(body: unknown): ImportSession | null {
  if (!isRecord(body)) return null;
  const imp = isRecord(body.import) ? body.import : {};
  const dataset = isRecord(body.dataset) ? body.dataset : {};
  const importId = str(body.importId) ?? str(imp.id) ?? str(body.id);
  if (!importId) return null;

  const detection = normalizeDetection(
    body.detection ?? imp.detection ?? body.detected ?? dataset.detection
  );
  const rawColumns = [
    ...parseColumns(body.headers),
    ...parseColumns(body.columns),
    ...parseColumns(imp.columns),
    ...parseColumns(dataset.columns),
  ];
  const columns = [...new Set(rawColumns)];

  const datasetId =
    str(body.datasetId) ?? str(imp.datasetId) ?? str(dataset.id) ?? importId;
  const fields = draftFields(
    body.fields ?? imp.fields ?? dataset.fields,
    columns,
    detection.geoColumn
  );

  return {
    importId,
    datasetId,
    datasetName: str(body.name) ?? str(dataset.name) ?? str(imp.datasetName),
    visibility: isImportVisibility(body.visibility) ? body.visibility : null,
    detection,
    fields,
    columns: columns.length > 0 ? columns : fields.map((field) => field.name),
    notice: str(body.notice) ?? str(imp.notice),
  };
}

/** Read `POST /api/imports/[id]/preview` into the counts Step 3 renders. */
export function normalizePreviewResponse(body: unknown): ImportPreviewSummary {
  const root = isRecord(body) ? body : {};
  const preview = isRecord(root.preview) ? root.preview : root;

  const records = (value: unknown): Record<string, unknown>[] =>
    Array.isArray(value) ? value.filter(isRecord) : [];

  const inserted = records(preview.inserted);
  const replaced = records(preview.replaced);
  const rejected = records(preview.rejected);
  const legacySample = records(preview.sampleRows).concat(
    records(preview.samples),
    records(preview.rows),
    records(preview.sample)
  );
  const sampleRows = (inserted.length > 0 || replaced.length > 0
    ? [...inserted, ...replaced]
    : legacySample
  ).slice(0, 20);

  const count = (...values: unknown[]): number | null => {
    for (const value of values) {
      if (typeof value === "number" && Number.isFinite(value)) return value;
      if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
        return Number(value);
      }
    }
    return null;
  };

  const rowCount = count(root.rowCount, preview.rowCount, preview.totalRows, preview.total) ?? 0;
  const insertCount =
    count(root.insertedCount, preview.insertedCount, preview.insertCount, preview.inserts) ??
    inserted.length;
  const replaceCount =
    count(root.replacedCount, preview.replacedCount, preview.replaceCount, preview.replacements) ??
    replaced.length;
  const rejectedCount =
    count(root.rejectedCount, preview.rejectedCount, preview.rejected) ?? rejected.length;
  const validCount =
    count(root.validCount, preview.validCount, preview.valid) ??
    Math.max(0, rowCount - rejectedCount);

  const columns =
    parseColumns(preview.columns).length > 0
      ? parseColumns(preview.columns)
      : columnsFromSample(sampleRows);

  return {
    rowCount,
    validCount,
    insertCount,
    replaceCount,
    rejectedCount,
    columns,
    sampleRows,
    hasErrorsCsv: root.hasErrorsCsv === true || rejectedCount > 0,
  };
}

/** Read `POST /api/imports/[id]/commit`, falling back to the session ids. */
export function normalizeCommitResponse(
  body: unknown,
  fallback: { importId: string | null; datasetId: string | null }
): ImportCommitSummary {
  const root = isRecord(body) ? body : {};
  const imp = isRecord(root.import) ? root.import : {};
  const dataset = isRecord(root.dataset) ? root.dataset : {};
  return {
    importId: str(root.importId) ?? str(imp.id) ?? fallback.importId,
    datasetId: str(root.datasetId) ?? str(dataset.id) ?? fallback.datasetId,
    committedCount: num(
      root.committedCount ??
        root.insertedCount ??
        root.rowCount ??
        imp.rowCount ??
        imp.insertedCount
    ),
  };
}

/** Downloadable validation log generated by the preview step. */
export function errorsCsvHref(importId: string): string {
  return `/api/imports/${encodeURIComponent(importId)}/errors`;
}

/** One-click overlays for a committed dataset (`?l=user:<id>`). */
export function datasetOverlayHrefs(datasetId: string): { map: string; matrix: string } {
  const layer = `user:${encodeURIComponent(datasetId)}`;
  return {
    map: `/heatmap?l=${layer}`,
    matrix: `/?l=${layer}`,
  };
}

/** Render a cell without ever trusting it as markup. */
export function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return "[unserializable]";
    }
  }
  return String(value);
}

export interface ColumnMappingPayload {
  fields: Record<string, string>;
  geo: { column: string; kind: ImportGeoKind | null } | null;
  metrics: string[];
  labels: string[];
}

/**
 * Build the `ColumnMapping` the preview route validates. The 5-digit choice
 * (County FIPS vs ZCTA) becomes the confirmed `geo.kind`; numeric and
 * metric-flagged columns are sent as metrics, everything else is kept verbatim.
 */
export function buildColumnMapping(
  fields: ImportFieldDraft[],
  detection: ImportDetection | null,
  choice: DisambiguationChoice | null
): ColumnMappingPayload {
  const geoKind = detection?.geoColumn ? resolvedGeoKind(detection, choice) : null;
  return {
    fields: Object.fromEntries(
      fields.map((field) => [field.name, field.label.trim() || field.name])
    ),
    geo: detection?.geoColumn ? { column: detection.geoColumn, kind: geoKind } : null,
    metrics: fields
      .filter((field) => field.isMetric || field.dataType === "number")
      .map((field) => field.name),
    labels: fields
      .filter((field) => !field.isMetric && field.dataType !== "number")
      .map((field) => field.name),
  };
}

/**
 * Preview body. The preview route is a strict `{ mapping }` envelope, so the
 * confirmed County/ZCTA kind travels as `mapping.geo.kind`.
 */
export function importPreviewBody(
  fields: ImportFieldDraft[],
  detection: ImportDetection | null,
  choice: DisambiguationChoice | null
): { mapping: ColumnMappingPayload } {
  return { mapping: buildColumnMapping(fields, detection, choice) };
}

/**
 * Commit body. Same mapping plus a top-level `geoKind` so an ambiguous 5-digit
 * column cannot be committed by guessing.
 */
export function importCommitBody(
  fields: ImportFieldDraft[],
  detection: ImportDetection | null,
  choice: DisambiguationChoice | null
): { geoKind?: ImportGeoKind; mapping: ColumnMappingPayload } {
  const mapping = buildColumnMapping(fields, detection, choice);
  const geoKind = resolvedGeoKind(detection, choice);
  return geoKind ? { geoKind, mapping } : { mapping };
}

export async function errorMessage(res: Response): Promise<string> {
  try {
    const body: unknown = await res.json();
    if (isRecord(body)) {
      if (typeof body.error === "string") return body.error;
      if (isRecord(body.error) && typeof body.error.message === "string") {
        return body.error.message;
      }
      if (typeof body.message === "string") return body.message;
    }
  } catch {
    // fall through to the HTTP status
  }
  return `Request failed (HTTP ${res.status})`;
}

/**
 * Read a success body as JSON. Proxies and offline shells sometimes answer
 * 200 with an HTML page; surface a clear message instead of leaking a raw
 * JSON parse error to the user.
 */
export async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    throw new Error(
      `The server returned a non-JSON response (HTTP ${res.status}). It may be restarting or behind a misconfigured proxy.`
    );
  }
}

// ── Presentation helpers ───────────────────────────────────────────────────

function StepIndicator({ current }: { current: WizardStep }) {
  return (
    <nav aria-label="Import progress">
      <ol className="flex flex-wrap gap-2">
        {IMPORT_STEPS.map((step) => {
          const isCurrent = step.id === current;
          const isDone = step.id < current;
          return (
            <li
              key={step.id}
              aria-current={isCurrent ? "step" : undefined}
              className={[
                "flex min-w-[9rem] flex-1 items-start gap-2 rounded-md border p-3 text-sm",
                isCurrent ? "border-primary bg-accent" : "",
                isDone ? "text-muted-foreground" : "",
              ]
                .filter(Boolean)
                .join(" ")}
            >
              <span
                aria-hidden="true"
                className={[
                  "flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-xs font-semibold",
                  isCurrent ? "border-primary bg-primary text-primary-foreground" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
              >
                {step.id}
              </span>
              <span>
                <span className="block font-medium">{step.title}</span>
                <span className="block text-xs text-muted-foreground">{step.hint}</span>
                {isCurrent && <span className="sr-only">Current step</span>}
              </span>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

export function ValidationPreview({
  summary,
  importId,
}: {
  summary: ImportPreviewSummary;
  importId: string;
}) {
  const counts: { label: string; value: number }[] = [
    { label: "Total rows", value: summary.rowCount },
    { label: "Valid rows", value: summary.validCount },
    { label: "New inserts", value: summary.insertCount },
    { label: "Replacements", value: summary.replaceCount },
    { label: "Rejected", value: summary.rejectedCount },
  ];

  return (
    <section aria-labelledby="import-preview-heading" className="space-y-4">
      <h2 id="import-preview-heading" className="text-lg font-semibold">
        Validate &amp; preview the diff
      </h2>

      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {counts.map((count) => (
          <div key={count.label} className="rounded-md border p-3">
            <dt className="text-xs text-muted-foreground">{count.label}</dt>
            <dd className="text-xl font-semibold">{count.value}</dd>
          </div>
        ))}
      </dl>

      {(summary.rejectedCount > 0 || summary.hasErrorsCsv) && (
        <p className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm">
          {summary.rejectedCount} row{summary.rejectedCount === 1 ? "" : "s"} failed validation and
          will not be written.{" "}
          <a
            href={errorsCsvHref(importId)}
            download
            className="font-semibold underline underline-offset-4"
          >
            Download errors.csv
          </a>
        </p>
      )}

      {summary.sampleRows.length === 0 ? (
        <p className="text-sm text-muted-foreground">The server returned no sample rows.</p>
      ) : (
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Sample of prepared rows</caption>
            <thead className="bg-muted">
              <tr>
                {summary.columns.map((column) => (
                  <th key={column} scope="col" className="px-3 py-2 font-medium">
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {summary.sampleRows.map((row, index) => (
                <tr key={index} className="border-t">
                  {summary.columns.map((column) => (
                    <td key={column} className="px-3 py-2 align-top">
                      {formatCellValue(row[column])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function OverlayStep({ summary }: { summary: ImportCommitSummary }) {
  const hrefs = summary.datasetId ? datasetOverlayHrefs(summary.datasetId) : null;

  return (
    <section aria-labelledby="import-overlay-heading" className="space-y-4">
      <h2 id="import-overlay-heading" className="text-lg font-semibold">
        Your dataset is live
      </h2>

      <dl className="grid gap-3 sm:grid-cols-2">
        <div className="rounded-md border p-3">
          <dt className="text-xs text-muted-foreground">Rows committed</dt>
          <dd className="text-xl font-semibold">{summary.committedCount}</dd>
        </div>
        <div className="rounded-md border p-3">
          <dt className="text-xs text-muted-foreground">Dataset ID</dt>
          <dd className="break-all font-mono text-sm">{summary.datasetId ?? "Unavailable"}</dd>
        </div>
      </dl>

      {hrefs ? (
        <div className="flex flex-wrap gap-2">
          <Button asChild>
            <Link href={hrefs.map}>Open on Map</Link>
          </Button>
          <Button asChild variant="outline">
            <Link href={hrefs.matrix}>View in Matrix</Link>
          </Button>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          The server did not return a dataset id, so overlays are unavailable.
        </p>
      )}

      {hrefs && (
        <p className="text-xs text-muted-foreground">
          Map: <code>{hrefs.map}</code> &middot; Matrix: <code>{hrefs.matrix}</code>
        </p>
      )}
    </section>
  );
}

// ── Wizard ─────────────────────────────────────────────────────────────────

type Mode = "upload" | "url";

interface DataImportWizardProps {
  userRole: LibraryRole;
}

export function DataImportWizard({ userRole }: DataImportWizardProps) {
  const visibilities = allowedImportVisibilities(userRole);

  const [step, setStep] = useState<WizardStep>(1);
  const [mode, setMode] = useState<Mode>("upload");
  const [sourceKind, setSourceKind] = useState<Exclude<ImportSourceKind, "FILE">>("URL");
  const [file, setFile] = useState<File | null>(null);
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [visibility, setVisibility] = useState<ImportVisibility>("PRIVATE");
  const [session, setSession] = useState<ImportSession | null>(null);
  const [fields, setFields] = useState<ImportFieldDraft[]>([]);
  const [choice, setChoice] = useState<DisambiguationChoice | null>(null);
  const [preview, setPreview] = useState<ImportPreviewSummary | null>(null);
  const [commit, setCommit] = useState<ImportCommitSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fileInputKey, setFileInputKey] = useState(0);

  // In-flight import request, aborted on unmount so a late response can never
  // touch state on a component that is gone (and superseded when a new
  // request starts).
  const requestRef = useRef<AbortController | null>(null);
  // Root element of the currently visible step, focused after every step
  // transition so keyboard and screen-reader users do not land on <body>
  // when the previous step's buttons unmount.
  const stepFocusRef = useRef<HTMLElement | null>(null);
  const skipFirstFocusRef = useRef(true);

  useEffect(
    () => () => {
      requestRef.current?.abort();
    },
    []
  );

  useEffect(() => {
    if (skipFirstFocusRef.current) {
      skipFirstFocusRef.current = false;
      return;
    }
    stepFocusRef.current?.focus();
  }, [step]);

  const detection = session?.detection ?? null;
  const ambiguous = requiresGeoDisambiguation(detection);
  const canPreview = canContinueFromMapping(detection, choice);

  function resetWizard() {
    setStep(1);
    setMode("upload");
    setSourceKind("URL");
    setFile(null);
    setUrl("");
    setName("");
    setVisibility("PRIVATE");
    setSession(null);
    setFields([]);
    setChoice(null);
    setPreview(null);
    setCommit(null);
    setBusy(false);
    setError(null);
    setFileInputKey((key) => key + 1);
  }

  async function onCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);

    if (!visibilities.includes(visibility)) {
      setError("Your role cannot use that visibility.");
      return;
    }
    if (!name.trim()) {
      setError("Give the dataset a name.");
      return;
    }

    let init: RequestInit;
    if (mode === "upload") {
      if (!file) {
        setError("Choose a dataset file to upload.");
        return;
      }
      const fileError = importFileError(file);
      if (fileError) {
        setError(fileError);
        return;
      }
      const form = new FormData();
      form.set("file", file);
      form.set("name", name.trim());
      form.set("visibility", visibility);
      init = { method: "POST", headers: { Accept: "application/json" }, body: form };
    } else {
      const trimmed = url.trim();
      if (!isHttpsImportUrl(trimmed)) {
        setError("Enter an https:// URL.");
        return;
      }
      init = {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          mode: remoteImportMode(sourceKind),
          url: trimmed,
          name: name.trim(),
          visibility,
        }),
      };
    }

    setBusy(true);
    const controller = new AbortController();
    requestRef.current?.abort();
    requestRef.current = controller;
    try {
      const res = await fetch("/api/imports", {
        ...init,
        credentials: "same-origin",
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(await errorMessage(res));
      const parsed = normalizeCreateResponse(await readJson(res));
      if (!parsed) throw new Error("The server did not return an import id.");
      setSession(parsed);
      setFields(parsed.fields);
      setChoice(null);
      setPreview(null);
      setStep(2);
    } catch (e) {
      if (controller.signal.aborted) return;
      setError(e instanceof Error ? e.message : "Upload failed");
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function onPreview() {
    if (!session) return;
    setError(null);
    if (!canPreview) {
      setError("Choose whether the 5-digit column is County FIPS or ZCTA before previewing.");
      return;
    }

    setBusy(true);
    const controller = new AbortController();
    requestRef.current?.abort();
    requestRef.current = controller;
    try {
      const res = await fetch(
        `/api/imports/${encodeURIComponent(session.importId)}/preview`,
        {
          method: "POST",
          credentials: "same-origin",
          signal: controller.signal,
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(importPreviewBody(fields, detection, choice)),
        }
      );
      if (!res.ok) throw new Error(await errorMessage(res));
      setPreview(normalizePreviewResponse(await readJson(res)));
      setStep(3);
    } catch (e) {
      if (controller.signal.aborted) return;
      setError(e instanceof Error ? e.message : "Preview failed");
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function onCommit() {
    if (!session) return;
    setError(null);
    if (!canContinueFromMapping(session.detection, choice)) {
      setError("Choose whether the 5-digit column is County FIPS or ZCTA before committing.");
      setStep(2);
      return;
    }
    setBusy(true);
    const controller = new AbortController();
    requestRef.current?.abort();
    requestRef.current = controller;
    try {
      const res = await fetch(
        `/api/imports/${encodeURIComponent(session.importId)}/commit`,
        {
          method: "POST",
          credentials: "same-origin",
          signal: controller.signal,
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(importCommitBody(fields, session.detection, choice)),
        }
      );
      if (!res.ok) throw new Error(await errorMessage(res));
      setCommit(
        normalizeCommitResponse(await readJson(res), {
          importId: session.importId,
          datasetId: session.datasetId,
        })
      );
      setStep(5);
    } catch (e) {
      if (controller.signal.aborted) return;
      setError(e instanceof Error ? e.message : "Commit failed");
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function updateField(index: number, patch: Partial<ImportFieldDraft>) {
    setFields((current) =>
      current.map((field, i) => (i === index ? { ...field, ...patch } : field))
    );
  }

  return (
    <div className="space-y-6">
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">Pipe In Data</h1>
        <p className="max-w-3xl text-sm text-muted-foreground">
          Bring your own CSV, TSV, JSON, GeoJSON, TopoJSON, Frictionless datapackage or ArcGIS
          FeatureServer layer into the tracker. Every import is previewed and diffed before it is
          written, and the final overlay is scoped to your dataset.
        </p>
      </header>

      <StepIndicator current={step} />

      {error && (
        <p role="alert" className="rounded-md border border-destructive/40 p-3 text-sm text-destructive">
          {error}
        </p>
      )}

      {step === 1 && (
        <form
          onSubmit={onCreate}
          aria-labelledby="import-upload-heading"
          ref={(el) => {
            stepFocusRef.current = el;
          }}
          tabIndex={-1}
          className="space-y-4 rounded-md border p-4 outline-none"
        >
          <h2 id="import-upload-heading" className="text-lg font-semibold">
            Upload or connect a dataset
          </h2>

          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">Source</legend>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="import-mode"
                value="upload"
                checked={mode === "upload"}
                onChange={() => setMode("upload")}
              />
              Upload a file
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="import-mode"
                value="url"
                checked={mode === "url"}
                onChange={() => setMode("url")}
              />
              Connect by URL
            </label>
          </fieldset>

          {mode === "upload" ? (
            <div className="space-y-1">
              <Label htmlFor="import-file">Dataset file</Label>
              <Input
                key={fileInputKey}
                id="import-file"
                type="file"
                accept={IMPORT_ACCEPT}
                onChange={(event) => {
                  const next = event.target.files?.[0] ?? null;
                  setFile(next);
                  setError(importFileError(next));
                }}
              />
              <p className="text-xs text-muted-foreground">
                CSV, TSV, JSON, GeoJSON, TopoJSON or datapackage.json. Maximum 25 MB.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="space-y-1">
                <Label htmlFor="import-source-kind">Link type</Label>
                <select
                  id="import-source-kind"
                  value={sourceKind}
                  onChange={(event) =>
                    setSourceKind(event.target.value as Exclude<ImportSourceKind, "FILE">)
                  }
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
                >
                  <option value="URL">Direct URL (CSV/TSV/JSON/GeoJSON)</option>
                  <option value="ARCGIS">ArcGIS FeatureServer</option>
                  <option value="DATAPACKAGE">Frictionless datapackage.json</option>
                </select>
              </div>
              <div className="space-y-1">
                <Label htmlFor="import-url">Dataset URL</Label>
                <Input
                  id="import-url"
                  type="url"
                  inputMode="url"
                  placeholder="https://"
                  pattern="https://.+"
                  title="Enter an https:// URL"
                  value={url}
                  onChange={(event) => setUrl(event.target.value)}
                />
              </div>
            </div>
          )}

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="dataset-name">Dataset name</Label>
              <Input
                id="dataset-name"
                name="dataset-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="e.g. Campus climate survey 2026"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="dataset-visibility">Visibility</Label>
              <select
                id="dataset-visibility"
                value={visibility}
                onChange={(event) => setVisibility(event.target.value as ImportVisibility)}
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
              >
                {visibilities.map((value) => (
                  <option key={value} value={value}>
                    {IMPORT_VISIBILITY_LABELS[value]}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {userRole === "EDITOR" && (
            <p className="text-xs text-muted-foreground">
              PUBLIC requires ADMIN approval. Editors may choose Private or Internal.
            </p>
          )}
          {userRole === "ADMIN" && (
            <p className="text-xs text-muted-foreground">
              Public datasets stay hidden until an ADMIN approves them.
            </p>
          )}

          <div className="flex justify-end">
            <Button type="submit" disabled={busy}>
              {busy ? "Analyzing…" : "Continue to mapping"}
            </Button>
          </div>
        </form>
      )}

      {step === 2 && session && (
        <section
          aria-labelledby="import-mapping-heading"
          ref={(el) => {
            stepFocusRef.current = el;
          }}
          tabIndex={-1}
          className="space-y-4 rounded-md border p-4 outline-none"
        >
          <h2 id="import-mapping-heading" className="text-lg font-semibold">
            Auto-detect &amp; map columns
          </h2>

          <div className="flex flex-wrap gap-2" aria-label="Detected geography">
            <Badge variant="secondary">
              Geography: {detection?.geoKind ?? "NONE"}
            </Badge>
            <Badge variant="outline">
              Column: {detection?.geoColumn ?? "not detected"}
            </Badge>
            {detection?.geoKind === "BILL" && (
              <Badge variant="outline">
                Bill column: {detection?.billColumn ?? detection?.geoColumn ?? "not detected"}
              </Badge>
            )}
          </div>

          {detection && detection.zeroPadRecoveries > 0 && zeroPadRecoverySuffix(detection.zeroPadRecoveries) && (
            <p className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm">
              <strong>{detection.zeroPadRecoveries}</strong>{" "}
              {zeroPadRecoverySuffix(detection.zeroPadRecoveries)}
            </p>
          )}

          {session.notice && (
            <p role="status" className="rounded-md border p-3 text-sm">
              {session.notice}
            </p>
          )}

          {ambiguous && (
            <fieldset className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-4">
              <legend className="px-1 text-sm font-semibold">
                Confirm the 5-digit geography code
              </legend>
              <p className="text-sm">
                This column holds 5-digit codes that could be either County FIPS or ZCTA codes.
                Choose one; the import cannot continue until you do.
              </p>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="geo-disambiguation"
                  value="COUNTY"
                  required
                  checked={choice === "COUNTY"}
                  onChange={() => setChoice("COUNTY")}
                />
                5-digit County FIPS
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="geo-disambiguation"
                  value="ZCTA"
                  required
                  checked={choice === "ZCTA"}
                  onChange={() => setChoice("ZCTA")}
                />
                5-digit ZCTA (ZIP Code Tabulation Area)
              </label>
            </fieldset>
          )}

          {fields.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              The server did not return a column list. Continue to the preview to confirm the
              detected types.
            </p>
          ) : (
            <div className="overflow-x-auto rounded-md border">
              <table className="w-full text-left text-sm">
                <caption className="sr-only">Field types and metric flags</caption>
                <thead className="bg-muted">
                  <tr>
                    <th scope="col" className="px-3 py-2 font-medium">
                      Field
                    </th>
                    <th scope="col" className="px-3 py-2 font-medium">
                      Type
                    </th>
                    <th scope="col" className="px-3 py-2 font-medium">
                      Metric
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {fields.map((field, index) => {
                    const typeId = `field-type-${index}`;
                    const metricId = `field-metric-${index}`;
                    return (
                      <tr key={field.name} className="border-t">
                        <td className="px-3 py-2">
                          <span className="font-medium">{field.label}</span>
                          {field.isGeoKey && (
                            <Badge variant="outline" className="ml-2">
                              geo key
                            </Badge>
                          )}
                          <span className="block font-mono text-xs text-muted-foreground">
                            {field.name}
                          </span>
                        </td>
                        <td className="px-3 py-2">
                          <label htmlFor={typeId} className="sr-only">
                            Type for {field.label}
                          </label>
                          <select
                            id={typeId}
                            value={field.dataType}
                            onChange={(event) =>
                              updateField(index, {
                                dataType: event.target.value as ImportFieldType,
                              })
                            }
                            className="h-9 rounded-md border border-input bg-background px-3 text-sm"
                          >
                            {IMPORT_FIELD_TYPES.map((type) => (
                              <option key={type} value={type}>
                                {type}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className="px-3 py-2">
                          <input
                            id={metricId}
                            type="checkbox"
                            checked={field.isMetric}
                            onChange={(event) =>
                              updateField(index, { isMetric: event.target.checked })
                            }
                            className="h-4 w-4 rounded border-input"
                          />
                          <label htmlFor={metricId} className="ml-2 text-sm">
                            Show as metric
                          </label>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <div className="flex flex-wrap justify-between gap-2">
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setError(null);
                setStep(1);
              }}
              disabled={busy}
            >
              Back
            </Button>
            <Button
              type="button"
              onClick={onPreview}
              disabled={busy || !canPreview}
              aria-describedby={!canPreview ? "disambiguation-required" : undefined}
            >
              {busy ? "Previewing…" : "Next: Preview"}
            </Button>
          </div>
          {!canPreview && (
            <p id="disambiguation-required" className="text-xs text-muted-foreground">
              Choose County FIPS or ZCTA to enable the preview.
            </p>
          )}
        </section>
      )}

      {step === 3 && preview && session && (
        <div
          aria-labelledby="import-preview-heading"
          ref={(el) => {
            stepFocusRef.current = el;
          }}
          tabIndex={-1}
          className="space-y-4 rounded-md border p-4 outline-none"
        >
          <ValidationPreview summary={preview} importId={session.importId} />
          <div className="flex flex-wrap justify-between gap-2">
            <Button type="button" variant="ghost" onClick={() => setStep(2)} disabled={busy}>
              Back
            </Button>
            <Button type="button" onClick={() => setStep(4)} disabled={busy}>
              Next: Commit
            </Button>
          </div>
        </div>
      )}

      {step === 4 && session && (
        <section
          aria-labelledby="import-commit-heading"
          ref={(el) => {
            stepFocusRef.current = el;
          }}
          tabIndex={-1}
          className="space-y-4 rounded-md border p-4 outline-none"
        >
          <h2 id="import-commit-heading" className="text-lg font-semibold">
            Commit this import
          </h2>
          <dl className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-md border p-3">
              <dt className="text-xs text-muted-foreground">Dataset</dt>
              <dd className="font-medium">{session.datasetName ?? (name.trim() || session.datasetId)}</dd>
            </div>
            <div className="rounded-md border p-3">
              <dt className="text-xs text-muted-foreground">Visibility</dt>
              <dd className="font-medium">
                {IMPORT_VISIBILITY_LABELS[session.visibility ?? visibility]}
              </dd>
            </div>
            <div className="rounded-md border p-3">
              <dt className="text-xs text-muted-foreground">Geography</dt>
              <dd className="font-medium">{choice ?? session.detection.geoKind}</dd>
            </div>
            <div className="rounded-md border p-3">
              <dt className="text-xs text-muted-foreground">Rows to write</dt>
              <dd className="font-medium">{preview ? preview.validCount : "—"}</dd>
            </div>
          </dl>
          <p className="text-sm text-muted-foreground">
            Committing swaps the active import atomically. A failed commit leaves the previous
            version of the dataset untouched.
          </p>
          <div className="flex flex-wrap justify-between gap-2">
            <Button type="button" variant="ghost" onClick={() => setStep(3)} disabled={busy}>
              Back
            </Button>
            <Button type="button" onClick={onCommit} disabled={busy}>
              {busy ? "Committing…" : "Commit Import"}
            </Button>
          </div>
        </section>
      )}

      {step === 5 && commit && (
        <div
          aria-labelledby="import-overlay-heading"
          ref={(el) => {
            stepFocusRef.current = el;
          }}
          tabIndex={-1}
          className="space-y-4 rounded-md border p-4 outline-none"
        >
          <OverlayStep summary={commit} />
          <div className="flex justify-end">
            <Button type="button" variant="outline" onClick={resetWizard}>
              Import another dataset
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
