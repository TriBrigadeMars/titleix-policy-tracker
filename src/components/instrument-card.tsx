"use client";

import { ExternalLink } from "lucide-react";
import { Badge } from "@astryxdesign/core/Badge";
import type { Instrument } from "@/types";

interface InstrumentCardProps {
  instrument: Instrument;
  className?: string;
}

const STATUS_BADGE_MAP: Record<
  Instrument["status"],
  { label: string; variant: "blue" | "green" | "teal" | "yellow" | "red" | "orange" | "neutral" }
> = {
  PROPOSED: { label: "Proposed", variant: "blue" },
  PASSED: { label: "Passed", variant: "green" },
  EFFECTIVE: { label: "Effective", variant: "teal" },
  ENJOINED: { label: "Enjoined", variant: "yellow" },
  FAILED: { label: "Failed", variant: "red" },
  VETOED: { label: "Vetoed", variant: "orange" },
  REPEALED: { label: "Repealed", variant: "neutral" },
};

/**
 * Card for a single legislative/regulatory instrument (status badge,
 * identifier, title, and optional source link). Shared by comparison matrix
 * and triage views.
 */
export function InstrumentCard({ instrument, className }: InstrumentCardProps) {
  const statusInfo = STATUS_BADGE_MAP[instrument.status] ?? {
    label: instrument.status,
    variant: "neutral" as const,
  };

  return (
    <div
      className={
        className
          ? `rounded-lg border border-border/80 bg-background/80 p-3 space-y-1.5 transition-colors hover:border-primary/40 ${className}`
          : "rounded-lg border border-border/80 bg-background/80 p-3 space-y-1.5 transition-colors hover:border-primary/40"
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <Badge variant={statusInfo.variant} label={statusInfo.label} />
        <span className="font-mono text-[11px] font-medium text-muted-foreground">
          {instrument.identifier}
        </span>
      </div>
      <div className="text-sm font-medium leading-snug text-foreground">
        {instrument.title}
      </div>
      {instrument.sourceUrl && (
        <div className="pt-0.5">
          <a
            href={instrument.sourceUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Official source for ${instrument.identifier} (opens in new tab)`}
            className="inline-flex items-center gap-1 rounded-sm text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
          >
            Official source
            <ExternalLink className="h-3 w-3" aria-hidden="true" />
          </a>
        </div>
      )}
    </div>
  );
}
