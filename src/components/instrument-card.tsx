"use client";

import { ExternalLink } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { STATUS_COLORS } from "@/lib/status-colors";
import type { Instrument } from "@/types";

interface InstrumentCardProps {
  instrument: Instrument;
  className?: string;
}

/**
 * Compact card for a single instrument (status badge, identifier, title, and
 * optional source link). Shared by the comparison matrix and triage views.
 */
export function InstrumentCard({ instrument, className }: InstrumentCardProps) {
  return (
    <div
      className={className
        ? `text-xs border rounded p-1.5 ${className}`
        : "text-xs border rounded p-1.5"}
    >
      <div className="flex items-center gap-1">
        <Badge variant="secondary" className={STATUS_COLORS[instrument.status]}>
          {instrument.status}
        </Badge>
        <span className="font-mono text-xs">{instrument.identifier}</span>
      </div>
      <div className="mt-1 font-medium">{instrument.title}</div>
      {instrument.sourceUrl && (
        <a
          href={instrument.sourceUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Official source for ${instrument.identifier} (opens in new tab)`}
          className="text-primary hover:underline inline-flex items-center gap-1 mt-1 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
        >
          Source <ExternalLink className="h-3 w-3" aria-hidden="true" />
        </a>
      )}
    </div>
  );
}
