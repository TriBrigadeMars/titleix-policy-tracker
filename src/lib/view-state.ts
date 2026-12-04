import type { InstrumentViewFilter } from "./queries";

/**
 * Canonical public view state shared by `/` and `/heatmap`.
 *
 * One vocabulary lives here. `InstrumentStatus` / `InstrumentType` in
 * `src/types` and `VALID_STATUSES` in `search-params.ts` are derived from these
 * arrays so the URL, the UI and the query layer cannot drift apart.
 *
 * Parsing is lenient: a shared public link degrades (bad values are ignored and
 * listed in `dropped`) instead of erroring.
 */

export const PILLARS = ["ix", "vi", "vii", "ada"] as const;
export const STATUSES = [
  "proposed",
  "passed",
  "effective",
  "enjoined",
  "failed",
  "vetoed",
  "repealed",
] as const;
export const INSTRUMENT_TYPES = [
  "bill",
  "statute",
  "regulation",
  "guidance",
  "executive_order",
  "litigation",
  "ordinance",
] as const;
export const TAG_LOGICS = ["or", "and"] as const;
export const REVIEW_STATES = ["verified", "all"] as const;
/** Target settings (`e`), stored on `Instrument.settings`. */
export const SETTINGS = ["k12", "postsec", "employment"] as const;
/** Editor-coded policy stance (`sd`), gated by `stanceEnabled`. */
export const STANCES = ["protective", "restrictive", "procedural", "uncoded"] as const;

export type Pillar = (typeof PILLARS)[number];
export type ViewStatus = (typeof STATUSES)[number];
export type ViewInstrumentType = (typeof INSTRUMENT_TYPES)[number];
export type TagLogic = (typeof TAG_LOGICS)[number];
export type ReviewState = (typeof REVIEW_STATES)[number];
export type ViewSetting = (typeof SETTINGS)[number];
export type ViewStance = (typeof STANCES)[number];
export type PolicyStanceValue = Uppercase<ViewStance>;

/** URL pillar token → canonical `PolicyPillar.id`. */
export const PILLAR_IDS: Record<Pillar, string> = {
  ix: "title_ix",
  vi: "title_vi",
  vii: "title_vii",
  ada: "ada_504",
};

/** Canonical `PolicyPillar.id` → URL token, or `null` when unknown. */
export function pillarTokenForId(id: string): Pillar | null {
  for (const token of PILLARS) {
    if (PILLAR_IDS[token] === id) return token;
  }
  return null;
}

/** Upper-case enum spellings used by Prisma and `src/types`. */
export type InstrumentStatusValue = Uppercase<ViewStatus>;
export type InstrumentTypeValue = Uppercase<ViewInstrumentType>;

export const INSTRUMENT_STATUS_VALUES = STATUSES.map(
  (s) => s.toUpperCase() as InstrumentStatusValue
);
export const INSTRUMENT_TYPE_VALUES = INSTRUMENT_TYPES.map(
  (t) => t.toUpperCase() as InstrumentTypeValue
);

/** Product cap for comparison columns (re-exported by `search-params.ts`). */
export const MAX_COMPARISON_JURISDICTIONS = 8;

/** Generous cap for issue-tag filters; the seeded set is 8. */
export const MAX_ISSUE_TAG_FILTERS = 32;

/** Longest single id / code / slug accepted from a list param. */
export const MAX_ID_LENGTH = 64;

/** Parse a comma-separated query param into a trimmed, unique, non-empty id list. */
export function parseIdList(value: string | null): string[] {
  if (!value) return [];

  const seen = new Set<string>();
  const ids: string[] = [];

  for (const entry of value.split(",")) {
    const id = entry.trim();
    if (!id || id.length > MAX_ID_LENGTH || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }

  return ids;
}

/** Hard cap on a serialized view query string (without the leading `?`). */
export const MAX_VIEW_QUERY_LENGTH = 2000;
/** Bound on distinct `src` values accepted from a URL. */
export const MAX_SOURCE_FILTERS = 16;

const PILLAR_ALIASES: Record<string, Pillar> = { "title-ix": "ix" };
const SOURCE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const TAG_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Prefix of a custom-dataset overlay layer (`l=user:<datasetId>`). */
export const CUSTOM_LAYER_PREFIX = "user:";
/** Dataset ids are cuids; accept the same conservative id alphabet as the API. */
const CUSTOM_DATASET_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Dataset id from an `l` value (`user:<datasetId>`), or `null` when the value
 * is not a well-formed custom layer. Syntax only: whether the viewer may see
 * the dataset is decided server-side (`src/lib/geo/custom-overlay.ts`).
 */
export function parseCustomLayer(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.slice(0, CUSTOM_LAYER_PREFIX.length).toLowerCase() !== CUSTOM_LAYER_PREFIX) {
    return null;
  }
  const id = trimmed.slice(CUSTOM_LAYER_PREFIX.length);
  return CUSTOM_DATASET_ID_PATTERN.test(id) ? id : null;
}

/** Canonical `l` value for a dataset id. */
export function customLayerValue(datasetId: string): string {
  return `${CUSTOM_LAYER_PREFIX}${datasetId}`;
}

export interface ViewState {
  /** Jurisdiction codes, in column order (≤ MAX_COMPARISON_JURISDICTIONS). */
  j: string[];
  /** Policy pillars. Default `["ix"]`. */
  p: Pillar[];
  /** Issue-tag slugs. Empty = all tags. */
  t: string[];
  /** How multiple `t` values combine. Default `"or"`. */
  tl: TagLogic;
  /** Target settings (`k12`, `postsec`, `employment`). Empty = all. */
  e: ViewSetting[];
  /** Instrument types. Empty = all. */
  it: ViewInstrumentType[];
  /** Instrument statuses. Empty = all. */
  st: ViewStatus[];
  /** Policy stance. Empty = all. Dropped unless `stanceEnabled`. */
  sd: ViewStance[];
  /** Review state. Clamped to `"verified"` unless EDITOR/ADMIN. */
  rv: ReviewState;
  /** Ingest sources (e.g. `congress`, `legiscan`, `fixture`). Empty = all. */
  src: string[];
  /**
   * Optional custom-dataset overlay (`user:<datasetId>`). Absent by default.
   * Not a filter: it never narrows instruments, so `isDefaultFilters`,
   * `countActiveFilters` and `resetFilters` leave it alone; it only rides
   * along in links so `/heatmap` and `/` keep the same overlay.
   */
  l?: string;
}

export interface ParsedView {
  state: ViewState;
  /** Human-readable `key=value` entries that were ignored. */
  dropped: string[];
}

export interface ParseViewOptions {
  /** Viewer role; only EDITOR / ADMIN may use `rv=all`. */
  role?: string | null;
  /** Known tag slugs in catalog (sort) order. When given, `t` is validated against it. */
  tagCatalog?: readonly string[];
  /**
   * Pillars the public view may actually filter on. Defaults to Title IX only
   * (`DEFAULT_ENABLED_PILLARS`): Phase 0 has no pillar column, so `?p=vi`
   * must be dropped rather than shown as a "Pillar: Title VI" chip over IX
   * data. Tests and Phase 1 pass `PILLARS` (all four).
   */
  enabledPillars?: readonly Pillar[];
  /**
   * Whether `sd` (policy stance) may be filtered on. Defaults to `false`,
   * matching `AppFeatureConfig.stanceEnabled`'s default.
   */
  stanceEnabled?: boolean;
}

export const DEFAULT_VIEW_STATE: ViewState = Object.freeze({
  j: [],
  p: ["ix"],
  t: [],
  tl: "or",
  e: [],
  it: [],
  st: [],
  sd: [],
  rv: "verified",
  src: [],
}) as ViewState;

/** Phase 0 public default: the database still only stores Title IX rows. */
export const DEFAULT_ENABLED_PILLARS: readonly Pillar[] = ["ix"];

export function defaultViewState(): ViewState {
  return {
    j: [],
    p: ["ix"],
    t: [],
    tl: "or",
    e: [],
    it: [],
    st: [],
    sd: [],
    rv: "verified",
    src: [],
  };
}

export type ViewSearchParams =
  | URLSearchParams
  | Record<string, string | string[] | undefined>;

function readAll(params: ViewSearchParams, key: string): string[] {
  if (params instanceof URLSearchParams) return params.getAll(key);
  const value = params[key];
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

/** Read every value for `key`, joined with commas (repeated keys are merged). */
function readParam(params: ViewSearchParams, key: string): string | null {
  const all = readAll(params, key);
  return all.length > 0 ? all.join(",") : null;
}

/** Last occurrence wins for scalar params (`tl`, `rv`). */
function readScalar(params: ViewSearchParams, key: string): string | null {
  const all = readAll(params, key);
  if (all.length === 0) return null;
  return all[all.length - 1];
}

function sortByCatalog<T extends string>(values: T[], catalog: readonly string[]): T[] {
  const rank = new Map(catalog.map((v, i) => [v, i]));
  return [...values].sort((a, b) => {
    const ra = rank.get(a);
    const rb = rank.get(b);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

function parseEnumList<T extends string>(
  key: string,
  raw: string | null,
  allowed: readonly T[],
  dropped: string[],
  aliases: Record<string, T> = {}
): T[] {
  const out: T[] = [];
  for (const entry of parseIdList(raw)) {
    const lower = entry.toLowerCase();
    const value = (aliases[lower] ?? lower) as T;
    if (!allowed.includes(value)) {
      dropped.push(`${key}=${entry}`);
      continue;
    }
    if (!out.includes(value)) out.push(value);
  }
  return sortByCatalog(out, allowed);
}

function canSeeAllReviewStates(role: string | null | undefined): boolean {
  return role === "EDITOR" || role === "ADMIN";
}

function rawQueryLength(params: ViewSearchParams): number {
  if (params instanceof URLSearchParams) return params.toString().length;
  const usp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    for (const v of Array.isArray(value) ? value : [value]) usp.append(key, v);
  }
  return usp.toString().length;
}

/**
 * Lenient parser for the public view. Never throws; anything ignored is
 * reported in `dropped`.
 */
export function parseView(
  params: ViewSearchParams,
  opts: ParseViewOptions = {}
): ParsedView {
  const dropped: string[] = [];
  const state = defaultViewState();

  // j: existing semantics (trimmed, unique), upper-cased, capped.
  const codes = parseIdList(readParam(params, "j")).map((c) => c.toUpperCase());
  const uniqueCodes = [...new Set(codes)];
  state.j = uniqueCodes.slice(0, MAX_COMPARISON_JURISDICTIONS);
  for (const extra of uniqueCodes.slice(MAX_COMPARISON_JURISDICTIONS)) {
    dropped.push(`j=${extra}`);
  }

  // Over-long links fall back to defaults for every non-`j` filter.
  if (rawQueryLength(params) > MAX_VIEW_QUERY_LENGTH) {
    dropped.push("query too long; filters reset");
    return { state, dropped };
  }

  const enabledPillars = opts.enabledPillars ?? DEFAULT_ENABLED_PILLARS;
  const pillars = parseEnumList(
    "p",
    readParam(params, "p"),
    enabledPillars,
    dropped,
    PILLAR_ALIASES
  );
  state.p = pillars.length > 0 ? pillars : ["ix"];

  const rawTags = parseIdList(readParam(params, "t"));
  const catalog = opts.tagCatalog;
  const tags: string[] = [];
  for (const entry of rawTags) {
    const slug = entry.toLowerCase();
    const valid = catalog ? catalog.includes(slug) : TAG_SLUG_PATTERN.test(slug);
    if (!valid || tags.length >= MAX_ISSUE_TAG_FILTERS) {
      dropped.push(`t=${entry}`);
      continue;
    }
    if (!tags.includes(slug)) tags.push(slug);
  }
  state.t = catalog ? sortByCatalog(tags, catalog) : [...tags].sort();

  const rawLogic = readScalar(params, "tl");
  if (rawLogic !== null) {
    const logic = rawLogic.trim().toLowerCase();
    if ((TAG_LOGICS as readonly string[]).includes(logic)) {
      // `tl` only combines two or more tags; a lone `tl=and` is ignored.
      state.tl = state.t.length >= 2 ? (logic as TagLogic) : "or";
    } else if (logic) {
      dropped.push(`tl=${rawLogic.trim()}`);
    }
  }

  state.e = parseEnumList("e", readParam(params, "e"), SETTINGS, dropped);
  state.it = parseEnumList("it", readParam(params, "it"), INSTRUMENT_TYPES, dropped);
  state.st = parseEnumList("st", readParam(params, "st"), STATUSES, dropped);
  state.sd = parseEnumList(
    "sd",
    readParam(params, "sd"),
    opts.stanceEnabled ? STANCES : [],
    dropped
  );

  const rawReview = readScalar(params, "rv");
  if (rawReview !== null) {
    const review = rawReview.trim().toLowerCase();
    if (review === "all") {
      if (canSeeAllReviewStates(opts.role)) state.rv = "all";
      else dropped.push("rv=all");
    } else if (review && review !== "verified") {
      dropped.push(`rv=${rawReview.trim()}`);
    }
  }

  const sources: string[] = [];
  for (const entry of parseIdList(readParam(params, "src"))) {
    const value = entry.toLowerCase();
    if (!SOURCE_PATTERN.test(value) || sources.length >= MAX_SOURCE_FILTERS) {
      dropped.push(`src=${entry}`);
      continue;
    }
    if (!sources.includes(value)) sources.push(value);
  }
  state.src = sources.sort();

  const rawLayer = readScalar(params, "l");
  if (rawLayer !== null && rawLayer.trim() !== "") {
    const datasetId = parseCustomLayer(rawLayer);
    if (datasetId) state.l = customLayerValue(datasetId);
    else dropped.push(`l=${rawLayer.trim()}`);
  }

  return { state, dropped };
}

function encodeList(values: readonly string[]): string {
  return values.map((v) => encodeURIComponent(v)).join(",");
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function serializeJ(state: Pick<ViewState, "j">): string {
  return state.j.length > 0 ? `j=${encodeList(state.j)}` : "";
}

/**
 * Deterministic query string (no leading `?`). Fixed key order, catalog-sorted
 * lists (`j` keeps column order), defaults omitted. Commas stay literal so the
 * existing `/?j=US,CA` links are unchanged. If the result would exceed
 * `MAX_VIEW_QUERY_LENGTH`, only `j` is kept.
 */
export function serializeView(state: ViewState, opts: { tagCatalog?: readonly string[] } = {}): string {
  const parts: string[] = [];
  const j = serializeJ(state);
  if (j) parts.push(j);

  const p = sortByCatalog([...new Set(state.p)], PILLARS);
  if (p.length > 0 && !sameList(p, DEFAULT_VIEW_STATE.p)) parts.push(`p=${encodeList(p)}`);

  const t = [...new Set(state.t)];
  const sortedT = opts.tagCatalog ? sortByCatalog(t, opts.tagCatalog) : t.sort();
  if (sortedT.length > 0) parts.push(`t=${encodeList(sortedT)}`);

  if (state.tl !== DEFAULT_VIEW_STATE.tl && sortedT.length >= 2) {
    parts.push(`tl=${state.tl}`);
  }

  const e = sortByCatalog([...new Set(state.e ?? [])], SETTINGS);
  if (e.length > 0) parts.push(`e=${encodeList(e)}`);

  const it = sortByCatalog([...new Set(state.it)], INSTRUMENT_TYPES);
  if (it.length > 0) parts.push(`it=${encodeList(it)}`);

  const st = sortByCatalog([...new Set(state.st)], STATUSES);
  if (st.length > 0) parts.push(`st=${encodeList(st)}`);

  const sd = sortByCatalog([...new Set(state.sd ?? [])], STANCES);
  if (sd.length > 0) parts.push(`sd=${encodeList(sd)}`);

  if (state.rv !== DEFAULT_VIEW_STATE.rv) parts.push(`rv=${state.rv}`);

  const src = [...new Set(state.src)].sort();
  if (src.length > 0) parts.push(`src=${encodeList(src)}`);

  // `user:` and the id alphabet are URL-safe, so the layer stays readable.
  const layerId = parseCustomLayer(state.l);
  if (layerId) parts.push(`l=${customLayerValue(layerId)}`);

  const query = parts.join("&");
  // Measure the URLSearchParams-encoded length too (commas expand to `%2C`),
  // matching `parseView`'s `rawQueryLength` check so a serialized link never
  // exceeds the cap and silently resets filters on reload.
  const queryLen = Math.max(query.length, new URLSearchParams(query).toString().length);
  if (queryLen > MAX_VIEW_QUERY_LENGTH) {
    // Keep `j` alone — unless even `j` breaks the cap (only possible for a
    // hand-built state; `parseView` caps `j` at 8 codes of 64 chars). Emitting
    // an over-cap URL would just get mangled by `parseView` on the next load,
    // so fall back to the bare default instead.
    const jLen = Math.max(j.length, new URLSearchParams(j).toString().length);
    return jLen <= MAX_VIEW_QUERY_LENGTH ? j : "";
  }
  return query;
}

/** `pathname` plus the canonical query for `state` with `patch` applied. */
export function buildViewHref(
  pathname: string,
  state: ViewState,
  patch: Partial<ViewState> = {}
): string {
  const query = serializeView({ ...state, ...patch });
  return query ? `${pathname}?${query}` : pathname;
}

/** True when every non-`j` filter is at its default. */
export function isDefaultFilters(state: ViewState): boolean {
  return (
    sameList(state.p, DEFAULT_VIEW_STATE.p) &&
    state.t.length === 0 &&
    // `tl` is meaningless with fewer than two tags, so a stray `tl=and` is
    // not an active filter on its own.
    (state.tl === DEFAULT_VIEW_STATE.tl || state.t.length < 2) &&
    (state.e?.length ?? 0) === 0 &&
    state.it.length === 0 &&
    state.st.length === 0 &&
    (state.sd?.length ?? 0) === 0 &&
    state.rv === DEFAULT_VIEW_STATE.rv &&
    state.src.length === 0
  );
}

/** Number of non-default filter values (each list entry counts once). */
export function countActiveFilters(state: ViewState): number {
  let n = 0;
  if (!sameList(state.p, DEFAULT_VIEW_STATE.p)) n += state.p.length;
  n +=
    state.t.length +
    (state.e?.length ?? 0) +
    state.it.length +
    state.st.length +
    (state.sd?.length ?? 0) +
    state.src.length;
  if (state.tl !== DEFAULT_VIEW_STATE.tl && state.t.length >= 2) n += 1;
  if (state.rv !== DEFAULT_VIEW_STATE.rv) n += 1;
  return n;
}

/** The view with every non-`j` filter reset to its default. */
export function resetFilters(state: ViewState): ViewState {
  const reset: ViewState = { ...defaultViewState(), j: [...state.j] };
  // The overlay is not a filter; "Reset all" keeps it.
  if (state.l) reset.l = state.l;
  return reset;
}

/**
 * Translate a parsed `ViewState` into query-layer filters
 * (`InstrumentViewFilter` in `queries.ts`). Tag slugs resolve against
 * `issueTags`; unknown slugs were already dropped by `parseView`.
 */
export function viewStateToFilter(
  state: ViewState,
  issueTags: readonly { id: string; slug: string }[]
): InstrumentViewFilter {
  const idBySlug = new Map(issueTags.map((t) => [t.slug, t.id]));
  return {
    statuses: state.st.map((s) => s.toUpperCase() as InstrumentStatusValue),
    types: state.it.map((t) => t.toUpperCase() as InstrumentTypeValue),
    sources: [...state.src],
    reviewState: state.rv,
    tagIds: state.t.flatMap((slug) => {
      const id = idBySlug.get(slug);
      return id ? [id] : [];
    }),
    tagLogic: state.tl,
  };
}

export const PILLAR_LABELS: Record<Pillar, string> = {
  ix: "Title IX",
  vi: "Title VI",
  vii: "Title VII",
  ada: "ADA / Section 504",
};

export const SETTING_LABELS: Record<ViewSetting, string> = {
  k12: "K-12",
  postsec: "Postsecondary",
  employment: "Employment",
};

export const INSTRUMENT_TYPE_LABELS: Record<ViewInstrumentType, string> = {
  bill: "Bill",
  statute: "Statute",
  regulation: "Regulation",
  guidance: "Guidance",
  executive_order: "Executive order",
  litigation: "Litigation",
  ordinance: "Ordinance",
};

export const STANCE_LABELS: Record<ViewStance, string> = {
  protective: "Protective",
  restrictive: "Restrictive",
  procedural: "Procedural",
  uncoded: "Not yet coded",
};

function titleCase(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export interface ActiveFilterChip {
  /** Stable key, e.g. `st:enjoined`. */
  id: string;
  /** Visible text, e.g. `Status: Enjoined`. */
  label: string;
  /** Screen-reader phrase, e.g. `Status is Enjoined`. */
  description: string;
  /** Patch that removes just this value. */
  patch: Partial<ViewState>;
}

/** One removable chip per non-default filter value, in serialization order. */
export function activeFilterChips(
  state: ViewState,
  tagLabels: ReadonlyMap<string, string> = new Map()
): ActiveFilterChip[] {
  const chips: ActiveFilterChip[] = [];
  const without = <T>(list: readonly T[], value: T) => list.filter((v) => v !== value);

  if (!sameList(state.p, DEFAULT_VIEW_STATE.p)) {
    for (const p of state.p) {
      const label = PILLAR_LABELS[p];
      const rest = without(state.p, p);
      chips.push({
        id: `p:${p}`,
        label: `Pillar: ${label}`,
        description: `Pillar is ${label}`,
        patch: { p: rest.length > 0 ? rest : ["ix"] },
      });
    }
  }
  for (const slug of state.t) {
    const label = tagLabels.get(slug) ?? slug;
    chips.push({
      id: `t:${slug}`,
      label: `Issue: ${label}`,
      description: `Issue is ${label}`,
      patch: { t: without(state.t, slug) },
    });
  }
  if (state.tl !== DEFAULT_VIEW_STATE.tl && state.t.length >= 2) {
    chips.push({
      id: "tl:and",
      label: "Match all selected issues",
      description: "Match all selected issues",
      patch: { tl: "or" },
    });
  }
  for (const e of state.e ?? []) {
    const label = SETTING_LABELS[e];
    chips.push({
      id: `e:${e}`,
      label: `Setting: ${label}`,
      description: `Setting is ${label}`,
      patch: { e: without(state.e, e) },
    });
  }
  for (const it of state.it) {
    const label = INSTRUMENT_TYPE_LABELS[it] ?? titleCase(it);
    chips.push({
      id: `it:${it}`,
      label: `Type: ${label}`,
      description: `Type is ${label}`,
      patch: { it: without(state.it, it) },
    });
  }
  for (const st of state.st) {
    chips.push({
      id: `st:${st}`,
      label: `Status: ${titleCase(st)}`,
      description: `Status is ${titleCase(st)}`,
      patch: { st: without(state.st, st) },
    });
  }
  for (const sd of state.sd ?? []) {
    const label = STANCE_LABELS[sd];
    chips.push({
      id: `sd:${sd}`,
      label: `Stance: ${label}`,
      description: `Stance is ${label}`,
      patch: { sd: without(state.sd, sd) },
    });
  }
  if (state.rv !== DEFAULT_VIEW_STATE.rv) {
    chips.push({
      id: "rv:all",
      label: "Review: include unreviewed",
      description: "Review state includes unreviewed",
      patch: { rv: "verified" },
    });
  }
  for (const src of state.src) {
    chips.push({
      id: `src:${src}`,
      label: `Source: ${src}`,
      description: `Source is ${src}`,
      patch: { src: without(state.src, src) },
    });
  }
  return chips;
}

// ── Lifecycle status presets (Tier 2 drawer) ────────────────

export type StatusPresetId = "all" | "law" | "pending" | "court" | "dead";

export interface StatusPreset {
  id: StatusPresetId;
  label: string;
  statuses: readonly ViewStatus[];
}

/** Quick `st` presets. Anything else is shown as "Custom". */
export const STATUS_PRESETS: readonly StatusPreset[] = [
  { id: "all", label: "All", statuses: [] },
  { id: "law", label: "Law on the books", statuses: ["passed", "effective"] },
  { id: "pending", label: "Pending", statuses: ["proposed"] },
  { id: "court", label: "In court", statuses: ["enjoined"] },
  { id: "dead", label: "Dead", statuses: ["failed", "vetoed", "repealed"] },
];

/** The preset matching `st` exactly (order-insensitive), or `"custom"`. */
export function statusPresetFor(st: readonly ViewStatus[]): StatusPresetId | "custom" {
  const sorted = sortByCatalog([...new Set(st)], STATUSES);
  for (const preset of STATUS_PRESETS) {
    if (sameList(sorted, preset.statuses)) return preset.id;
  }
  return "custom";
}

/** The `src` value list that hides the demo `fixture` corpus. */
export function sourcesWithoutDemo(known: readonly string[]): string[] {
  return [...new Set(known.filter((s) => s !== "fixture"))].sort();
}

/** Known ingest sources (`Instrument.source`), in display order. */
export const KNOWN_SOURCES = [
  "congress",
  "federalregister",
  "legiscan",
  "openstates",
  "fixture",
] as const;

export const SOURCE_LABELS: Record<(typeof KNOWN_SOURCES)[number], string> = {
  congress: "Congress.gov",
  federalregister: "Federal Register",
  legiscan: "LegiScan",
  openstates: "Open States",
  fixture: "Demo data",
};
