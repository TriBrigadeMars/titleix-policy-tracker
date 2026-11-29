import { Clock } from "lucide-react";
import { formatDateTime } from "@/lib/format-date";
import type { PublicFreshness } from "@/lib/queries";

/**
 * Freshness is the stored ingest run when one exists. Instrument timestamps
 * are only the fallback.
 */
export function PublicDataFreshness({
  freshness,
}: {
  freshness: PublicFreshness;
}) {
  const {
    lastSuccessfulRunAt,
    lastSuccessfulSource,
    lastFailedRunAt,
    lastFailedErrorClass,
    oldestLastCheckedAt,
    newestLastCheckedAt,
  } = freshness;

  const failedIsNewer =
    lastFailedRunAt != null &&
    (lastSuccessfulRunAt == null || lastFailedRunAt > lastSuccessfulRunAt);

  if (!lastSuccessfulRunAt && !newestLastCheckedAt) {
    return (
      <div className="flex items-center gap-2 text-xs text-muted-foreground pt-1">
        <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>No ingest run has been recorded yet.</span>
      </div>
    );
  }

  return (
    <div className="flex items-start gap-2 text-xs text-muted-foreground pt-1">
      <Clock className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <p>
        {lastSuccessfulRunAt ? (
          <>
            Last successful ingest
            {lastSuccessfulSource ? ` (${lastSuccessfulSource})` : ""}:{" "}
            {formatDateTime(lastSuccessfulRunAt)}.
          </>
        ) : newestLastCheckedAt ? (
          <>
            Data last checked: {formatDateTime(newestLastCheckedAt)}.
          </>
        ) : null}
        {oldestLastCheckedAt &&
          newestLastCheckedAt &&
          oldestLastCheckedAt !== newestLastCheckedAt && (
            <>
              {" "}
              Instrument checks range from {formatDateTime(oldestLastCheckedAt)}{" "}
              to {formatDateTime(newestLastCheckedAt)}.
            </>
          )}
        {failedIsNewer && lastFailedRunAt && (
          <>
            {" "}
            Latest run failed
            {lastFailedErrorClass ? ` (${lastFailedErrorClass})` : ""} at{" "}
            {formatDateTime(lastFailedRunAt)}.
          </>
        )}
      </p>
    </div>
  );
}
