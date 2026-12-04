import { prisma } from "@/lib/db";
import { hasRole, type UserRole } from "@/lib/roles";
import {
  availablePresets,
  findBuiltinPreset,
  presetSummary,
  type SavedViewSummary,
} from "@/lib/saved-views";
import type { Pillar } from "@/lib/view-state";

/**
 * DB side of saved views (server only: imports Prisma). Authorization of
 * writes stays in the routes.
 */

export interface ViewerIdentity {
  id: string;
  role: UserRole;
}

const savedViewSelect = {
  id: true,
  name: true,
  description: true,
  query: true,
  isPreset: true,
  isPublic: true,
  ownerId: true,
} as const;

export interface SavedViewRow {
  id: string;
  name: string;
  description: string | null;
  query: string;
  isPreset: boolean;
  isPublic: boolean;
  ownerId: string | null;
}

/** Whether `viewer` may read `row` (presets and public views are open to all). */
export function canReadSavedView(row: SavedViewRow, viewer: ViewerIdentity | null): boolean {
  if (row.isPreset || row.isPublic) return true;
  if (!viewer) return false;
  return row.ownerId === viewer.id || hasRole(viewer.role, "ADMIN");
}

/** Whether `viewer` may delete `row`: its owner or an ADMIN. */
export function canDeleteSavedView(row: SavedViewRow, viewer: ViewerIdentity | null): boolean {
  if (!viewer) return false;
  return row.ownerId === viewer.id || hasRole(viewer.role, "ADMIN");
}

export function toSavedViewSummary(
  row: SavedViewRow,
  viewer: ViewerIdentity | null
): SavedViewSummary {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    query: row.query,
    kind: row.isPreset
      ? "preset"
      : viewer && row.ownerId === viewer.id
        ? "mine"
        : "shared",
    canDelete: canDeleteSavedView(row, viewer),
  };
}

/** Built-in presets, then DB presets / public views / the viewer's own views. */
export async function listSavedViews(
  viewer: ViewerIdentity | null,
  enabledPillars: readonly Pillar[]
): Promise<SavedViewSummary[]> {
  const rows: SavedViewRow[] = await prisma.savedView.findMany({
    where: {
      OR: [
        { isPreset: true },
        { isPublic: true },
        ...(viewer ? [{ ownerId: viewer.id }] : []),
      ],
    },
    orderBy: [{ isPreset: "desc" }, { name: "asc" }],
    take: 200,
    select: savedViewSelect,
  });
  return [
    ...availablePresets(enabledPillars).map(presetSummary),
    ...rows.map((row) => toSavedViewSummary(row, viewer)),
  ];
}

/**
 * Resolve a `?v=<id>` to its query, or `null` when it does not exist or the
 * viewer may not read it (private views are not leaked to other users).
 */
export async function resolveSavedViewQuery(
  id: string,
  viewer: ViewerIdentity | null
): Promise<string | null> {
  const builtin = findBuiltinPreset(id);
  if (builtin) return builtin.query;
  const row = await prisma.savedView.findUnique({ where: { id }, select: savedViewSelect });
  if (!row || !canReadSavedView(row, viewer)) return null;
  return row.query;
}

export async function findSavedView(id: string): Promise<SavedViewRow | null> {
  return prisma.savedView.findUnique({ where: { id }, select: savedViewSelect });
}

export { savedViewSelect };
