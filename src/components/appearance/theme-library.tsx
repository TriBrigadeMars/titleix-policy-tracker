"use client";

import { Check, Copy, Paintbrush, Pencil, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { BUILTIN_THEMES } from "@/lib/appearance/palettes";
import type { ThemeDefinition, ThemeMode } from "@/lib/appearance/types";
import { cn } from "@/lib/utils";

interface ThemeLibraryProps {
  activeLightThemeId: string;
  activeDarkThemeId: string;
  resolvedMode: ThemeMode;
  customThemes: readonly ThemeDefinition[];
  onSelectTheme: (theme: ThemeDefinition) => void;
  onCreateTheme: () => void;
  onEditTheme: (theme: ThemeDefinition) => void;
  onDuplicateTheme: (theme: ThemeDefinition) => void;
  onDeleteTheme: (themeId: string) => void;
}

function ThemeOrb({ theme }: { theme: ThemeDefinition }) {
  const { background, card, primary, accent } = theme.tokens;
  return (
    <div
      aria-hidden="true"
      className="relative h-10 w-10 shrink-0 rounded-full border border-border/70 shadow-inner"
      style={{
        background: `radial-gradient(circle at 28% 28%, ${primary} 0%, ${accent} 42%, ${card} 72%, ${background} 100%)`,
      }}
    >
      <span
        className="absolute bottom-0.5 right-0.5 h-3 w-3 rounded-full border border-white/60"
        style={{ backgroundColor: primary }}
      />
    </div>
  );
}

export function ThemeLibrary({
  activeLightThemeId,
  activeDarkThemeId,
  resolvedMode,
  customThemes,
  onSelectTheme,
  onCreateTheme,
  onEditTheme,
  onDuplicateTheme,
  onDeleteTheme,
}: ThemeLibraryProps) {
  const allThemes = [...BUILTIN_THEMES, ...customThemes];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-foreground">Themes</h3>
          <p className="text-xs text-muted-foreground">
            VS Code–scoped presets and custom themes. Selecting a theme switches to its palette immediately.
          </p>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={onCreateTheme} className="gap-1.5">
          <Paintbrush className="h-3.5 w-3.5" aria-hidden="true" />
          Create theme
        </Button>
      </div>

      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
        {allThemes.map((theme) => {
          const isSelectedForMode =
            theme.mode === "dark"
              ? activeDarkThemeId === theme.id
              : activeLightThemeId === theme.id;
          const isCurrentlyActive = isSelectedForMode && resolvedMode === theme.mode;

          return (
            <div
              key={theme.id}
              className={cn(
                "group relative flex flex-col justify-between rounded-xl border p-3 transition-colors",
                isCurrentlyActive
                  ? "border-primary bg-accent/40 ring-2 ring-primary/30"
                  : isSelectedForMode
                    ? "border-primary/50 bg-card"
                    : "border-border bg-card/60 hover:border-foreground/30"
              )}
            >
              <button
                type="button"
                onClick={() => onSelectTheme(theme)}
                aria-pressed={isCurrentlyActive}
                className="flex w-full items-center gap-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 rounded-lg"
              >
                <ThemeOrb theme={theme} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-sm font-medium text-foreground">
                      {theme.label}
                    </span>
                    {isCurrentlyActive && (
                      <Check className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                    )}
                  </div>
                  <div className="mt-1 flex items-center gap-1.5">
                    <Badge variant="secondary" className="px-1.5 py-0 text-[10px] uppercase">
                      {theme.mode}
                    </Badge>
                    {!theme.builtIn && (
                      <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                        Custom
                      </Badge>
                    )}
                  </div>
                </div>
              </button>

              <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-border/50 pt-2">
                <span className="line-clamp-1 text-[11px] text-muted-foreground">
                  {theme.description}
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-6 w-6"
                    aria-label={`Duplicate ${theme.label} as custom theme`}
                    title="Duplicate as custom theme"
                    onClick={() => onDuplicateTheme(theme)}
                  >
                    <Copy className="h-3 w-3" aria-hidden="true" />
                  </Button>
                  {!theme.builtIn && (
                    <>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6"
                        aria-label={`Edit ${theme.label}`}
                        title="Edit custom theme"
                        onClick={() => onEditTheme(theme)}
                      >
                        <Pencil className="h-3 w-3" aria-hidden="true" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6 text-destructive hover:text-destructive"
                        aria-label={`Delete ${theme.label}`}
                        title="Delete custom theme"
                        onClick={() => onDeleteTheme(theme.id)}
                      >
                        <Trash2 className="h-3 w-3" aria-hidden="true" />
                      </Button>
                    </>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
