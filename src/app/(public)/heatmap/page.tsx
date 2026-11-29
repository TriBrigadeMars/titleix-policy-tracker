import type { Metadata } from "next";
import { auth } from "@/lib/auth";

export const metadata: Metadata = {
  title: "National Heatmap",
};
import { PublicReadOnlyNote } from "@/components/public-readonly-note";
import { getHeatmapSummaries, getPublicFreshness } from "@/lib/queries";
import { StateHeatmap } from "@/components/state-heatmap";

export const dynamic = "force-dynamic";

export default async function HeatmapPage() {
  // The heatmap is read-only for everyone: the session only decides whether to
  // explain that to a signed-out visitor. No editor controls belong here.
  const session = await auth();
  const [summaries, freshness] = await Promise.all([
    getHeatmapSummaries(),
    getPublicFreshness(),
  ]);

  return (
    <>
      {!session?.user && <PublicReadOnlyNote />}
      <StateHeatmap summaries={summaries} freshness={freshness} />
    </>
  );
}
