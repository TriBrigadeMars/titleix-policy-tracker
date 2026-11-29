"use client";

import { useMemo, useState } from "react";
import { Check, ChevronsUpDown, Monitor, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { CURATED_FONTS, type LocalFontLoadStatus } from "@/lib/appearance/fonts";
import { cn } from "@/lib/utils";

interface FontDropdownProps {
  id: string;
  label: string;
  description: string;
  value: string;
  defaultLabel: string;
  installedFonts: readonly string[];
  fontLoadStatus: LocalFontLoadStatus;
  onRequestLocalFonts: () => Promise<void>;
  onChange: (fontFamily: string) => void;
}

export function FontDropdown({
  id,
  label,
  description,
  value,
  defaultLabel,
  installedFonts,
  fontLoadStatus,
  onRequestLocalFonts,
  onChange,
}: FontDropdownProps) {
  const [open, setOpen] = useState(false);

  const curatedOnly = useMemo(() => {
    const installedLower = new Set(installedFonts.map((f) => f.toLowerCase()));
    return CURATED_FONTS.filter((f) => !installedLower.has(f.toLowerCase()));
  }, [installedFonts]);

  const activeLabel = value.trim() || defaultLabel;

  return (
    <div className="flex flex-col gap-3 rounded-lg border bg-card/60 p-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="space-y-1">
        <label htmlFor={id} className="text-sm font-medium text-foreground">
          {label}
        </label>
        <p className="text-xs text-muted-foreground">{description}</p>
      </div>

      <div className="flex items-center gap-2 sm:w-72">
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <Button
              id={id}
              type="button"
              variant="outline"
              role="combobox"
              aria-expanded={open}
              aria-label={`${label}: ${activeLabel}`}
              className="w-full justify-between font-normal"
            >
              <span
                className="truncate"
                style={value.trim() ? { fontFamily: `"${value.trim()}", system-ui` } : undefined}
              >
                {activeLabel}
              </span>
              <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-60" aria-hidden="true" />
            </Button>
          </PopoverTrigger>
          <PopoverContent className="w-72 p-0" align="end">
            <Command>
              <CommandInput
                aria-label={`Search ${label.toLowerCase()}`}
                placeholder="Search installed fonts..."
              />
              {fontLoadStatus === "prompt-required" && (
                <div className="border-b px-3 py-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className="w-full gap-1.5 text-xs"
                    onClick={() => void onRequestLocalFonts()}
                  >
                    <Monitor className="h-3.5 w-3.5" aria-hidden="true" />
                    Load installed computer fonts
                  </Button>
                </div>
              )}
              <CommandList>
                <CommandEmpty>No matching font found.</CommandEmpty>
                <CommandGroup heading="Default">
                  <CommandItem
                    value={defaultLabel}
                    onSelect={() => {
                      onChange("");
                      setOpen(false);
                    }}
                  >
                    <Check
                      className={cn("mr-2 h-4 w-4", value === "" ? "opacity-100" : "opacity-0")}
                      aria-hidden="true"
                    />
                    <span>{defaultLabel}</span>
                  </CommandItem>
                </CommandGroup>

                {installedFonts.length > 0 && (
                  <CommandGroup heading={`Installed on Computer (${installedFonts.length})`}>
                    {installedFonts.map((font) => (
                      <CommandItem
                        key={font}
                        value={font}
                        onSelect={() => {
                          onChange(font);
                          setOpen(false);
                        }}
                      >
                        <Check
                          className={cn(
                            "mr-2 h-4 w-4",
                            value.toLowerCase() === font.toLowerCase()
                              ? "opacity-100"
                              : "opacity-0"
                          )}
                          aria-hidden="true"
                        />
                        <span style={{ fontFamily: `"${font}", system-ui` }}>{font}</span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                )}

                {curatedOnly.length > 0 && (
                  <CommandGroup heading="Recommended System Fonts">
                    {curatedOnly.map((font) => (
                      <CommandItem
                        key={font}
                        value={font}
                        onSelect={() => {
                          onChange(font);
                          setOpen(false);
                        }}
                      >
                        <Check
                          className={cn(
                            "mr-2 h-4 w-4",
                            value.toLowerCase() === font.toLowerCase()
                              ? "opacity-100"
                              : "opacity-0"
                          )}
                          aria-hidden="true"
                        />
                        <span style={{ fontFamily: `"${font}", system-ui` }}>{font}</span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                )}
              </CommandList>
            </Command>
          </PopoverContent>
        </Popover>

        <Button
          type="button"
          variant="ghost"
          size="icon"
          disabled={value === ""}
          onClick={() => onChange("")}
          aria-label={`Reset ${label} to default`}
          title={`Reset ${label} to default`}
          className="h-8 w-8 shrink-0"
        >
          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}
