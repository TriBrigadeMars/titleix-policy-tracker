import { prisma } from "@/lib/db";

/**
 * Issue tags for the Tier 1 tag selector: every tag of the enabled pillars,
 * including SV/DV/SA sub-tags (`parentId`). Matrix rows still come from
 * `getIssueTags()` (top-level Title IX only).
 */
export interface FilterIssueTag {
  id: string;
  slug: string;
  label: string;
  pillarId: string;
  /** Parent tag slug for sub-tags, `null` for top-level rows. */
  parentSlug: string | null;
}

/**
 * Order: pillar order as given, then top-level `sortOrder`, each parent
 * immediately followed by its children (by their `sortOrder`). This order is
 * the `tagCatalog` passed to `parseView`.
 */
export function orderFilterTags<
  T extends { id: string; slug: string; sortOrder: number; pillarId: string; parentId: string | null },
>(rows: readonly T[], pillarOrder: readonly string[]): T[] {
  const rank = (pillarId: string) => {
    const i = pillarOrder.indexOf(pillarId);
    return i === -1 ? pillarOrder.length : i;
  };
  const ids = new Set(rows.map((r) => r.id));
  const byParent = new Map<string, T[]>();
  const roots: T[] = [];
  for (const row of rows) {
    if (row.parentId && ids.has(row.parentId)) {
      const list = byParent.get(row.parentId) ?? [];
      list.push(row);
      byParent.set(row.parentId, list);
    } else {
      roots.push(row);
    }
  }
  const bySort = (a: T, b: T) =>
    rank(a.pillarId) - rank(b.pillarId) || a.sortOrder - b.sortOrder || (a.slug < b.slug ? -1 : 1);
  roots.sort(bySort);
  return roots.flatMap((root) => [root, ...(byParent.get(root.id) ?? []).sort(bySort)]);
}

export async function getFilterIssueTags(
  enabledPillarIds: readonly string[]
): Promise<FilterIssueTag[]> {
  const rows = await prisma.issueTag.findMany({
    where: { pillarId: { in: [...enabledPillarIds] } },
    select: { id: true, slug: true, label: true, sortOrder: true, pillarId: true, parentId: true },
  });
  const slugById = new Map(rows.map((r) => [r.id, r.slug]));
  return orderFilterTags(rows, enabledPillarIds).map((r) => ({
    id: r.id,
    slug: r.slug,
    label: r.label,
    pillarId: r.pillarId,
    parentSlug: r.parentId ? (slugById.get(r.parentId) ?? null) : null,
  }));
}
