"use client";

import { SlidersHorizontal } from "lucide-react";
import { useAppearance } from "@/components/appearance/appearance-provider";
import { Button } from "@/components/ui/button";

export function SettingsLauncher() {
  const { openSettings, isOpen, isAtLaunchDefaults } = useAppearance();

  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      onClick={openSettings}
      aria-label="Open appearance and display settings"
      aria-haspopup="dialog"
      aria-expanded={isOpen}
      title="Appearance & display settings (Ctrl+,)"
      className="relative h-8 gap-1.5 rounded-lg border border-border/70 bg-card/60 px-2.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
    >
      <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
      <span className="hidden sm:inline">Appearance</span>
      {!isAtLaunchDefaults && (
        <span
          aria-hidden="true"
          className="h-1.5 w-1.5 rounded-full bg-primary"
        />
      )}
    </Button>
  );
}
