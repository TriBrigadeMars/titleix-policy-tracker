"use client";

import { Pencil, Plus } from "lucide-react";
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
      return "No tracked policies yet";
    }
    if (jurisdictionHasUntaggedRelevant) {
      return "Untagged bills exist (see below)";
    }
    return "No tagged policies";
  })();

  const openEditor = () =>
    onEdit({
      jurisdictionId: jurisdiction.id,
      issueTagId: issueTag.id,
      jurisdictionLabel: jurisdiction.name,
      issueLabel: issueTag.label,
      note: note ?? null,
    });

  return (
    <div className="space-y-2.5">
      {instruments.length > 0 && (
        <div className="space-y-2">
          {instruments.map((inst) => (
            <InstrumentCard key={inst.id} instrument={inst} />
          ))}
        </div>
      )}

      {note ? (
        <div className="rounded-lg border-l-2 border-primary/70 bg-muted/40 px-3 py-2.5">
          <p className="paragraph-text text-xs leading-relaxed text-foreground whitespace-pre-wrap">
            {note.body}
          </p>
          <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span>
              {note.author?.name ?? "Editor"}
              {note.updatedAt ? ` · ${formatDate(note.updatedAt)}` : ""}
            </span>
            {canEdit && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                aria-label={`Edit note for ${issueTag.label} in ${jurisdiction.name}`}
                onClick={openEditor}
              >
                <Pencil className="h-3 w-3" aria-hidden="true" />
                Edit
              </Button>
            )}
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2">
          {instruments.length === 0 ? (
            <span className="text-xs text-muted-foreground/80">
              <span aria-hidden="true" className="mr-1.5 text-muted-foreground/50">
                —
              </span>
              {emptyLabel}
            </span>
          ) : (
            <span />
          )}
          {canEdit && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
              aria-label={`Add note for ${issueTag.label} in ${jurisdiction.name}`}
              onClick={openEditor}
            >
              <Plus className="h-3 w-3" aria-hidden="true" />
              Add note
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
