"use client";

import Link from "next/link";
import { Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { CellNoteTarget } from "@/components/cell-note-editor";
import { InstrumentCard } from "@/components/instrument-card";
import { formatDate } from "@/lib/format-date";
import type { CellNote, Instrument, IssueTag, Jurisdiction } from "@/types";

interface MatrixCellProps {
  jurisdiction: Jurisdiction;
  issueTag: IssueTag;
  note: CellNote | undefined;
  instruments: Instrument[];
  canEdit: boolean;
  onEdit: (target: CellNoteTarget) => void;
  jurisdictionHasRelevantInstruments: boolean;
  jurisdictionHasUntaggedRelevant: boolean;
  /**
   * Jurisdiction-level `{ total, shown }` under the active filters. Absent
   * when no filter is active (original behaviour).
   */
  filterCounts?: { total: number; shown: number };
  /** Link that clears filters but keeps the selected jurisdictions. */
  resetHref?: string;
}

export function MatrixCell({
  jurisdiction,
  issueTag,
  note,
  instruments,
  canEdit,
  onEdit,
  jurisdictionHasRelevantInstruments,
  jurisdictionHasUntaggedRelevant,
  filterCounts,
  resetHref = "/",
}: MatrixCellProps) {
  // Never claim "no relevant instruments" when filters are what hid them.
  const hiddenByFilters =
    filterCounts && filterCounts.shown === 0 && filterCounts.total > 0
      ? filterCounts.total
      : 0;

  const emptyLabel = (() => {
    if (filterCounts && filterCounts.total === 0) {
      return "No relevant instruments in this jurisdiction yet";
    }
    if (!jurisdictionHasRelevantInstruments) {
      return "No relevant instruments in this jurisdiction yet";
    }
    if (jurisdictionHasUntaggedRelevant) {
      return "Relevant bills are untagged for this issue (see Untagged row)";
    }
    if (instruments.length > 0) {
      return "No editor comparison note yet";
    }
    return "Nothing relevant tagged for this issue";
  })();

  return (
    <div className="flex items-start gap-2">
      <div className="min-w-0 flex-1 space-y-2">
        {note && (
          <div>
            <div className="paragraph-text text-sm whitespace-pre-wrap">{note.body}</div>
            <div className="text-xs text-muted-foreground mt-1">
              {note.author?.name ?? "An editor"}
              {note.updatedAt
                ? ` - last edited ${formatDate(note.updatedAt)}`
                : ""}
            </div>
          </div>
        )}

        {instruments.length > 0 && (
          <div className="space-y-1">
            {instruments.map((inst) => (
              <InstrumentCard key={inst.id} instrument={inst} />
            ))}
          </div>
        )}

        {!note && instruments.length === 0 && hiddenByFilters > 0 && (
          <span className="text-xs text-muted-foreground italic">
            {hiddenByFilters} instrument{hiddenByFilters === 1 ? "" : "s"} hidden
            by current filters ·{" "}
            <Link
              href={resetHref}
              className="not-italic font-medium underline underline-offset-2 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded"
            >
              Reset filters
            </Link>
          </span>
        )}

        {!note && instruments.length === 0 && hiddenByFilters === 0 && (
          <span className="text-xs text-muted-foreground italic">
            {emptyLabel}
          </span>
        )}

        {!note && instruments.length > 0 && (
          <span className="text-xs text-muted-foreground italic block mt-1">
            No editor comparison note yet
          </span>
        )}
      </div>

      {canEdit && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0 text-muted-foreground"
          aria-label={
            note
              ? `Edit note for ${issueTag.label} in ${jurisdiction.name}`
              : `Add note for ${issueTag.label} in ${jurisdiction.name}`
          }
          onClick={() =>
            onEdit({
              jurisdictionId: jurisdiction.id,
              issueTagId: issueTag.id,
              jurisdictionLabel: jurisdiction.name,
              issueLabel: issueTag.label,
              note: note ?? null,
            })
          }
        >
          <Pencil className="h-3 w-3" aria-hidden="true" />
        </Button>
      )}
    </div>
  );
}
