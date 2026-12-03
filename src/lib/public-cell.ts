import { buildViewHref, type ViewState } from "@/lib/view-state";

/** Two-column comparison codes for a jurisdiction: always paired with federal. */
export function compareCodesFor(jurisdictionCode: string): string[] {
  return jurisdictionCode === "US" ? ["US", "CA"] : ["US", jurisdictionCode];
}

/**
 * Public comparison URL for an editor who just tagged an instrument, or for a
 * heatmap tile. The matrix needs two columns, so a state is always paired with
 * federal. When `viewState` is given, every active non-`j` filter is kept.
 */
export function publicCellHref(
  jurisdictionCode: string,
  issueSlug?: string | null,
  viewState?: ViewState
): string {
  const codes = compareCodesFor(jurisdictionCode);
  const hash = issueSlug ? `#issue-${issueSlug}` : "";
  const path = viewState
    ? buildViewHref("/", viewState, { j: codes })
    : `/?j=${codes.join(",")}`;
  return `${path}${hash}`;
}
