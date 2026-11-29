"use client";

import type { ColorScheme } from "@/lib/appearance/types";
import { cn } from "@/lib/utils";

interface ColorSchemeSelectorProps {
  value: ColorScheme;
  onChange: (next: ColorScheme) => void;
}

const OPTIONS: ReadonlyArray<{
  value: ColorScheme;
  label: string;
  description: string;
}> = [
  {
    value: "system",
    label: "System",
    description: "Follows your OS light or dark preference",
  },
  {
    value: "light",
    label: "Light",
    description: "Always use the light color scheme",
  },
  {
    value: "dark",
    label: "Dark",
    description: "Always use the dark color scheme",
  },
];

function WireframePreview({ mode }: { mode: "light" | "dark" }) {
  const isDark = mode === "dark";
  return (
    <div
      aria-hidden="true"
      className={cn(
        "flex h-full w-full flex-col justify-between p-2.5",
        isDark ? "bg-[#121314] text-[#d8dadb]" : "bg-[#ffffff] text-[#202020]"
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <span
            className={cn(
              "h-2 w-2 rounded-full",
              isDark ? "bg-[#3994bc]" : "bg-[#0069cc]"
            )}
          />
          <span
            className={cn(
              "h-1.5 w-10 rounded-full",
              isDark ? "bg-[#2a2b2c]" : "bg-[#e2e4e9]"
            )}
          />
        </div>
        <span
          className={cn(
            "h-1.5 w-6 rounded-full",
            isDark ? "bg-[#2a2b2c]" : "bg-[#e2e4e9]"
          )}
        />
      </div>

      <div className="grid grid-cols-[1fr_2fr] gap-2">
        <div
          className={cn(
            "space-y-1.5 rounded p-1.5",
            isDark ? "bg-[#191a1b]" : "bg-[#f4f5f7]"
          )}
        >
          <div className={cn("h-1.5 w-full rounded", isDark ? "bg-[#343638]" : "bg-[#d4d7dd]")} />
          <div className={cn("h-1.5 w-4/5 rounded", isDark ? "bg-[#2a2b2c]" : "bg-[#e2e4e9]")} />
          <div className={cn("h-1.5 w-3/5 rounded", isDark ? "bg-[#2a2b2c]" : "bg-[#e2e4e9]")} />
        </div>
        <div
          className={cn(
            "space-y-1.5 rounded border p-1.5",
            isDark ? "border-[#2a2b2c] bg-[#191a1b]" : "border-[#e4e5e8] bg-[#fafafd]"
          )}
        >
          <div className={cn("h-1.5 w-3/4 rounded", isDark ? "bg-[#343638]" : "bg-[#d4d7dd]")} />
          <div className={cn("h-1.5 w-1/2 rounded", isDark ? "bg-[#2a2b2c]" : "bg-[#e2e4e9]")} />
          <div className="flex justify-end pt-1">
            <span
              className={cn(
                "h-2.5 w-2.5 rounded-full",
                isDark ? "bg-[#297aa0]" : "bg-[#0069cc]"
              )}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

export function ColorSchemeSelector({ value, onChange }: ColorSchemeSelectorProps) {
  return (
    <div
      role="radiogroup"
      aria-label="Color scheme"
      className="grid grid-cols-1 gap-3 sm:grid-cols-3"
    >
      {OPTIONS.map((option) => {
        const selected = value === option.value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={selected}
            onClick={() => onChange(option.value)}
            className={cn(
              "group flex flex-col overflow-hidden rounded-xl border text-left transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
              selected
                ? "border-primary ring-2 ring-primary/40"
                : "border-border hover:border-foreground/40"
            )}
          >
            <div className="relative h-24 w-full overflow-hidden border-b border-border/60">
              {option.value === "system" ? (
                <div className="relative h-full w-full">
                  <div className="absolute inset-0">
                    <WireframePreview mode="dark" />
                  </div>
                  <div
                    className="absolute inset-y-0 left-0 w-1/2 overflow-hidden border-r border-border/50"
                  >
                    <div className="h-full w-[200%]">
                      <WireframePreview mode="light" />
                    </div>
                  </div>
                </div>
              ) : (
                <WireframePreview mode={option.value} />
              )}
            </div>
            <div className="flex items-center justify-between bg-card px-3 py-2">
              <span className="text-sm font-medium text-card-foreground">{option.label}</span>
              <span
                aria-hidden="true"
                className={cn(
                  "h-3.5 w-3.5 rounded-full border-2 transition-colors",
                  selected
                    ? "border-primary bg-primary"
                    : "border-muted-foreground/50 bg-transparent"
                )}
              />
            </div>
          </button>
        );
      })}
    </div>
  );
}
