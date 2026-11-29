"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle, ExternalLink, FileText, Filter, HelpCircle, Pencil, XCircle } from "lucide-react";
import { Heading } from "@astryxdesign/core/Heading";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { InstrumentTriageEditor } from "@/components/instrument-triage-editor";
import { formatDate } from "@/lib/format-date";
import type { TriageQuery } from "@/lib/search-params";
import type { TriageQueueCounts } from "@/lib/queries";
import { triageStatus } from "@/lib/triage";
import { STATUS_COLORS } from "@/lib/status-colors";
import type { Instrument, IssueTag, Jurisdiction } from "@/types";

interface TriageDashboardProps {
  jurisdictions: Jurisdiction[];
  issueTags: IssueTag[];
  initialInstruments: Instrument[];
  filters: TriageQuery;
  queueCounts: TriageQueueCounts;
}

export function TriageDashboard({
  jurisdictions,
  issueTags,
  initialInstruments,
  filters,
  queueCounts,
}: TriageDashboardProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [instruments, setInstruments] = useState(initialInstruments);
  const [editingInstrument, setEditingInstrument] = useState<Instrument | null>(null);

  useEffect(() => {
    setInstruments(initialInstruments);
  }, [initialInstruments]);

  function updateFilter(updates: Partial<TriageQuery>) {
    const next: TriageQuery = { ...filters, ...updates };
    const params = new URLSearchParams();

    if (next.jurisdictionCode) params.set("jurisdiction", next.jurisdictionCode);
    if (next.status) params.set("status", next.status);
    if (next.relevance && next.relevance !== "unreviewed") {
      params.set("relevance", next.relevance);
    }
    if (next.limit && next.limit !== 50) params.set("limit", String(next.limit));

    const qs = params.toString();
    startTransition(() => {
      router.replace(qs ? `/triage?${qs}` : "/triage");
    });
  }

  function handleInstrumentSaved(updated: Instrument) {
    const index = instruments.findIndex((inst) => inst.id === updated.id);
    const next = index >= 0 ? instruments[index + 1] ?? null : null;
    setInstruments((prev) => prev.filter((inst) => inst.id !== updated.id));
    setEditingInstrument(next);
    router.refresh();
  }

  function handleInstrumentUpdated(updated: Instrument) {
    setInstruments((prev) =>
      prev.map((inst) => (inst.id === updated.id ? updated : inst))
    );
    setEditingInstrument(updated);
  }

  const editingIndex = editingInstrument
    ? instruments.findIndex((i) => i.id === editingInstrument.id)
    : -1;

  return (
    <main id="main-content" tabIndex={-1} className="mx-auto max-w-[1440px] py-6 px-4 pb-16 sm:px-6 space-y-6">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-end gap-4">
        <div className="space-y-1">
          <Heading level={1}>Editor Triage</Heading>
          <p className="paragraph-text text-sm text-muted-foreground">
            Review ingested legislation and regulations, tag Title IX relevance, and assign matrix issue tags.
          </p>
        </div>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Quick triage queue filters">
          <Button
            type="button"
            size="sm"
            aria-pressed={filters.relevance === "unreviewed"}
            variant={filters.relevance === "unreviewed" ? "default" : "outline"}
            onClick={() => updateFilter({ relevance: "unreviewed" })}
          >
            Unreviewed ({queueCounts.unreviewed})
          </Button>
          <Button
            type="button"
            size="sm"
            aria-pressed={filters.relevance === "relevant_untagged"}
            variant={
              filters.relevance === "relevant_untagged" ? "default" : "outline"
            }
            onClick={() => updateFilter({ relevance: "relevant_untagged" })}
          >
            Relevant, untagged ({queueCounts.relevantUntagged})
          </Button>
        </div>
      </div>

      {/* Filter Toolbar */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base font-semibold flex items-center gap-2">
            <Filter className="h-4 w-4" aria-hidden="true" />
            <h2>Filter Instruments</h2>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            {/* Relevance Filter */}
            <div className="space-y-1.5">
              <label htmlFor="triage-filter-relevance" className="text-xs font-medium text-muted-foreground">
                Relevance Status
              </label>
              <Select
                value={filters.relevance}
                onValueChange={(val) =>
                  updateFilter({ relevance: val as TriageQuery["relevance"] })
                }
              >
                <SelectTrigger id="triage-filter-relevance">
                  <SelectValue placeholder="Select relevance" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="unreviewed">Unreviewed (Needs Triage)</SelectItem>
                  <SelectItem value="relevant_untagged">Relevant, untagged</SelectItem>
                  <SelectItem value="relevant">Title IX Relevant</SelectItem>
                  <SelectItem value="not_relevant">Not Relevant</SelectItem>
                  <SelectItem value="all">All Instruments</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {/* Jurisdiction Filter */}
            <div className="space-y-1.5">
              <label htmlFor="triage-filter-jurisdiction" className="text-xs font-medium text-muted-foreground">
                Jurisdiction
              </label>
              <Select
                value={filters.jurisdictionCode ?? "ALL"}
                onValueChange={(val) =>
                  updateFilter({
                    jurisdictionCode: val === "ALL" ? undefined : val,
                  })
                }
              >
                <SelectTrigger id="triage-filter-jurisdiction">
                  <SelectValue placeholder="All Jurisdictions" />
                </SelectTrigger>
                <SelectContent className="max-h-60">
                  <SelectItem value="ALL">All Jurisdictions</SelectItem>
                  {jurisdictions.map((j) => (
                    <SelectItem key={j.id} value={j.code}>
                      {j.code} — {j.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Status Filter */}
            <div className="space-y-1.5">
              <label htmlFor="triage-filter-status" className="text-xs font-medium text-muted-foreground">
                Legislative Status
              </label>
              <Select
                value={filters.status ?? "ALL"}
                onValueChange={(val) =>
                  updateFilter({
                    status:
                      val === "ALL"
                        ? undefined
                        : (val as TriageQuery["status"]),
                  })
                }
              >
                <SelectTrigger id="triage-filter-status">
                  <SelectValue placeholder="All Statuses" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="ALL">All Statuses</SelectItem>
                  <SelectItem value="PROPOSED">PROPOSED</SelectItem>
                  <SelectItem value="PASSED">PASSED</SelectItem>
                  <SelectItem value="EFFECTIVE">EFFECTIVE</SelectItem>
                  <SelectItem value="ENJOINED">ENJOINED</SelectItem>
                  <SelectItem value="FAILED">FAILED</SelectItem>
                  <SelectItem value="VETOED">VETOED</SelectItem>
                  <SelectItem value="REPEALED">REPEALED</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Instruments List */}
      <div className="space-y-4">
        <div className="flex items-center justify-between text-sm text-muted-foreground">
          <span aria-live="polite" aria-atomic="true">
            Showing <strong className="text-foreground">{instruments.length}</strong> instruments
            {isPending && <span className="ml-2 italic">(Updating...)</span>}
          </span>
        </div>

        {instruments.length === 0 ? (
          <Card className="p-8">
            <EmptyState
              title="No instruments match the selected filters"
              description="Try switching the relevance filter or jurisdiction to view other items."
            />
          </Card>
        ) : (
          <div className="grid grid-cols-1 gap-4">
            {instruments.map((inst) => {
              const hasNotes = (inst.notes?.length ?? 0) > 0;
              const status = triageStatus(inst.triageStatus);

              return (
                <Card
                  key={inst.id}
                  className="transition-colors hover:border-foreground/30"
                >
                  <CardContent className="p-5 flex flex-col sm:flex-row justify-between items-start gap-4">
                    <div className="min-w-0 flex-1 space-y-2">
                      {/* Badges line */}
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="outline" className="font-semibold">
                          {inst.jurisdiction.code}
                        </Badge>
                        <Badge
                          variant="secondary"
                          className={STATUS_COLORS[inst.status]}
                        >
                          {inst.status}
                        </Badge>
                        <Badge variant="secondary">{inst.type}</Badge>
                        <span className="font-mono text-xs text-muted-foreground">
                          {inst.identifier}
                        </span>

                        {/* Relevance badge */}
                        {status === "UNREVIEWED" ? (
                          <Badge
                            variant="outline"
                            className="border-amber-500/50 text-amber-700 dark:text-amber-300 gap-1"
                          >
                            <HelpCircle className="h-3 w-3" aria-hidden="true" /> Unreviewed
                          </Badge>
                        ) : status === "RELEVANT" ? (
                          <Badge
                            variant="secondary"
                            className="bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300 gap-1"
                          >
                            <CheckCircle className="h-3 w-3" aria-hidden="true" /> Title IX Relevant
                            {inst.relevanceConfidence !== null &&
                              ` (${inst.relevanceConfidence}%)`}
                          </Badge>
                        ) : (
                          <Badge
                            variant="secondary"
                            className="bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300 gap-1"
                          >
                            <XCircle className="h-3 w-3" aria-hidden="true" /> Not Relevant
                            {inst.relevanceConfidence !== null &&
                              ` (${inst.relevanceConfidence}%)`}
                          </Badge>
                        )}

                        {hasNotes && (
                          <span className="inline-flex items-center gap-1 text-xs text-muted-foreground ml-auto sm:ml-0">
                            <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                            {inst.notes?.length} note{inst.notes?.length === 1 ? "" : "s"}
                          </span>
                        )}
                      </div>

                      {/* Title */}
                      <h3 className="font-semibold text-base leading-snug">
                        {inst.title}
                      </h3>

                      {/* Raw Summary if available */}
                      {inst.rawSummary && (
                        <p className="paragraph-text text-xs text-muted-foreground line-clamp-2">
                          {inst.rawSummary}
                        </p>
                      )}

                      {/* Issue Tags & Meta */}
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        {inst.issueTags.length > 0 ? (
                          inst.issueTags.map(({ issueTag }) => (
                            <Badge
                              key={issueTag.id}
                              variant="outline"
                              className="text-xs bg-muted/50"
                            >
                              {issueTag.label}
                            </Badge>
                          ))
                        ) : (
                          <span className="text-xs text-muted-foreground italic">
                            No issue tags assigned
                          </span>
                        )}

                        {inst.introducedAt && (
                          <span className="text-xs text-muted-foreground ml-auto">
                            Introduced {formatDate(inst.introducedAt)}
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Actions */}
                    <div className="flex sm:flex-col items-center sm:items-end gap-2 shrink-0 self-end sm:self-start">
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => setEditingInstrument(inst)}
                        className="gap-1.5"
                      >
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" /> Triage
                      </Button>
                      {inst.sourceUrl && (
                        <a
                          href={inst.sourceUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={`Official source for ${inst.identifier} (opens in new tab)`}
                          className="text-xs text-primary hover:underline inline-flex items-center gap-1 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          Source <ExternalLink className="h-3 w-3" aria-hidden="true" />
                        </a>
                      )}
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}
      </div>

      {editingInstrument && (
        <InstrumentTriageEditor
          key={editingInstrument.id}
          instrument={editingInstrument}
          issueTags={issueTags}
          isOpen={true}
          onClose={() => setEditingInstrument(null)}
          hasNext={editingIndex >= 0 && editingIndex < instruments.length - 1}
          onSaved={handleInstrumentSaved}
          onUpdated={handleInstrumentUpdated}
        />
      )}
    </main>
  );
}
