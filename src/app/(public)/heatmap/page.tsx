import type { Metadata } from "next";
import { auth } from "@/lib/auth";

export const metadata: Metadata = {
  title: "National Heatmap",
};
import { PublicReadOnlyNote } from "@/components/public-readonly-note";
import {
  getHeatmapSummaries,
  getIssueTags,
  getPublicFreshness,
} from "@/lib/queries";
import { StateHeatmap } from "@/components/state-heatmap";
import { isUserRole } from "@/lib/roles";
import {
  DEFAULT_ENABLED_PILLARS,
  isDefaultFilters,
  parseView,
  viewStateToFilter,
} from "@/lib/view-state";

export const dynamic = "force-dynamic";

export default async function HeatmapPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
} = {}) {
  // The heatmap is read-only for everyone: the session decides whether to
  // explain that to a signed-out visitor and clamps `rv`. No editor controls.
  const session = await auth();
  const role = isUserRole(session?.user?.role) ? session.user.role : null;
  const params = (await searchParams) ?? {};

  // The tag catalog only matters when the link filters by issue (`t`).
  const issueTags = params.t !== undefined ? await getIssueTags() : [];
  const { state: viewState, dropped } = parseView(params, {
    role,
    tagCatalog: issueTags.map((t) => t.slug),
    enabledPillars: DEFAULT_ENABLED_PILLARS,
  });
  const filter = isDefaultFilters(viewState)
    ? undefined
    : viewStateToFilter(viewState, issueTags);

  const [summaries, freshness] = await Promise.all([
    filter ? getHeatmapSummaries(filter) : getHeatmapSummaries(),
    getPublicFreshness(),
  ]);

  return (
    <>
      {!session?.user && <PublicReadOnlyNote />}
      <StateHeatmap
        summaries={summaries}
        freshness={freshness}
        viewState={viewState}
        dropped={dropped}
        issueTags={issueTags}
      />
    </>
  );
}
