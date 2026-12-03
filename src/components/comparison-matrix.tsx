"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  CellNoteEditor,
  type CellNoteTarget,
} from "@/components/cell-note-editor";
import { MatrixCell } from "@/components/matrix-cell";
import { InstrumentCard } from "@/components/instrument-card";
import type { ComparisonFilterSummary } from "@/lib/queries";
import type { CellNote, Instrument, IssueTag, Jurisdiction } from "@/types";

interface ComparisonMatrixProps {
  jurisdictions: Jurisdiction[];
  issueTags: IssueTag[];
  instruments: Instrument[];
  cellNotes: CellNote[];
  /** Resolved on the server from the session. Purely a display concern. */
  canEdit?: boolean;
  /**
   * Per-jurisdiction `{ total, shown }` counts. Present only when non-default
   * filters are active; absent keeps the original empty-state behaviour.
   */
  filterSummary?: ComparisonFilterSummary[];
  /** Same view with filters reset (keeps `j`). */
  resetHref?: string;
}

function cellKey(jurisdictionId: string, issueTagId: string) {
  return `${jurisdictionId}:${issueTagId}`;
}

export function ComparisonMatrix({
  jurisdictions,
  issueTags,
  instruments,
  cellNotes,
  canEdit = false,
  filterSummary,
  resetHref = "/",
}: ComparisonMatrixProps) {
  const router = useRouter();
  const [notes, setNotes] = useState(cellNotes);
  const [editing, setEditing] = useState<CellNoteTarget | null>(null);

  useEffect(() => {
    setNotes(cellNotes);
  }, [cellNotes]);

  useEffect(() => {
    const hash = window.location.hash.replace(/^#/, "");
    if (!hash) return;
    const node = document.getElementById(hash);
    const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    node?.scrollIntoView({ behavior: prefersReducedMotion ? "auto" : "smooth", block: "center" });
  }, [issueTags, jurisdictions]);

  const notesByCell = useMemo(() => {
    const map = new Map<string, CellNote>();
    for (const note of notes) {
      map.set(cellKey(note.jurisdictionId, note.issueTagId), note);
    }
    return map;
  }, [notes]);

  const { instrumentsByCell, untaggedInstrumentsByJurisdiction, hasUntagged, jurisdictionHasRelevantInstrument } = useMemo(
    () => {
      const instrumentsByCell = new Map<string, Instrument[]>();
      const untaggedInstrumentsByJurisdiction = new Map<string, Instrument[]>();
      const jurisdictionHasRelevantInstrument = new Set<string>();
      let hasUntagged = false;

      for (const inst of instruments) {
        jurisdictionHasRelevantInstrument.add(inst.jurisdictionId);
        if (!inst.issueTags || inst.issueTags.length === 0) {
          hasUntagged = true;
          const list = untaggedInstrumentsByJurisdiction.get(inst.jurisdictionId);
          if (list) list.push(inst);
          else untaggedInstrumentsByJurisdiction.set(inst.jurisdictionId, [inst]);
        } else {
          for (const link of inst.issueTags) {
            const key = cellKey(inst.jurisdictionId, link.issueTag.id);
            const list = instrumentsByCell.get(key);
            if (list) list.push(inst);
            else instrumentsByCell.set(key, [inst]);
          }
        }
      }

      return {
        instrumentsByCell,
        untaggedInstrumentsByJurisdiction,
        hasUntagged,
        jurisdictionHasRelevantInstrument,
      };
    },
    [instruments]
  );

  const summaryByJurisdiction = useMemo(
    () => new Map((filterSummary ?? []).map((row) => [row.jurisdictionId, row])),
    [filterSummary]
  );
  const untaggedHiddenTotal = (filterSummary ?? []).reduce(
    (sum, row) => sum + row.untaggedHidden,
    0
  );

  function handleSaved(note: CellNote) {
    setNotes((prev) => [
      ...prev.filter(
        (n) =>
          n.id !== note.id &&
          !(
            n.jurisdictionId === note.jurisdictionId &&
            n.issueTagId === note.issueTagId
          )
      ),
      note,
    ]);
    router.refresh();
  }

  function handleDeleted(id: string) {
    setNotes((prev) => prev.filter((n) => n.id !== id));
    router.refresh();
  }

  if (jurisdictions.length < 2) {
    return (
      <div className="text-center py-12 text-muted-foreground">
        Select at least 2 jurisdictions to compare.
      </div>
    );
  }

  return (
    <>
      <div
        role="region"
        aria-label="Title IX jurisdiction comparison matrix"
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Scrollable table region must be keyboard-focusable (WCAG 2.1.1)
        tabIndex={0}
        className="overflow-x-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-md"
      >
        <Table>
          <TableCaption className="sr-only">
            Comparison of Title IX policies and editor notes across selected jurisdictions by issue category.
          </TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col" className="w-[200px] sticky left-0 bg-background">
                Issue
              </TableHead>
              {jurisdictions.map((jurisdiction) => (
                <TableHead
                  key={jurisdiction.id}
                  scope="col"
                  className="min-w-[200px] text-center"
                >
                  <div className="font-medium leading-tight">{jurisdiction.name}</div>
                  <div className="text-xs font-normal text-muted-foreground mt-0.5">
                    {jurisdiction.code}
                  </div>
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {issueTags.map((tag) => (
              <TableRow key={tag.id} id={`issue-${tag.slug}`}>
                <th
                  scope="row"
                  className="p-2 text-left align-top font-medium sticky left-0 bg-background"
                >
                  <div>{tag.label}</div>
                  {tag.description && (
                    <div className="text-xs font-normal text-muted-foreground mt-1">
                      {tag.description}
                    </div>
                  )}
                </th>
                {jurisdictions.map((jurisdiction) => {
                  const key = cellKey(jurisdiction.id, tag.id);
                  const hasRelevantInJurisdiction =
                    jurisdictionHasRelevantInstrument.has(jurisdiction.id);
                  const hasUntaggedInJurisdiction =
                    (untaggedInstrumentsByJurisdiction.get(jurisdiction.id) ?? [])
                      .length > 0;
                  return (
                    <TableCell
                      key={`${jurisdiction.id}-${tag.id}`}
                      className="align-top"
                    >
                      <MatrixCell
                        jurisdiction={jurisdiction}
                        issueTag={tag}
                        note={notesByCell.get(key)}
                        instruments={instrumentsByCell.get(key) ?? []}
                        canEdit={canEdit}
                        onEdit={setEditing}
                        jurisdictionHasRelevantInstruments={hasRelevantInJurisdiction}
                        jurisdictionHasUntaggedRelevant={hasUntaggedInJurisdiction}
                        filterCounts={summaryByJurisdiction.get(jurisdiction.id)}
                        resetHref={resetHref}
                      />
                    </TableCell>
                  );
                })}
              </TableRow>
            ))}
            {hasUntagged && (
              <TableRow id="issue-untagged" className="bg-muted/20">
                <th
                  scope="row"
                  className="p-2 text-left align-top font-medium sticky left-0 bg-background"
                >
                  <div className="font-semibold text-amber-700 dark:text-amber-300">
                    Untagged
                  </div>
                  <div className="text-xs font-normal text-muted-foreground mt-1">
                    Relevant instruments without an assigned issue tag
                  </div>
                </th>
                {jurisdictions.map((jurisdiction) => {
                  const untaggedList =
                    untaggedInstrumentsByJurisdiction.get(jurisdiction.id) ?? [];
                  return (
                    <TableCell
                      key={`${jurisdiction.id}-untagged`}
                      className="align-top"
                    >
                      {untaggedList.length > 0 ? (
                        <div className="space-y-1">
                          {untaggedList.map((inst) => (
                            <InstrumentCard
                              key={inst.id}
                              instrument={inst}
                              className="bg-background"
                            />
                          ))}
                        </div>
                      ) : (
                        <span className="text-xs text-muted-foreground italic">
                          No untagged relevant bills
                        </span>
                      )}
                    </TableCell>
                  );
                })}
              </TableRow>
            )}
            {!hasUntagged && untaggedHiddenTotal > 0 && (
              <TableRow id="issue-untagged" className="bg-muted/20">
                <th
                  scope="row"
                  className="p-2 text-left align-top font-medium sticky left-0 bg-background"
                >
                  <div className="font-semibold text-amber-700 dark:text-amber-300">
                    Untagged
                  </div>
                  <div className="text-xs font-normal text-muted-foreground mt-1">
                    Untagged instruments are hidden while an issue filter is
                    active
                  </div>
                </th>
                {jurisdictions.map((jurisdiction) => {
                  const hidden =
                    summaryByJurisdiction.get(jurisdiction.id)?.untaggedHidden ?? 0;
                  return (
                    <TableCell
                      key={`${jurisdiction.id}-untagged-hidden`}
                      className="align-top"
                    >
                      <span className="text-xs text-muted-foreground italic">
                        {hidden > 0
                          ? `${hidden} untagged instrument${hidden === 1 ? "" : "s"} hidden by issue filter`
                          : "No untagged instruments hidden"}
                      </span>
                    </TableCell>
                  );
                })}
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>

      {editing && (
        <CellNoteEditor
          key={`${editing.jurisdictionId}-${editing.issueTagId}`}
          target={editing}
          onClose={() => setEditing(null)}
          onSaved={handleSaved}
          onDeleted={handleDeleted}
        />
      )}
    </>
  );
}
