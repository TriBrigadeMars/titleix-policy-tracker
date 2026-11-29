"use client";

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
}: MatrixCellProps) {
  const emptyLabel = (() => {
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

        {!note && instruments.length === 0 && (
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
