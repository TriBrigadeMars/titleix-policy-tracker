import Link from "next/link";
import { Info } from "lucide-react";

/**
 * Shown on the anonymously readable pages (`/`, `/heatmap`) when there is no
 * session, so signed-out visitors know the tracker is public but read-only.
 */
export function PublicReadOnlyNote() {
  return (
    <aside
      aria-label="Public read-only notice"
      className="mx-auto max-w-[1440px] px-4 pt-5 sm:px-6"
    >
      <div className="flex items-center gap-2.5 rounded-xl border border-border/80 bg-muted/50 px-4 py-2.5 text-sm text-muted-foreground">
        <Info className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
        <p>
          You are viewing the public read-only tracker.{" "}
          <Link
            href="/sign-in"
            className="font-medium text-foreground underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 rounded-sm"
          >
            Sign in
          </Link>{" "}
          to triage instruments or edit comparison notes.
        </p>
      </div>
    </aside>
  );
}
