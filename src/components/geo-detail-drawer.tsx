"use client";

import Link from "next/link";
import { useEffect, useId, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { formatDate } from "@/lib/format-date";
import {
  SUPPRESSION_DESCRIPTIONS,
  formatCi,
  formatGeoValue,
  type GeoStateRow,
  type GeoStateSummary,
} from "@/lib/geo/format";
import type { CustomOverlay, CustomOverlayRow } from "@/lib/geo/custom-overlay";
import { LongitudinalTrendToggle } from "@/components/longitudinal-series";
import type { GeoShape } from "@/lib/geo/us-states-svg";
import type { HeatmapSummary } from "@/types";

export interface GeoDetailDrawerProps {
  shape: GeoShape;
  /** Legislative summary for this jurisdiction, when it is a tracked jurisdiction. */
  policy?: HeatmapSummary;
  /** Spatial overlay row and its dataset metadata, in overlay mode. */
  geoRow?: GeoStateRow;
  geoSummary?: GeoStateSummary | null;
  /** Custom-dataset overlay row and its dataset metadata (`?l=user:<id>`). */
  customRow?: CustomOverlayRow;
  customOverlay?: CustomOverlay | null;
  /** `/?j=US,XX` with every active filter preserved (via `serializeView`). */
  compareHref?: string;
  onClose: () => void;
}

const DESKTOP_QUERY = "(min-width: 1024px)";

/** True on wide viewports. SSR assumes desktop so the inline panel paints first. */
function useIsDesktop(): boolean {
  const [desktop, setDesktop] = useState(true);
  useEffect(() => {
    const mq = window.matchMedia(DESKTOP_QUERY);
    const update = () => setDesktop(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  return desktop;
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="font-medium">{children}</dd>
    </>
  );
}

export function GeoDetailBody({
  shape,
  policy,
  geoRow,
  geoSummary,
  customRow,
  customOverlay,
  compareHref,
}: Omit<GeoDetailDrawerProps, "onClose">) {
  const hidden =
    policy && policy.unfilteredCount !== undefined && policy.relevantCount === 0 && policy.unfilteredCount > 0
      ? policy.unfilteredCount
      : 0;
  const unit = geoSummary?.metric.unit ?? null;
  const exposeNumeric = geoRow?.bin.kind === "CLASS" || geoRow?.bin.kind === "ZERO";
  const ci = geoRow && exposeNumeric ? formatCi(geoRow.ciLow, geoRow.ciHigh, unit) : null;

  return (
    <div className="space-y-4 text-sm">
      <p className="text-muted-foreground">
        {shape.kind === "federal" ? "Federal" : shape.kind === "territory" ? "U.S. territory" : shape.kind === "district" ? "Federal district" : "State"}
        {shape.fips ? ` · FIPS ${shape.fips}` : ""}
      </p>

      <section aria-labelledby={`${shape.code}-policy`}>
        <h3 id={`${shape.code}-policy`} className="mb-1 font-semibold">
          Statutes &amp; bills
        </h3>
        {policy ? (
          <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-0.5">
            <Row label="Relevant instruments">{policy.relevantCount}</Row>
            <Row label="Pending (proposed)">{policy.pendingCount}</Row>
            <Row label="Enacted or other status">{Math.max(policy.relevantCount - policy.pendingCount, 0)}</Row>
            {policy.unfilteredCount !== undefined && <Row label="Before filters">{policy.unfilteredCount}</Row>}
            <Row label="Issue areas covered">
              {policy.issueTagCount} of {policy.totalIssueTags}
            </Row>
            <Row label="Editor notes">{policy.cellNoteCount}</Row>
          </dl>
        ) : (
          <p className="text-muted-foreground">This jurisdiction is not tracked in the policy matrix.</p>
        )}
        {hidden > 0 && (
          <p className="mt-1 text-muted-foreground">
            {hidden} instrument{hidden === 1 ? "" : "s"} hidden by the current filters.
          </p>
        )}
      </section>

      {geoSummary && geoRow && (
        <section aria-labelledby={`${shape.code}-metric`}>
          <h3 id={`${shape.code}-metric`} className="mb-1 font-semibold">
            {geoSummary.metric.label}
          </h3>
          <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-0.5">
            <Row label="Value">
              {geoRow.bin.kind === "CLASS" && geoRow.value !== null
                ? formatGeoValue(geoRow.value, unit)
                : geoRow.bin.kind === "ZERO"
                  ? "0"
                  : geoRow.bin.label}
            </Row>
            {ci && <Row label="Uncertainty">{ci}</Row>}
            {geoRow.coverage !== null && (
              <Row label="Coverage">{formatGeoValue(geoRow.coverage * 100, "%")}</Row>
            )}
          </dl>
          {geoRow.bin.suppression && (
            <p className="mt-1 text-muted-foreground">{SUPPRESSION_DESCRIPTIONS[geoRow.bin.suppression]}</p>
          )}
          {geoRow.footnote && <p className="mt-1 text-muted-foreground">Note: {geoRow.footnote}</p>}
          <p className="mt-2 text-xs text-muted-foreground">
            Source: {geoSummary.dataset.sourceAgency} — {geoSummary.dataset.name}, release{" "}
            {geoSummary.release.releaseLabel}
            {geoSummary.release.releasedAt ? ` (${formatDate(geoSummary.release.releasedAt)})` : ""}.
            {geoSummary.frozenBadge ? ` ${geoSummary.frozenBadge}.` : ""}
            {geoSummary.dataset.isCommunityMirror ? " Community mirror of the original source." : ""}
          </p>
          <LongitudinalTrendToggle
            key={`${geoSummary.dataset.id}|${geoSummary.metric.code}|${shape.geoId}`}
            datasetKey={geoSummary.dataset.id}
            metricCode={geoSummary.metric.code}
            geoid={shape.geoId}
          />
        </section>
      )}

      {customOverlay && customRow && (
        <section aria-labelledby={`${shape.code}-custom`} data-testid="custom-overlay-detail">
          <h3 id={`${shape.code}-custom`} className="mb-1 font-semibold">
            {customOverlay.field.label}
          </h3>
          <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-0.5">
            <Row label={customOverlay.valueKind === "categorical" ? "Category" : "Value"}>
              {customRow.valueText}
            </Row>
          </dl>
          {customRow.bin.suppression && (
            <p className="mt-1 text-muted-foreground">{SUPPRESSION_DESCRIPTIONS[customRow.bin.suppression]}</p>
          )}
          <p className="mt-2 text-xs text-muted-foreground">
            Source: custom dataset “{customOverlay.dataset.name}” ({customOverlay.dataset.visibility.toLowerCase()})
            {customOverlay.dataset.committedAt
              ? `, imported ${formatDate(customOverlay.dataset.committedAt)}`
              : ""}
            . Not reviewed by the tracker.
          </p>
        </section>
      )}

      {compareHref && (
        <Link
          href={compareHref}
          className="inline-flex items-center rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
        >
          Compare in Matrix
        </Link>
      )}
    </div>
  );
}

/**
 * Non-modal detail panel for `?sel=`. On wide screens it is an inline,
 * sticky `<aside>` in the page flow, so it never covers the focused map shape
 * or table row (WCAG 2.4.11). On narrow screens it becomes a Radix dialog
 * sheet, which keeps focus inside itself while open.
 */
export function GeoDetailDrawer(props: GeoDetailDrawerProps) {
  const { shape, onClose } = props;
  const isDesktop = useIsDesktop();
  const headingId = useId();

  if (!isDesktop) {
    return (
      <Dialog open onOpenChange={(open) => !open && onClose()}>
        <DialogContent className="top-auto bottom-0 max-h-[85vh] translate-y-0 overflow-y-auto rounded-t-lg data-[state=open]:slide-in-from-bottom-1/2 sm:rounded-lg">
          <DialogTitle>{shape.name}</DialogTitle>
          <DialogDescription className="sr-only">Details for {shape.name}</DialogDescription>
          <GeoDetailBody {...props} />
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <aside
      aria-labelledby={headingId}
      className="rounded-lg border bg-card p-4 text-card-foreground shadow-sm"
    >
      <div className="mb-2 flex items-start justify-between gap-2">
        <h2 id={headingId} className="text-base font-semibold">
          {shape.name}
        </h2>
        <button
          type="button"
          onClick={onClose}
          className="flex h-7 w-7 items-center justify-center rounded-sm opacity-80 hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="h-4 w-4" aria-hidden="true" />
          <span className="sr-only">Close details for {shape.name}</span>
        </button>
      </div>
      <GeoDetailBody {...props} />
    </aside>
  );
}
