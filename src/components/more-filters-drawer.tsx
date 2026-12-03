"use client";

import { useId, useState, type ReactNode } from "react";
import { ChevronDown, SlidersHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { FilterOptions, NavigateToView } from "@/components/filter-bar";
import {
  INSTRUMENT_TYPES,
  INSTRUMENT_TYPE_LABELS,
  KNOWN_SOURCES,
  SOURCE_LABELS,
  STANCES,
  STANCE_LABELS,
  STATUSES,
  STATUS_PRESETS,
  sourcesWithoutDemo,
  statusPresetFor,
  type ReviewState,
  type StatusPresetId,
  type TagLogic,
  type ViewInstrumentType,
  type ViewStance,
  type ViewState,
  type ViewStatus,
} from "@/lib/view-state";

/** Fields owned by the Tier 2 drawer. */
type DrawerDraft = Pick<ViewState, "it" | "st" | "sd" | "rv" | "src" | "tl">;

function draftFrom(view: ViewState): DrawerDraft {
  return {
    it: [...view.it],
    st: [...view.st],
    sd: [...view.sd],
    rv: view.rv,
    src: [...view.src],
    tl: view.tl,
  };
}

/** Number of active Tier 2 values, for the "More filters (n)" label. */
export function countDrawerFilters(view: ViewState): number {
  return (
    view.it.length +
    view.st.length +
    view.sd.length +
    view.src.length +
    (view.rv !== "verified" ? 1 : 0) +
    (view.tl !== "or" && view.t.length >= 2 ? 1 : 0)
  );
}

function toggle<T>(list: readonly T[], value: T): T[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}

function titleCase(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function Fieldset({ legend, children, hint }: { legend: string; children: ReactNode; hint?: string }) {
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">{legend}</legend>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      {children}
    </fieldset>
  );
}

function CheckOption({
  checked,
  onChange,
  children,
}: {
  checked: boolean;
  onChange: () => void;
  children: ReactNode;
}) {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-sm">
      <input
        type="checkbox"
        className="h-4 w-4 rounded border-input accent-primary"
        checked={checked}
        onChange={onChange}
      />
      {children}
    </label>
  );
}

function RadioOption({
  name,
  checked,
  onChange,
  children,
}: {
  name: string;
  checked: boolean;
  onChange: () => void;
  children: ReactNode;
}) {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-sm">
      <input
        type="radio"
        name={name}
        className="h-4 w-4 accent-primary"
        checked={checked}
        onChange={onChange}
      />
      {children}
    </label>
  );
}

/**
 * Tier 2: a collapsible "More filters (n)" panel. Edits are drafted locally
 * and applied together, so changing four checkboxes costs one navigation.
 */
export function MoreFiltersDrawer({
  view,
  options,
  onNavigate,
  pending,
}: {
  view: ViewState;
  options: FilterOptions;
  onNavigate: NavigateToView;
  pending?: boolean;
}) {
  const id = useId();
  const panelId = `${id}-panel`;
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<DrawerDraft>(() => draftFrom(view));
  const [customStatus, setCustomStatus] = useState(false);

  const activeCount = countDrawerFilters(view);
  const preset: StatusPresetId | "custom" = customStatus ? "custom" : statusPresetFor(draft.st);
  const demoHidden =
    draft.src.length > 0 && !draft.src.includes("fixture") &&
    sourcesWithoutDemo(KNOWN_SOURCES).every((s) => draft.src.includes(s));

  function openPanel(next: boolean) {
    if (next) {
      setDraft(draftFrom(view));
      setCustomStatus(statusPresetFor(view.st) === "custom");
    }
    setOpen(next);
  }

  function apply() {
    onNavigate({
      ...draft,
      // Tag logic only matters with 2+ tags.
      tl: view.t.length >= 2 ? draft.tl : "or",
      rv: options.canSeeAllReviewStates ? draft.rv : "verified",
      sd: options.stanceEnabled ? draft.sd : [],
    });
    setOpen(false);
  }

  function clearDraft() {
    setDraft({ it: [], st: [], sd: [], rv: "verified", src: [], tl: "or" });
    setCustomStatus(false);
  }

  const update = (patch: Partial<DrawerDraft>) => setDraft((d) => ({ ...d, ...patch }));

  return (
    <div className="w-full">
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => openPanel(!open)}
        className="gap-2"
      >
        <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
        More filters{activeCount > 0 ? ` (${activeCount})` : ""}
        <ChevronDown
          className={cn("h-3 w-3 transition-transform motion-reduce:transition-none", open && "rotate-180")}
          aria-hidden="true"
        />
      </Button>

      {open && (
        <div
          id={panelId}
          role="region"
          aria-label="More filters"
          className="mt-3 rounded-md border border-border bg-card p-4"
        >
          <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
            <Fieldset legend="Instrument type">
              <div className="grid grid-cols-2 gap-1.5">
                {INSTRUMENT_TYPES.map((type: ViewInstrumentType) => (
                  <CheckOption
                    key={type}
                    checked={draft.it.includes(type)}
                    onChange={() => update({ it: toggle(draft.it, type) })}
                  >
                    {INSTRUMENT_TYPE_LABELS[type]}
                  </CheckOption>
                ))}
              </div>
            </Fieldset>

            <Fieldset legend="Lifecycle status">
              <div className="space-y-1.5">
                {STATUS_PRESETS.map((p) => (
                  <RadioOption
                    key={p.id}
                    name={`${id}-status`}
                    checked={preset === p.id}
                    onChange={() => {
                      setCustomStatus(false);
                      update({ st: [...p.statuses] });
                    }}
                  >
                    {p.label}
                    {p.statuses.length > 0 && (
                      <span className="text-xs text-muted-foreground">
                        ({p.statuses.map(titleCase).join(", ")})
                      </span>
                    )}
                  </RadioOption>
                ))}
                <RadioOption
                  name={`${id}-status`}
                  checked={preset === "custom"}
                  onChange={() => setCustomStatus(true)}
                >
                  Custom
                </RadioOption>
              </div>
              {preset === "custom" && (
                <div className="mt-2 grid grid-cols-2 gap-1.5 border-l-2 border-border pl-3">
                  {STATUSES.map((status: ViewStatus) => (
                    <CheckOption
                      key={status}
                      checked={draft.st.includes(status)}
                      onChange={() => update({ st: toggle(draft.st, status) })}
                    >
                      {titleCase(status)}
                    </CheckOption>
                  ))}
                </div>
              )}
            </Fieldset>

            <Fieldset legend="Source">
              <CheckOption
                checked={demoHidden}
                onChange={() =>
                  update({ src: demoHidden ? [] : sourcesWithoutDemo(KNOWN_SOURCES) })
                }
              >
                Hide demo data
              </CheckOption>
              <div className="grid grid-cols-2 gap-1.5">
                {KNOWN_SOURCES.map((source) => (
                  <CheckOption
                    key={source}
                    checked={draft.src.includes(source)}
                    onChange={() => update({ src: toggle(draft.src, source).sort() })}
                  >
                    {SOURCE_LABELS[source]}
                  </CheckOption>
                ))}
              </div>
            </Fieldset>

            {options.stanceEnabled && (
              <Fieldset legend="Policy stance" hint="Coded by editors.">
                <div className="grid grid-cols-2 gap-1.5">
                  {STANCES.map((stance: ViewStance) => (
                    <CheckOption
                      key={stance}
                      checked={draft.sd.includes(stance)}
                      onChange={() => update({ sd: toggle(draft.sd, stance) })}
                    >
                      {STANCE_LABELS[stance]}
                    </CheckOption>
                  ))}
                </div>
              </Fieldset>
            )}

            {options.canSeeAllReviewStates && (
              <Fieldset legend="Review state">
                {(
                  [
                    ["verified", "Verified only"],
                    ["all", "Include unreviewed"],
                  ] as [ReviewState, string][]
                ).map(([value, label]) => (
                  <RadioOption
                    key={value}
                    name={`${id}-review`}
                    checked={draft.rv === value}
                    onChange={() => update({ rv: value })}
                  >
                    {label}
                  </RadioOption>
                ))}
              </Fieldset>
            )}

            {view.t.length >= 2 && (
              <Fieldset legend="Issue matching">
                {(
                  [
                    ["or", "Any selected issue"],
                    ["and", "All selected issues"],
                  ] as [TagLogic, string][]
                ).map(([value, label]) => (
                  <RadioOption
                    key={value}
                    name={`${id}-logic`}
                    checked={draft.tl === value}
                    onChange={() => update({ tl: value })}
                  >
                    {label}
                  </RadioOption>
                ))}
              </Fieldset>
            )}
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-end gap-2 border-t pt-3">
            <Button type="button" variant="ghost" size="sm" onClick={clearDraft}>
              Clear these filters
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => openPanel(false)}>
              Cancel
            </Button>
            <Button type="button" size="sm" onClick={apply} disabled={pending}>
              Apply filters
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
