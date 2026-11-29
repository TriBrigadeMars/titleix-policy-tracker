"use client";

import { useState } from "react";
import { Check, Plus, RotateCcw } from "lucide-react";
import { Token } from "@astryxdesign/core/Token";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { MAX_COMPARISON_JURISDICTIONS } from "@/lib/search-params";
import type { Jurisdiction } from "@/types";

interface JurisdictionSelectorProps {
  jurisdictions: Jurisdiction[];
  /** Selected jurisdiction codes, in display order. */
  selected: string[];
  onChange: (selected: string[]) => void;
  maxSelections?: number;
}

export function JurisdictionSelector({
  jurisdictions,
  selected,
  onChange,
  maxSelections = MAX_COMPARISON_JURISDICTIONS,
}: JurisdictionSelectorProps) {
  const [open, setOpen] = useState(false);
  const [limitNotice, setLimitNotice] = useState("");

  const selectedJurisdictions = selected
    .map((code) => jurisdictions.find((j) => j.code === code))
    .filter((j): j is Jurisdiction => j != null);

  const federal = jurisdictions.filter((j) => j.level === "FEDERAL");
  const states = jurisdictions.filter((j) => j.level !== "FEDERAL");

  const toggle = (code: string) => {
    if (selected.includes(code)) {
      setLimitNotice("");
      onChange(selected.filter((s) => s !== code));
    } else if (selected.length < maxSelections) {
      setLimitNotice("");
      onChange([...selected, code]);
    } else {
      setLimitNotice(`Maximum of ${maxSelections} jurisdictions can be compared at once.`);
    }
  };

  const remove = (code: string) => {
    setLimitNotice("");
    onChange(selected.filter((s) => s !== code));
  };

  const atLimit = selected.length >= maxSelections;

  return (
    <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex flex-wrap items-center gap-2">
        {selectedJurisdictions.length === 0 ? (
          <span className="text-sm text-muted-foreground">
            No jurisdictions selected. Add at least two to compare.
          </span>
        ) : (
          selectedJurisdictions.map((j) => (
            <Token
              key={j.code}
              label={`${j.name} (${j.code})`}
              color={j.level === "FEDERAL" ? "blue" : "default"}
              size="md"
              onRemove={() => remove(j.code)}
            />
          ))
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="sm"
              role="combobox"
              aria-expanded={open}
              aria-label="Select jurisdictions to compare"
              className="h-8 gap-1.5 rounded-lg text-xs font-medium"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Add jurisdiction</span>
              <span className="ml-0.5 rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                {selected.length}/{maxSelections}
              </span>
            </Button>
          </PopoverTrigger>
          <PopoverContent className="w-72 p-0" align="end">
            <Command>
              <CommandInput aria-label="Search jurisdictions" placeholder="Search state or federal..." />
              <CommandList>
                <CommandEmpty>No jurisdiction found.</CommandEmpty>
                {federal.length > 0 && (
                  <CommandGroup heading="Federal">
                    {federal.map((j) => {
                      const isSelected = selected.includes(j.code);
                      return (
                        <CommandItem
                          key={j.code}
                          value={`${j.code} ${j.name}`}
                          disabled={!isSelected && atLimit}
                          onSelect={() => toggle(j.code)}
                        >
                          <Check
                            className={cn(
                              "mr-2 h-4 w-4",
                              isSelected ? "opacity-100" : "opacity-0"
                            )}
                          />
                          <span className="font-mono text-xs font-semibold w-7">{j.code}</span>
                          <span className="ml-1.5 text-sm">{j.name}</span>
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                )}
                {states.length > 0 && (
                  <CommandGroup heading="States & Territories">
                    {states.map((j) => {
                      const isSelected = selected.includes(j.code);
                      return (
                        <CommandItem
                          key={j.code}
                          value={`${j.code} ${j.name}`}
                          disabled={!isSelected && atLimit}
                          onSelect={() => toggle(j.code)}
                        >
                          <Check
                            className={cn(
                              "mr-2 h-4 w-4",
                              isSelected ? "opacity-100" : "opacity-0"
                            )}
                          />
                          <span className="font-mono text-xs font-semibold w-7">{j.code}</span>
                          <span className="ml-1.5 text-sm">{j.name}</span>
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                )}
              </CommandList>
            </Command>
          </PopoverContent>
        </Popover>

        {selected.length > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setLimitNotice("");
              onChange([]);
            }}
            aria-label="Clear selected jurisdictions"
            className="h-8 gap-1 px-2.5 text-xs text-muted-foreground hover:text-foreground"
          >
            <RotateCcw className="h-3 w-3" aria-hidden="true" />
            <span className="hidden sm:inline">Clear</span>
          </Button>
        )}
      </div>

      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {limitNotice}
      </div>
    </div>
  );
}
