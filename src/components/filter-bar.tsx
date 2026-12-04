"use client";

import { useId, useMemo, useState } from "react";
import { Check, ChevronDown, ChevronRight, Tags } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import type { FilterIssueTag } from "@/lib/filter-tags";
import type { UserRole } from "@/lib/roles";
import {
  PILLAR_IDS,
  PILLAR_LABELS,
  SETTINGS,
  SETTING_LABELS,
  pillarTokenForId,
  type Pillar,
  type ViewSetting,
  type ViewState,
} from "@/lib/view-state";

/** Server-decided capabilities for the filter UI (from `getFeatureConfig()` + role). */
export interface FilterOptions {
  enabledPillars: Pillar[];
  stanceEnabled: boolean;
  /** EDITOR / ADMIN: may widen the review state (`rv=all`). */
  canSeeAllReviewStates: boolean;
  viewerRole: UserRole | null;
}

export type NavigateToView = (patch: Partial<ViewState>) => void;

const chipClass = (active: boolean) =>
  cn(
    "inline-flex items-center gap-1 rounded-full border px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
    active
      ? "border-primary bg-primary text-primary-foreground"
      : "border-border bg-background hover:bg-muted"
  );

/** Pillar chips (`p`). Rendered only when more than one pillar is enabled. */
function PillarChips({
  view,
  enabledPillars,
  onNavigate,
  disabled,
}: {
  view: ViewState;
  enabledPillars: Pillar[];
  onNavigate: NavigateToView;
  disabled?: boolean;
}) {
  function toggle(pillar: Pillar) {
    const active = view.p.includes(pillar);
    const next = active ? view.p.filter((p) => p !== pillar) : [...view.p, pillar];
    // At least one pillar stays selected.
    if (next.length === 0) return;
    onNavigate({ p: next, t: [] });
  }
  return (
    <div role="group" aria-label="Policy areas" className="flex flex-wrap items-center gap-1.5">
      {enabledPillars.map((pillar) => {
        const active = view.p.includes(pillar);
        const onlyOne = active && view.p.length === 1;
        return (
          <button
            key={pillar}
            type="button"
            aria-pressed={active}
            disabled={disabled || onlyOne}
            title={onlyOne ? "At least one policy area must stay selected" : undefined}
            className={chipClass(active)}
            onClick={() => toggle(pillar)}
          >
            {active && <Check className="h-3 w-3" aria-hidden="true" />}
            {PILLAR_LABELS[pillar]}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Issue-tag selector (`t`). Selections are drafted inside the popover and
 * applied once when it closes, so picking five tags costs one round trip.
 */
function IssueTagPicker({
  view,
  tags,
  showPillarGroups,
  onNavigate,
  disabled,
}: {
  view: ViewState;
  tags: FilterIssueTag[];
  showPillarGroups: boolean;
  onNavigate: NavigateToView;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string[]>(view.t);
  const [search, setSearch] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const selectedPillarIds = useMemo(() => new Set(view.p.map((p) => PILLAR_IDS[p])), [view.p]);
  const visible = useMemo(
    () => tags.filter((t) => selectedPillarIds.has(t.pillarId)),
    [tags, selectedPillarIds]
  );
  const childrenOf = useMemo(() => {
    const map = new Map<string, FilterIssueTag[]>();
    for (const tag of visible) {
      if (!tag.parentSlug) continue;
      const list = map.get(tag.parentSlug) ?? [];
      list.push(tag);
      map.set(tag.parentSlug, list);
    }
    return map;
  }, [visible]);
  const groups = useMemo(() => {
    const out: { pillarId: string; roots: FilterIssueTag[] }[] = [];
    for (const tag of visible) {
      if (tag.parentSlug && visible.some((t) => t.slug === tag.parentSlug)) continue;
      let group = out.find((g) => g.pillarId === tag.pillarId);
      if (!group) {
        group = { pillarId: tag.pillarId, roots: [] };
        out.push(group);
      }
      group.roots.push(tag);
    }
    return out;
  }, [visible]);
  const labelBySlug = useMemo(() => new Map(tags.map((t) => [t.slug, t.label])), [tags]);

  function onOpenChange(next: boolean) {
    if (next) {
      setDraft(view.t);
      setSearch("");
      // Open parents whose sub-tags are already selected.
      setExpanded(
        new Set(
          view.t.flatMap((slug) => {
            const parent = tags.find((t) => t.slug === slug)?.parentSlug;
            return parent ? [parent] : [];
          })
        )
      );
    } else {
      const changed =
        draft.length !== view.t.length || draft.some((slug) => !view.t.includes(slug));
      if (changed) onNavigate({ t: draft, tl: draft.length >= 2 ? view.tl : "or" });
    }
    setOpen(next);
  }

  function toggleTag(slug: string) {
    setDraft((d) => (d.includes(slug) ? d.filter((s) => s !== slug) : [...d, slug]));
    if (childrenOf.has(slug)) setExpanded((e) => new Set(e).add(slug));
  }

  function toggleExpanded(slug: string) {
    setExpanded((e) => {
      const next = new Set(e);
      if (next.has(slug)) next.delete(slug);
      else next.add(slug);
      return next;
    });
  }

  const allExpanded = [...childrenOf.keys()].every((slug) => expanded.has(slug));
  const searching = search.trim().length > 0;

  const triggerLabel =
    view.t.length === 0
      ? "All issues"
      : view.t.length === 1
        ? (labelBySlug.get(view.t[0]) ?? view.t[0])
        : `${view.t.length} issues`;

  function renderItem(tag: FilterIssueTag, depth: number) {
    const checked = draft.includes(tag.slug);
    const kids = childrenOf.get(tag.slug) ?? [];
    const isOpen = searching || expanded.has(tag.slug);
    return (
      <div key={tag.slug}>
        <div className="flex items-center">
          <CommandItem
            value={`${tag.label} ${tag.slug}`}
            onSelect={() => toggleTag(tag.slug)}
            className={cn("flex-1 gap-2", depth > 0 && "pl-8")}
          >
            <span
              aria-hidden="true"
              className={cn(
                "flex h-4 w-4 shrink-0 items-center justify-center rounded-sm border border-primary",
                checked ? "bg-primary text-primary-foreground" : "opacity-60"
              )}
            >
              {checked && <Check className="h-3 w-3" />}
            </span>
            <span className="flex-1">{tag.label}</span>
            <span className="sr-only">{checked ? "selected" : "not selected"}</span>
          </CommandItem>
          {kids.length > 0 && !searching && (
            <button
              type="button"
              aria-expanded={isOpen}
              aria-label={
                isOpen
                  ? `Hide sub-issues of ${tag.label}`
                  : `Show sub-issues of ${tag.label}`
              }
              className="ml-1 rounded p-1 text-muted-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => toggleExpanded(tag.slug)}
            >
              {isOpen ? <ChevronDown className="h-4 w-4" aria-hidden="true" /> : <ChevronRight className="h-4 w-4" aria-hidden="true" />}
            </button>
          )}
        </div>
        {isOpen && kids.map((kid) => renderItem(kid, depth + 1))}
      </div>
    );
  }

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled || visible.length === 0}
          aria-label={`Issues: ${triggerLabel}`}
          className="gap-2"
        >
          <Tags className="h-4 w-4" aria-hidden="true" />
          <span className="max-w-[14rem] truncate">{triggerLabel}</span>
          <ChevronDown className="h-3 w-3 opacity-60" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-80 p-0" align="start">
        <Command>
          <CommandInput
            placeholder="Search issues…"
            value={search}
            onValueChange={setSearch}
            aria-label="Search issues"
          />
          <CommandList className="max-h-80">
            <CommandEmpty>No matching issues.</CommandEmpty>
            {groups.map((group) => {
              const token = pillarTokenForId(group.pillarId);
              return (
                <CommandGroup
                  key={group.pillarId}
                  heading={showPillarGroups && token ? PILLAR_LABELS[token] : undefined}
                >
                  {group.roots.map((tag) => renderItem(tag, 0))}
                </CommandGroup>
              );
            })}
            {childrenOf.size > 0 && !searching && (
              <>
                <CommandSeparator />
                <CommandGroup>
                  <CommandItem
                    value="__toggle-sub-issues"
                    onSelect={() =>
                      setExpanded(allExpanded ? new Set() : new Set(childrenOf.keys()))
                    }
                  >
                    {allExpanded ? "Hide sub-issues" : "Show sub-issues (SV / DV / SA detail)"}
                  </CommandItem>
                </CommandGroup>
              </>
            )}
          </CommandList>
          <div className="flex items-center justify-between gap-2 border-t p-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={draft.length === 0}
              onClick={() => setDraft([])}
            >
              Clear
            </Button>
            <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
              Apply{draft.length > 0 ? ` (${draft.length})` : ""}
            </Button>
          </div>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

/** Target-setting segmented control (`e`): All | K-12 | Postsecondary | Employment. */
function SettingControl({
  view,
  onNavigate,
  disabled,
}: {
  view: ViewState;
  onNavigate: NavigateToView;
  disabled?: boolean;
}) {
  const name = useId();
  const current: ViewSetting | "all" | null =
    view.e.length === 1 ? view.e[0] : view.e.length === 0 ? "all" : null;
  const options: (ViewSetting | "all")[] = ["all", ...SETTINGS];
  return (
    <div
      role="radiogroup"
      aria-label="Setting"
      className="inline-flex rounded-md border border-border bg-background p-0.5"
    >
      {options.map((option) => {
        const active = current === option;
        return (
          <label
            key={option}
            className={cn(
              "cursor-pointer rounded px-2.5 py-1 text-xs font-medium focus-within:outline-none focus-within:ring-2 focus-within:ring-ring",
              disabled && "pointer-events-none opacity-50",
              active ? "bg-primary text-primary-foreground" : "hover:bg-muted"
            )}
          >
            <input
              type="radio"
              name={name}
              className="sr-only"
              checked={active}
              disabled={disabled}
              onChange={() => {
                if (active) return;
                onNavigate({ e: option === "all" ? [] : [option] });
              }}
            />
            {option === "all" ? "All settings" : SETTING_LABELS[option]}
          </label>
        );
      })}
    </div>
  );
}

/**
 * Tier 1: at most three always-visible controls — pillar chips (only with
 * 2+ enabled pillars), the issue selector, and the setting control.
 */
export function FilterBar({
  view,
  tags,
  options,
  onNavigate,
  pending,
}: {
  view: ViewState;
  tags: FilterIssueTag[];
  options: FilterOptions;
  onNavigate: NavigateToView;
  pending?: boolean;
}) {
  const multiPillar = options.enabledPillars.length > 1;
  return (
    <div role="group" aria-label="Filters" className="flex flex-wrap items-center gap-3">
      {multiPillar && (
        <PillarChips
          view={view}
          enabledPillars={options.enabledPillars}
          onNavigate={onNavigate}
          disabled={pending}
        />
      )}
      <IssueTagPicker
        // Re-mount when the applied tags change so the draft starts fresh.
        key={view.t.join(",")}
        view={view}
        tags={tags}
        showPillarGroups={multiPillar}
        onNavigate={onNavigate}
        disabled={pending}
      />
      <SettingControl view={view} onNavigate={onNavigate} disabled={pending} />
    </div>
  );
}
