"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Card } from "@astryxdesign/core/Card";
import { Heading } from "@astryxdesign/core/Heading";
import { Badge } from "@astryxdesign/core/Badge";
import { JurisdictionSelector } from "@/components/jurisdiction-selector";
import { ComparisonMatrix } from "@/components/comparison-matrix";
import { PublicDataFreshness } from "@/components/public-data-freshness";
import type { PublicFreshness } from "@/lib/queries";
import type { CellNote, Instrument, IssueTag, Jurisdiction } from "@/types";

/**
 * Client half of the dashboard. Selection is mirrored into `?j=` so the server
 * page can load comparison data. `canEdit` only decides whether edit
 * affordances render; the API guard authorizes writes.
 */
export function Dashboard({
  canEdit,
  jurisdictions,
  selectedCodes,
  issueTags,
  instruments,
  cellNotes,
  freshness,
}: {
  canEdit: boolean;
  jurisdictions: Jurisdiction[];
  selectedCodes: string[];
  issueTags: IssueTag[];
  instruments: Instrument[];
  cellNotes: CellNote[];
  freshness: PublicFreshness;
}) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [selected, setSelected] = useState(selectedCodes);

  useEffect(() => {
    setSelected(selectedCodes);
  }, [selectedCodes]);

  function onChange(codes: string[]) {
    setSelected(codes);
    startTransition(() => {
      router.replace(codes.length > 0 ? `/?j=${codes.join(",")}` : "/");
    });
  }

  const selectedJurisdictions = selected
    .map((code) => jurisdictions.find((j) => j.code === code))
    .filter((j): j is Jurisdiction => j != null);

  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="mx-auto max-w-[1440px] px-4 py-6 pb-16 sm:px-6 space-y-5"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="space-y-1">
          <Heading level={1}>Jurisdiction Comparison</Heading>
          <p className="paragraph-text text-sm text-muted-foreground">
            Compare proposed and effective Title IX policies side-by-side across jurisdictions.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Badge
            variant="neutral"
            label={`${selectedJurisdictions.length} ${selectedJurisdictions.length === 1 ? "jurisdiction" : "jurisdictions"}`}
          />
          <Badge
            variant="neutral"
            label={`${issueTags.length} ${issueTags.length === 1 ? "policy area" : "policy areas"}`}
          />
          <Badge
            variant="blue"
            label={`${instruments.length} ${instruments.length === 1 ? "instrument" : "instruments"}`}
          />
        </div>
      </div>

      <Card padding={4}>
        <div className="space-y-2">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Compare Jurisdictions
          </h2>
          <JurisdictionSelector
            jurisdictions={jurisdictions}
            selected={selected}
            onChange={onChange}
          />
        </div>
      </Card>

      <ComparisonMatrix
        jurisdictions={selectedJurisdictions}
        issueTags={issueTags}
        instruments={instruments}
        cellNotes={cellNotes}
        canEdit={canEdit}
      />

      <PublicDataFreshness freshness={freshness} />
    </main>
  );
}
