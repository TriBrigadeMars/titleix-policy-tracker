"use client";

import { useState } from "react";
import { ArrowLeft, CheckCircle2, AlertTriangle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  BUILTIN_THEMES,
  contrastRatio,
  deriveThemeTokensFromSeeds,
  wcagRating,
} from "@/lib/appearance/palettes";
import type { ThemeDefinition, ThemeMode, ThemeTokenSet } from "@/lib/appearance/types";

interface ThemeEditorPanelProps {
  initialTheme?: ThemeDefinition | null;
  onSaveTheme: (theme: ThemeDefinition) => void;
  onCancel: () => void;
}

const ADVANCED_COLOR_FIELDS: ReadonlyArray<{
  key: keyof ThemeTokenSet;
  label: string;
}> = [
  { key: "background", label: "Canvas Background" },
  { key: "foreground", label: "Primary Text" },
  { key: "card", label: "Card Surface" },
  { key: "popover", label: "Menu / Dialog Surface" },
  { key: "primary", label: "Primary Accent" },
  { key: "primaryForeground", label: "Primary Accent Text" },
  { key: "muted", label: "Muted Surface" },
  { key: "mutedForeground", label: "Muted Text" },
  { key: "border", label: "Borders" },
  { key: "ring", label: "Focus Ring" },
];

export function ThemeEditorPanel({
  initialTheme,
  onSaveTheme,
  onCancel,
}: ThemeEditorPanelProps) {
  const baseDefault = BUILTIN_THEMES[0];
  const seedSource = initialTheme ?? baseDefault;

  const [name, setName] = useState(
    initialTheme && !initialTheme.builtIn
      ? initialTheme.label
      : initialTheme
        ? `${initialTheme.label} Copy`
        : "My Custom Theme"
  );
  const [mode, setMode] = useState<ThemeMode>(seedSource.mode);
  const [tokens, setTokens] = useState<ThemeTokenSet>({ ...seedSource.tokens });
  const [showAdvanced, setShowAdvanced] = useState(false);

  const textBgRatio = contrastRatio(tokens.foreground, tokens.background);
  const primaryRatio = contrastRatio(tokens.primaryForeground, tokens.primary);
  const textRating = wcagRating(textBgRatio);
  const primaryRating = wcagRating(primaryRatio);

  function handleSeedUpdate(
    field: "background" | "card" | "primary" | "foreground",
    hex: string
  ) {
    const next = deriveThemeTokensFromSeeds({
      mode,
      background: field === "background" ? hex : tokens.background,
      surface: field === "card" ? hex : tokens.card,
      primary: field === "primary" ? hex : tokens.primary,
      foreground: field === "foreground" ? hex : tokens.foreground,
    });
    setTokens(next);
  }

  function handleModeSwitch(nextMode: ThemeMode) {
    setMode(nextMode);
    if (nextMode === "light" && contrastRatio("#202020", tokens.background) < 4.5) {
      setTokens(
        deriveThemeTokensFromSeeds({
          mode: "light",
          background: "#FFFFFF",
          surface: "#FAFAFD",
          primary: tokens.primary,
          foreground: "#202020",
        })
      );
    } else if (nextMode === "dark" && contrastRatio("#D8DADB", tokens.background) < 4.5) {
      setTokens(
        deriveThemeTokensFromSeeds({
          mode: "dark",
          background: "#121314",
          surface: "#191A1B",
          primary: tokens.primary,
          foreground: "#D8DADB",
        })
      );
    }
  }

  function handleSave() {
    const cleanName = name.trim() || "Custom Theme";
    const id =
      initialTheme && !initialTheme.builtIn
        ? initialTheme.id
        : `custom-${cleanName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${Date.now().toString(36)}`;
    onSaveTheme({
      id,
      label: cleanName,
      description: `User-created ${mode} theme`,
      mode,
      builtIn: false,
      tokens,
    });
  }

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between gap-3">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel} className="gap-1.5">
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          Back to themes
        </Button>
        <div className="flex items-center gap-2">
          <Badge
            variant={textRating === "Fail" ? "destructive" : "secondary"}
            className="gap-1 font-mono text-xs"
          >
            {textRating === "Fail" ? (
              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
            ) : (
              <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
            )}
            Text {textBgRatio.toFixed(1)}:1 ({textRating})
          </Badge>
          <Badge
            variant={primaryRating === "Fail" ? "destructive" : "secondary"}
            className="font-mono text-xs"
          >
            Button {primaryRatio.toFixed(1)}:1 ({primaryRating})
          </Badge>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="custom-theme-name">Theme name</Label>
          <Input
            id="custom-theme-name"
            value={name}
            maxLength={60}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Federal Navy"
          />
        </div>

        <div className="space-y-1.5">
          <span className="block text-sm font-medium">Base appearance</span>
          <div className="flex gap-2" role="group" aria-label="Theme base appearance">
            <Button
              type="button"
              size="sm"
              variant={mode === "light" ? "default" : "outline"}
              aria-pressed={mode === "light"}
              onClick={() => handleModeSwitch("light")}
              className="flex-1"
            >
              Light
            </Button>
            <Button
              type="button"
              size="sm"
              variant={mode === "dark" ? "default" : "outline"}
              aria-pressed={mode === "dark"}
              onClick={() => handleModeSwitch("dark")}
              className="flex-1"
            >
              Dark
            </Button>
          </div>
        </div>
      </div>

      {/* Live Mini Preview */}
      <div
        className="rounded-xl border p-4"
        style={{
          backgroundColor: tokens.background,
          color: tokens.foreground,
          borderColor: tokens.border,
        }}
      >
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3"
          style={{
            backgroundColor: tokens.card,
            color: tokens.cardForeground,
            borderColor: tokens.border,
          }}
        >
          <div className="space-y-0.5">
            <div className="text-sm font-semibold">{name || "Custom Theme"} Preview</div>
            <div className="text-xs" style={{ color: tokens.mutedForeground }}>
              Comparison matrix and policy summaries will adopt these colors.
            </div>
          </div>
          <span
            className="rounded-md px-3 py-1.5 text-xs font-medium"
            style={{
              backgroundColor: tokens.primary,
              color: tokens.primaryForeground,
            }}
          >
            Primary Action
          </span>
        </div>
      </div>

      {/* Simple Seed Color Pickers */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {(
          [
            ["background", "Background"],
            ["card", "Surface"],
            ["primary", "Accent"],
            ["foreground", "Text"],
          ] as const
        ).map(([key, label]) => (
          <label
            key={key}
            className="flex items-center justify-between gap-2 rounded-lg border bg-card/60 px-3 py-2 text-xs font-medium"
          >
            <span>{label}</span>
            <input
              type="color"
              aria-label={`${label} color`}
              value={tokens[key]}
              onChange={(e) => handleSeedUpdate(key, e.target.value.toUpperCase())}
              className="h-7 w-9 cursor-pointer rounded border border-border bg-transparent p-0.5"
            />
          </label>
        ))}
      </div>

      <div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => setShowAdvanced((prev) => !prev)}
        >
          {showAdvanced ? "Hide individual token overrides" : "Customize individual tokens"}
        </Button>

        {showAdvanced && (
          <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
            {ADVANCED_COLOR_FIELDS.map(({ key, label }) => (
              <label
                key={key}
                className="flex items-center justify-between rounded-lg border bg-card/50 px-3 py-2 text-xs"
              >
                <span className="font-medium text-foreground">{label}</span>
                <div className="flex items-center gap-2">
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {tokens[key]}
                  </span>
                  <input
                    type="color"
                    aria-label={`${label} hex color`}
                    value={tokens[key]}
                    onChange={(e) =>
                      setTokens((prev) => ({
                        ...prev,
                        [key]: e.target.value.toUpperCase(),
                      }))
                    }
                    className="h-6 w-8 cursor-pointer rounded border border-border bg-transparent p-0.5"
                  />
                </div>
              </label>
            ))}
          </div>
        )}
      </div>

      <div className="flex justify-end gap-2 border-t pt-3">
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="button" onClick={handleSave}>
          Save &amp; Apply Theme
        </Button>
      </div>
    </div>
  );
}
