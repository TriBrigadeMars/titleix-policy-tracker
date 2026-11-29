"use client";

import { Settings } from "lucide-react";
import { useAppearance } from "@/components/appearance/appearance-provider";
import { Button } from "@/components/ui/button";

export function SettingsLauncher() {
  const { openSettings, isOpen, isAtLaunchDefaults } = useAppearance();

  return (
    <div className="fixed bottom-5 right-5 z-40">
      <Button
        type="button"
        variant="outline"
        size="icon"
        onClick={openSettings}
        aria-label="Open appearance and display settings"
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        title="Appearance & display settings (Ctrl+,)"
        className="relative h-11 w-11 rounded-xl border bg-card/95 text-foreground shadow-lg backdrop-blur-sm transition-transform hover:scale-105 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 motion-reduce:transition-none motion-reduce:hover:scale-100"
      >
        <Settings className="h-5 w-5" aria-hidden="true" />
        {!isAtLaunchDefaults && (
          <span
            aria-hidden="true"
            className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-primary"
          />
        )}
      </Button>
    </div>
  );
}
