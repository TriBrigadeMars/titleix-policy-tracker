import { z } from "zod";
import {
  MAX_VIEW_QUERY_LENGTH,
  PILLARS,
  parseView,
  serializeView,
  type ParseViewOptions,
  type Pillar,
  type ViewState,
} from "@/lib/view-state";

/**
 * Saved views (blueprint Track 4.2, Layer 2).
 *
 * Three sources, one shape (`SavedViewSummary`):
 *  - built-in presets defined here (stable ids, never in the DB);
 *  - `SavedView` DB rows (`/api/views`, short `?v=<id>` links);
 *  - a per-browser library in localStorage (`titleix:views:v1`, ≤ 24 views),
 *    normalized like the appearance `ThemeLibrary`.
 *
 * Every stored query is canonicalized through `parseView` + `serializeView`,
 * so a view can never smuggle unknown params. Role clamping (`rv=all`) and
 * feature gating happen again when the view is rendered.
 *
 * This module is client-safe; DB access lives in `saved-views.server.ts`.
 */

export const LOCAL_VIEWS_STORAGE_KEY = "titleix:views:v1";
export const MAX_LOCAL_VIEWS = 24;
export const MAX_VIEW_NAME_LENGTH = 60;
export const MAX_VIEW_DESCRIPTION_LENGTH = 280;
export const MAX_VIEW_ID_LENGTH = 80;
/** Per-user cap on DB-saved views. */
export const MAX_DB_VIEWS_PER_USER = 50;

export type SavedViewKind = "builtin" | "preset" | "shared" | "mine" | "local";

export interface SavedViewSummary {
  id: string;
  name: string;
  description: string | null;
  /** Canonical view query, no leading `?`. */
  query: string;
  kind: SavedViewKind;
  /** True when the viewer may delete it (own DB view, ADMIN, or local). */
  canDelete: boolean;
}

export interface BuiltinPreset {
  id: string;
  name: string;
  description: string;
  query: string;
  /** Pillars (besides `ix`) that must be enabled for the preset to show. */
  requiresPillars: readonly Pillar[];
}

/**
 * Curated presets. Ids contain hyphens so they never collide with Prisma
 * cuids. Queries omit `j`, so applying a preset keeps the chosen columns.
 */
export const BUILTIN_PRESETS: readonly BuiltinPreset[] = [
  {
    id: "preset-campus-sv-dv",
    name: "Campus SV/DV & Harassment",
    description:
      "Harassment standards plus campus sexual assault, dating/domestic violence and stalking in postsecondary settings.",
    query: "t=campus-sa-clery,dating-dv-stalking,harassment&e=postsec",
    requiresPillars: [],
  },
  {
    id: "preset-athletics-coverage",
    name: "Athletics & Coverage Disputes",
    description: "Athletics eligibility and who-is-covered instruments.",
    query: "t=athletics,coverage",
    requiresPillars: [],
  },
  {
    id: "preset-enacted-law",
    name: "Active Enacted Law Only",
    description: "Passed and effective instruments only.",
    query: "st=passed,effective",
    requiresPillars: [],
  },
  {
    id: "preset-ix-ada",
    name: "Title IX + ADA Intersection",
    description: "Title IX and ADA / Section 504 instruments side by side.",
    query: "p=ix,ada",
    requiresPillars: ["ada"],
  },
];

/** Built-in presets whose required pillars are all enabled. */
export function availablePresets(enabledPillars: readonly Pillar[]): BuiltinPreset[] {
  return BUILTIN_PRESETS.filter((p) =>
    p.requiresPillars.every((pillar) => enabledPillars.includes(pillar))
  );
}

export function findBuiltinPreset(id: string): BuiltinPreset | undefined {
  return BUILTIN_PRESETS.find((p) => p.id === id);
}

export function presetSummary(preset: BuiltinPreset): SavedViewSummary {
  return {
    id: preset.id,
    name: preset.name,
    description: preset.description,
    query: preset.query,
    kind: "builtin",
    canDelete: false,
  };
}

/** Permissive parse options used only to canonicalize stored queries. */
const CANONICAL_PARSE: ParseViewOptions = {
  role: "ADMIN",
  enabledPillars: PILLARS,
  stanceEnabled: true,
};

/** Strip a leading `?` and any `v` param. */
function cleanQuery(query: string): URLSearchParams {
  const params = new URLSearchParams(query.trim().replace(/^\?/, ""));
  params.delete("v");
  return params;
}

/**
 * Canonical form of a view query: unknown params dropped, lists sorted,
 * defaults omitted. Returns `null` for over-long input — including input the
 * lenient parser would silently reset to defaults — so callers reject it
 * instead of storing a blank view.
 */
export function canonicalizeViewQuery(query: string): string | null {
  const params = cleanQuery(query);
  if (params.toString().length > MAX_VIEW_QUERY_LENGTH) return null;
  const { state } = parseView(params, CANONICAL_PARSE);
  return serializeView(state);
}

/**
 * Apply a saved view to the current state. The view's `j` wins when it has
 * one; otherwise the current columns are kept.
 */
export function applySavedView(
  current: Pick<ViewState, "j">,
  query: string,
  opts: ParseViewOptions = {}
): { state: ViewState; dropped: string[] } {
  const { state, dropped } = parseView(cleanQuery(query), opts);
  if (state.j.length === 0) state.j = [...current.j];
  return { state, dropped };
}

export type RawSearchParams = Record<string, string | string[] | undefined>;

/**
 * Resolve `?v=<id>` page params: start from the saved view's query and let
 * every explicit URL param (except `v`) override its key, so `?v=x&j=US,CA`
 * keeps the chosen columns.
 */
export function mergeViewQuery(viewQuery: string, params: RawSearchParams): RawSearchParams {
  const merged: RawSearchParams = {};
  for (const [key, value] of cleanQuery(viewQuery)) {
    const prev = merged[key];
    merged[key] = prev === undefined ? value : [...(Array.isArray(prev) ? prev : [prev]), value];
  }
  for (const [key, value] of Object.entries(params)) {
    if (key === "v" || value === undefined) continue;
    merged[key] = value;
  }
  return merged;
}

/** First `v` value from page params, trimmed and length-checked. */
export function readViewId(params: RawSearchParams): string | null {
  const raw = params.v;
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  if (!value || value.length > MAX_VIEW_ID_LENGTH) return null;
  return value;
}

// ── API validation ─────────────────────────────────────────

export const savedViewCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(MAX_VIEW_NAME_LENGTH),
    description: z.string().trim().max(MAX_VIEW_DESCRIPTION_LENGTH).optional(),
    query: z.string().max(MAX_VIEW_QUERY_LENGTH + 1),
    isPublic: z.boolean().optional(),
    isPreset: z.boolean().optional(),
  })
  .strict();

export type SavedViewCreate = z.infer<typeof savedViewCreateSchema>;

// ── localStorage library ───────────────────────────────────

export interface LocalSavedView {
  id: string;
  name: string;
  query: string;
  /** ISO timestamp. */
  createdAt: string;
}

export interface LocalViewLibrary {
  version: 1;
  views: LocalSavedView[];
}

function normalizeLocalView(raw: unknown): LocalSavedView | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  const id = typeof c.id === "string" ? c.id.trim().slice(0, MAX_VIEW_ID_LENGTH) : "";
  const name =
    typeof c.name === "string" ? c.name.trim().slice(0, MAX_VIEW_NAME_LENGTH) : "";
  if (!id || !name || typeof c.query !== "string") return null;
  const query = canonicalizeViewQuery(c.query);
  if (query === null) return null;
  const createdAt =
    typeof c.createdAt === "string" && !Number.isNaN(Date.parse(c.createdAt))
      ? c.createdAt
      : new Date(0).toISOString();
  return { id, name, query, createdAt };
}

/** Normalize untrusted persisted data; never throws. */
export function normalizeLocalViewLibrary(raw: unknown): LocalViewLibrary {
  const views: LocalSavedView[] = [];
  const list =
    raw && typeof raw === "object" && Array.isArray((raw as { views?: unknown }).views)
      ? ((raw as { views: unknown[] }).views)
      : [];
  const seen = new Set<string>();
  for (const entry of list) {
    const view = normalizeLocalView(entry);
    if (view && !seen.has(view.id)) {
      seen.add(view.id);
      views.push(view);
    }
    if (views.length >= MAX_LOCAL_VIEWS) break;
  }
  return { version: 1, views };
}

type ReadableStorage = Pick<Storage, "getItem">;
type WritableStorage = Pick<Storage, "setItem">;

export function readLocalViews(storage: ReadableStorage | null | undefined): LocalSavedView[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(LOCAL_VIEWS_STORAGE_KEY);
    return raw ? normalizeLocalViewLibrary(JSON.parse(raw)).views : [];
  } catch {
    return [];
  }
}

/** Persist `views`; false when storage is unavailable or full. */
export function writeLocalViews(
  storage: WritableStorage | null | undefined,
  views: readonly LocalSavedView[]
): boolean {
  if (!storage) return false;
  try {
    const library = normalizeLocalViewLibrary({ version: 1, views });
    storage.setItem(LOCAL_VIEWS_STORAGE_KEY, JSON.stringify(library));
    return true;
  } catch {
    return false;
  }
}

export type AddLocalViewResult =
  | { ok: true; views: LocalSavedView[]; view: LocalSavedView }
  | { ok: false; error: string };

function randomId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return `local-${c.randomUUID()}`;
  return `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Prepend a new view. Refuses (rather than evicting) when the library is full. */
export function addLocalView(
  views: readonly LocalSavedView[],
  input: { name: string; query: string },
  opts: { now?: Date; id?: string } = {}
): AddLocalViewResult {
  const name = input.name.trim().slice(0, MAX_VIEW_NAME_LENGTH);
  if (!name) return { ok: false, error: "Give the view a name." };
  if (views.length >= MAX_LOCAL_VIEWS) {
    return {
      ok: false,
      error: `You can save up to ${MAX_LOCAL_VIEWS} views in this browser. Delete one first.`,
    };
  }
  const query = canonicalizeViewQuery(input.query);
  if (query === null) return { ok: false, error: "This view is too long to save." };
  if (views.some((v) => v.name === name && v.query === query)) {
    return { ok: false, error: "You already saved this exact view in this browser." };
  }
  const view: LocalSavedView = {
    id: opts.id ?? randomId(),
    name,
    query,
    createdAt: (opts.now ?? new Date()).toISOString(),
  };
  return { ok: true, view, views: [view, ...views] };
}

export function removeLocalView(
  views: readonly LocalSavedView[],
  id: string
): LocalSavedView[] {
  return views.filter((v) => v.id !== id);
}

export function localViewSummary(view: LocalSavedView): SavedViewSummary {
  return {
    id: view.id,
    name: view.name,
    description: null,
    query: view.query,
    kind: "local",
    canDelete: true,
  };
}

/**
 * Where selecting a saved view navigates. DB / built-in views use `?v=<id>`
 * so the server resolves them and reports anything it had to drop; local
 * views inline their query. The current columns (`j`) are kept only when the
 * view does not carry its own.
 */
export function savedViewHref(
  pathname: string,
  view: Pick<SavedViewSummary, "id" | "kind" | "query">,
  currentJ: readonly string[]
): string {
  const ownJ = new URLSearchParams(view.query).has("j");
  const parts: string[] = [];
  if (view.kind === "local") {
    if (view.query) parts.push(view.query);
  } else {
    parts.push(`v=${encodeURIComponent(view.id)}`);
  }
  if (!ownJ && currentJ.length > 0) {
    parts.push(`j=${currentJ.map((c) => encodeURIComponent(c)).join(",")}`);
  }
  return parts.length > 0 ? `${pathname}?${parts.join("&")}` : pathname;
}
