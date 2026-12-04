"use client";

import { useCallback, useEffect, useId, useMemo, useState, type FormEvent } from "react";
import { Bookmark, Link2, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { FilterOptions } from "@/components/filter-bar";
import { hasRole } from "@/lib/roles";
import {
  MAX_LOCAL_VIEWS,
  MAX_VIEW_NAME_LENGTH,
  addLocalView,
  availablePresets,
  localViewSummary,
  presetSummary,
  readLocalViews,
  removeLocalView,
  savedViewHref,
  writeLocalViews,
  type LocalSavedView,
  type SavedViewKind,
  type SavedViewSummary,
} from "@/lib/saved-views";
import { buildViewHref, serializeView, type ViewState } from "@/lib/view-state";

function safeStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

const SECTION_LABELS: Record<SavedViewKind, string> = {
  builtin: "Presets",
  preset: "Presets",
  shared: "Shared views",
  mine: "My saved views",
  local: "Saved in this browser",
};

const SECTION_ORDER: SavedViewKind[][] = [["builtin", "preset"], ["mine"], ["local"], ["shared"]];

/**
 * Saved-views menu: pick a preset or saved view, save the current view
 * (to the account when signed in, otherwise to this browser), delete your
 * own views, and copy a shareable link.
 */
export function SavedViewsMenu({
  view,
  options,
  signedIn,
  currentViewId,
  onNavigateHref,
}: {
  /** Current view, with `j` = the selected columns. */
  view: ViewState;
  options: FilterOptions;
  signedIn: boolean;
  /** Id of the saved view the URL is currently pointing at (`?v=<id>`). */
  currentViewId?: string | null;
  onNavigateHref: (href: string) => void;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [remote, setRemote] = useState<SavedViewSummary[] | null>(null);
  const [remoteError, setRemoteError] = useState(false);
  const [local, setLocal] = useState<LocalSavedView[]>([]);
  const [name, setName] = useState("");
  const [toAccount, setToAccount] = useState(signedIn);
  const [share, setShare] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  const canShare = options.viewerRole !== null && hasRole(options.viewerRole, "EDITOR");

  useEffect(() => {
    setLocal(readLocalViews(safeStorage()));
  }, []);

  const loadRemote = useCallback(async () => {
    try {
      const res = await fetch("/api/views", { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as { views?: SavedViewSummary[] };
      setRemote(Array.isArray(data.views) ? data.views : []);
      setRemoteError(false);
    } catch {
      setRemoteError(true);
    }
  }, []);

  useEffect(() => {
    if (open && remote === null) void loadRemote();
  }, [open, remote, loadRemote]);

  // Until the API answers (or if it fails), show the built-in presets.
  const views = useMemo(() => {
    const server =
      remote ?? availablePresets(options.enabledPillars).map(presetSummary);
    return [...server, ...local.map(localViewSummary)];
  }, [remote, local, options.enabledPillars]);

  const currentQuery = serializeView(view);

  function select(v: SavedViewSummary) {
    setOpen(false);
    onNavigateHref(savedViewHref("/", v, view.j));
  }

  /** Legacy fallback for restricted contexts with no async clipboard API
   * (e.g. non-secure origins); `execCommand` is deprecated but harmless. */
  function legacyCopyToClipboard(text: string): boolean {
    if (typeof document === "undefined") return false;
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.top = "0";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.focus();
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }

  async function copy(text: string, what: string) {
    const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
    if (clipboard && typeof clipboard.writeText === "function") {
      try {
        await clipboard.writeText(text);
        setMessage(`${what} copied.`);
        return;
      } catch {
        // Permission denied or insecure context: fall through to the legacy path.
      }
    }
    setMessage(
      legacyCopyToClipboard(text)
        ? `${what} copied.`
        : "Couldn't copy automatically. Copy the address bar instead."
    );
  }

  function absolute(href: string): string {
    return typeof window === "undefined" ? href : new URL(href, window.location.origin).toString();
  }

  async function remove(v: SavedViewSummary) {
    if (v.kind === "local") {
      const next = removeLocalView(local, v.id);
      setLocal(next);
      writeLocalViews(safeStorage(), next);
      setMessage(`Deleted "${v.name}".`);
      return;
    }
    setBusy(true);
    try {
      const res = await fetch(`/api/views/${encodeURIComponent(v.id)}`, { method: "DELETE" });
      if (!res.ok && res.status !== 404) throw new Error(String(res.status));
      setRemote((r) => (r ? r.filter((x) => x.id !== v.id) : r));
      setMessage(`Deleted "${v.name}".`);
      // The URL still points at ?v=<id>; inline the current filters so the
      // view survives without its (now dead) saved-view reference.
      if (v.id === currentViewId) {
        onNavigateHref(buildViewHref("/", view));
      }
    } catch {
      setMessage(`Couldn't delete "${v.name}".`);
    } finally {
      setBusy(false);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setMessage("Give the view a name.");
      return;
    }
    if (signedIn && toAccount) {
      setBusy(true);
      try {
        const res = await fetch("/api/views", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: trimmed, query: currentQuery, isPublic: canShare && share }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          view?: SavedViewSummary;
          error?: string;
        };
        if (!res.ok || !data.view) throw new Error(data.error ?? "Save failed");
        setRemote((r) => [...(r ?? []), data.view!]);
        setName("");
        setMessage(`Saved "${trimmed}" to your account.`);
      } catch (error) {
        setMessage(error instanceof Error ? error.message : "Couldn't save this view.");
      } finally {
        setBusy(false);
      }
      return;
    }
    const result = addLocalView(local, { name: trimmed, query: currentQuery });
    if (!result.ok) {
      setMessage(result.error);
      return;
    }
    if (!writeLocalViews(safeStorage(), result.views)) {
      setMessage("This browser isn't letting the site save views.");
      return;
    }
    setLocal(result.views);
    setName("");
    setMessage(`Saved "${trimmed}" in this browser.`);
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" size="sm" className="gap-2" aria-haspopup="dialog">
          <Bookmark className="h-4 w-4" aria-hidden="true" />
          Saved views
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-80 p-0" align="end">
        <div className="max-h-72 overflow-y-auto p-2">
          {SECTION_ORDER.map((kinds) => {
            const items = views.filter((v) => kinds.includes(v.kind));
            if (items.length === 0) return null;
            const headingId = `${id}-${kinds[0]}`;
            return (
              <section key={kinds[0]} aria-labelledby={headingId} className="mb-2">
                <h3 id={headingId} className="px-2 py-1 text-xs font-semibold text-muted-foreground">
                  {SECTION_LABELS[kinds[0]]}
                </h3>
                <ul>
                  {items.map((v) => (
                    <li key={`${v.kind}:${v.id}`} className="group flex items-center gap-1">
                      <button
                        type="button"
                        className="flex-1 rounded px-2 py-1.5 text-left text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        title={v.description ?? undefined}
                        onClick={() => select(v)}
                      >
                        {v.name}
                      </button>
                      {v.kind !== "local" && v.kind !== "mine" && (
                        <button
                          type="button"
                          aria-label={`Copy link to ${v.name}`}
                          className="rounded p-1 text-muted-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={() => copy(absolute(`/?v=${encodeURIComponent(v.id)}`), "Link")}
                        >
                          <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      )}
                      {v.canDelete && (
                        <button
                          type="button"
                          aria-label={`Delete ${v.name}`}
                          disabled={busy}
                          className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={() => remove(v)}
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
          {remoteError && (
            <p className="px-2 text-xs text-muted-foreground">
              Couldn&apos;t load shared views; showing presets only.
            </p>
          )}
        </div>

        <form onSubmit={save} className="space-y-2 border-t p-3">
          <label htmlFor={`${id}-name`} className="text-xs font-medium">
            Save current view
          </label>
          <div className="flex gap-2">
            <Input
              id={`${id}-name`}
              value={name}
              maxLength={MAX_VIEW_NAME_LENGTH}
              placeholder="View name"
              onChange={(e) => setName(e.target.value)}
              className="h-8"
            />
            <Button type="submit" size="sm" disabled={busy}>
              Save
            </Button>
          </div>
          {signedIn && (
            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                className="h-3.5 w-3.5 accent-primary"
                checked={toAccount}
                onChange={(e) => setToAccount(e.target.checked)}
              />
              Save to my account (otherwise this browser only)
            </label>
          )}
          {signedIn && toAccount && canShare && (
            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                className="h-3.5 w-3.5 accent-primary"
                checked={share}
                onChange={(e) => setShare(e.target.checked)}
              />
              Share with everyone
            </label>
          )}
          {!(signedIn && toAccount) && (
            <p className="text-xs text-muted-foreground">
              {local.length} / {MAX_LOCAL_VIEWS} saved in this browser.
            </p>
          )}
        </form>

        <div className="border-t p-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="w-full justify-start gap-2"
            onClick={() => copy(absolute(buildViewHref("/", view)), "Link to this view")}
          >
            <Link2 className="h-4 w-4" aria-hidden="true" />
            Copy link to current view
          </Button>
        </div>
        <p role="status" aria-live="polite" className="px-3 pb-2 text-xs text-muted-foreground">
          {message}
        </p>
      </PopoverContent>
    </Popover>
  );
}
