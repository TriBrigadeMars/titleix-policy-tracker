"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Card } from "@astryxdesign/core/Card";
import { Badge } from "@astryxdesign/core/Badge";
import { EmptyState } from "@astryxdesign/core/EmptyState";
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
import type { CellNote, Instrument, IssueTag, Jurisdiction } from "@/types";

interface ComparisonMatrixProps {
  jurisdictions: Jurisdiction[];
  issueTags: IssueTag[];
  instruments: Instrument[];
  cellNotes: CellNote[];
  /** Resolved on the server from the session. Purely a display concern. */
  canEdit?: boolean;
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

  const {
    instrumentsByCell,
    untaggedInstrumentsByJurisdiction,
    hasUntagged,
    jurisdictionHasRelevantInstrument,
    instrumentCountByJurisdiction,
  } = useMemo(() => {
    const instrumentsByCell = new Map<string, Instrument[]>();
    const untaggedInstrumentsByJurisdiction = new Map<string, Instrument[]>();
    const jurisdictionHasRelevantInstrument = new Set<string>();
    const instrumentCountByJurisdiction = new Map<string, number>();
    let hasUntagged = false;

    for (const inst of instruments) {
      jurisdictionHasRelevantInstrument.add(inst.jurisdictionId);
      instrumentCountByJurisdiction.set(
        inst.jurisdictionId,
        (instrumentCountByJurisdiction.get(inst.jurisdictionId) ?? 0) + 1
      );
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
      instrumentCountByJurisdiction,
    };
  }, [instruments]);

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
      <Card padding={6}>
        <EmptyState
          title="Select at least 2 jurisdictions"
          description="Pick two or more jurisdictions above to compare their Title IX laws, regulations, and editor notes side-by-side."
        />
      </Card>
    );
  }

  return (
    <>
      <Card padding={0} className="overflow-hidden">
        <div
          role="region"
          aria-label="Title IX jurisdiction comparison matrix"
          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Scrollable table region must be keyboard-focusable (WCAG 2.1.1)
          tabIndex={0}
          className="overflow-x-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Table>
            <TableCaption className="sr-only">
              Comparison of Title IX policies and editor notes across selected jurisdictions by issue category.
            </TableCaption>
            <TableHeader className="bg-muted/50">
              <TableRow className="hover:bg-transparent">
                <TableHead
                  scope="col"
                  className="w-[240px] min-w-[230px] max-w-[270px] sticky left-0 z-10 bg-card border-r px-4 py-3.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground"
                >
                  Policy Issue
                </TableHead>
                {jurisdictions.map((jurisdiction) => {
                  const count = instrumentCountByJurisdiction.get(jurisdiction.id) ?? 0;
                  return (
                    <TableHead
                      key={jurisdiction.id}
                      scope="col"
                      className="min-w-[260px] px-4 py-3.5 text-left align-top"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-sm text-foreground leading-tight">
                          {jurisdiction.name}
                        </span>
                        <Badge
                          variant={jurisdiction.level === "FEDERAL" ? "blue" : "neutral"}
                          label={jurisdiction.level === "FEDERAL" ? "Federal" : jurisdiction.code}
                        />
                      </div>
                      <div className="mt-1 text-xs font-normal text-muted-foreground">
                        {count === 0
                          ? "No tracked bills"
                          : `${count} tracked ${count === 1 ? "instrument" : "instruments"}`}
                      </div>
                    </TableHead>
                  );
                })}
              </TableRow>
            </TableHeader>
            <TableBody>
              {issueTags.map((tag) => (
                <TableRow
                  key={tag.id}
                  id={`issue-${tag.slug}`}
                  className="hover:bg-muted/20"
                >
                  <th
                    scope="row"
                    className="sticky left-0 z-10 border-r bg-card px-4 py-4 text-left align-top font-medium"
                  >
                    <div className="text-sm font-semibold text-foreground leading-snug">
                      {tag.label}
                    </div>
                    {tag.description && (
                      <p className="paragraph-text mt-1 text-xs font-normal leading-relaxed text-muted-foreground">
                        {tag.description}
                      </p>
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
                        className="px-4 py-4 align-top"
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
                        />
                      </TableCell>
                    );
                  })}
                </TableRow>
              ))}
              {hasUntagged && (
                <TableRow id="issue-untagged" className="bg-muted/20 hover:bg-muted/30">
                  <th
                    scope="row"
                    className="sticky left-0 z-10 border-r bg-card px-4 py-4 text-left align-top font-medium"
                  >
                    <div className="text-sm font-semibold text-amber-700 dark:text-amber-300">
                      Untagged
                    </div>
                    <p className="paragraph-text mt-1 text-xs font-normal leading-relaxed text-muted-foreground">
                      Relevant instruments without an assigned issue tag
                    </p>
                  </th>
                  {jurisdictions.map((jurisdiction) => {
                    const untaggedList =
                      untaggedInstrumentsByJurisdiction.get(jurisdiction.id) ?? [];
                    return (
                      <TableCell
                        key={`${jurisdiction.id}-untagged`}
                        className="px-4 py-4 align-top"
                      >
                        {untaggedList.length > 0 ? (
                          <div className="space-y-2">
                            {untaggedList.map((inst) => (
                              <InstrumentCard key={inst.id} instrument={inst} />
                            ))}
                          </div>
                        ) : (
                          <span className="text-xs text-muted-foreground/80">
                            <span aria-hidden="true" className="mr-1.5 text-muted-foreground/50">
                              —
                            </span>
                            No untagged bills
                          </span>
                        )}
                      </TableCell>
                    );
                  })}
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      </Card>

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
