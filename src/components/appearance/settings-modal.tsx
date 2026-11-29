"use client";

import { useState } from "react";
import { Palette, RotateCcw, SlidersHorizontal, Type } from "lucide-react";
import { useAppearance } from "@/components/appearance/appearance-provider";
import { ColorSchemeSelector } from "@/components/appearance/color-scheme-selector";
import { FontDropdown } from "@/components/appearance/font-dropdown";
import { InterfaceSliders } from "@/components/appearance/interface-sliders";
import { ThemeEditorPanel } from "@/components/appearance/theme-editor-panel";
import { ThemeLibrary } from "@/components/appearance/theme-library";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import type { ThemeDefinition } from "@/lib/appearance/types";
import { cn } from "@/lib/utils";

type SettingsSectionId = "appearance" | "typography" | "themes";

const NAV_ITEMS: ReadonlyArray<{
  id: SettingsSectionId;
  label: string;
  icon: typeof Palette;
}> = [
  { id: "appearance", label: "Appearance", icon: SlidersHorizontal },
  { id: "typography", label: "Typography", icon: Type },
  { id: "themes", label: "Theme Studio", icon: Palette },
];

export function SettingsModal() {
  const {
    isOpen,
    draftSettings,
    resolvedMode,
    hasUnsavedChanges,
    isAtLaunchDefaults,
    installedFonts,
    fontLoadStatus,
    closeSettings,
    updateDraft,
    savePreferences,
    discardChanges,
    revertToDefaults,
    upsertCustomTheme,
    deleteCustomTheme,
    triggerBrowserFontAccess,
  } = useAppearance();

  const [activeSection, setActiveSection] = useState<SettingsSectionId>("appearance");
  const [editingTheme, setEditingTheme] = useState<ThemeDefinition | null>(null);
  const [isCreatingTheme, setIsCreatingTheme] = useState(false);

  const activeNav = NAV_ITEMS.find((item) => item.id === activeSection) ?? NAV_ITEMS[0];

  function handleSelectTheme(theme: ThemeDefinition) {
    updateDraft({
      colorScheme: theme.mode,
      ...(theme.mode === "dark"
        ? { darkThemeId: theme.id }
        : { lightThemeId: theme.id }),
    });
  }

  function handleOpenCreator(seed?: ThemeDefinition) {
    setEditingTheme(seed ?? null);
    setIsCreatingTheme(true);
    setActiveSection("themes");
  }

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          setIsCreatingTheme(false);
          setEditingTheme(null);
          closeSettings();
        }
      }}
    >
      <DialogContent className="flex h-[min(86vh,720px)] w-[calc(100vw-2rem)] max-w-4xl flex-col gap-0 overflow-hidden p-0">
        <DialogTitle className="sr-only">Application Settings</DialogTitle>
        <DialogDescription className="sr-only">
          Customize color scheme, theme presets, interface contrast, menu opacity, and fonts.
        </DialogDescription>

        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          {/* Isolated Left Sidebar Rail */}
          <aside
            aria-label="Settings categories"
            className="flex shrink-0 flex-row gap-1 border-b bg-muted/40 p-2 md:w-52 md:flex-col md:border-b-0 md:border-r md:p-3"
          >
            <div className="hidden px-2.5 py-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground md:block">
              Settings
            </div>
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const selected = activeSection === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setActiveSection(item.id);
                    if (item.id !== "themes") {
                      setIsCreatingTheme(false);
                      setEditingTheme(null);
                    }
                  }}
                  aria-current={selected ? "page" : undefined}
                  className={cn(
                    "flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    selected
                      ? "bg-accent text-accent-foreground"
                      : "text-muted-foreground hover:bg-muted hover:text-foreground"
                  )}
                >
                  <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </aside>

          {/* Right Settings Content Pane */}
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex items-center justify-between border-b px-6 py-4 pr-14">
              <div className="flex items-center gap-2 text-sm">
                <span className="text-muted-foreground">Settings</span>
                <span aria-hidden="true" className="text-muted-foreground">/</span>
                <h2 className="font-semibold text-foreground">{activeNav.label}</h2>
              </div>
              {hasUnsavedChanges && (
                <Badge variant="secondary" className="text-xs">
                  Unsaved preview
                </Badge>
              )}
            </div>

            <div className="flex-1 space-y-6 overflow-y-auto p-6">
              {activeSection === "appearance" && (
                <>
                  <section aria-labelledby="color-scheme-heading" className="space-y-3">
                    <div>
                      <h3 id="color-scheme-heading" className="text-sm font-semibold text-foreground">
                        Color scheme
                      </h3>
                      <p className="text-xs text-muted-foreground">
                        Choose light, dark, or match your operating system preference.
                      </p>
                    </div>
                    <ColorSchemeSelector
                      value={draftSettings.colorScheme}
                      onChange={(colorScheme) => updateDraft({ colorScheme })}
                    />
                  </section>

                  <section aria-label="Theme presets">
                    <ThemeLibrary
                      activeLightThemeId={draftSettings.lightThemeId}
                      activeDarkThemeId={draftSettings.darkThemeId}
                      resolvedMode={resolvedMode}
                      customThemes={draftSettings.customThemes}
                      onSelectTheme={handleSelectTheme}
                      onCreateTheme={() => handleOpenCreator()}
                      onEditTheme={(theme) => handleOpenCreator(theme)}
                      onDuplicateTheme={(theme) => handleOpenCreator(theme)}
                      onDeleteTheme={deleteCustomTheme}
                    />
                  </section>

                  <section aria-labelledby="interface-heading" className="space-y-3">
                    <div>
                      <h3 id="interface-heading" className="text-sm font-semibold text-foreground">
                        Interface
                      </h3>
                      <p className="text-xs text-muted-foreground">
                        Fine-tune border/text contrast and floating menu translucency.
                      </p>
                    </div>
                    <InterfaceSliders
                      contrast={draftSettings.contrast}
                      menuOpacity={draftSettings.menuOpacity}
                      onContrastChange={(contrast) => updateDraft({ contrast })}
                      onMenuOpacityChange={(menuOpacity) => updateDraft({ menuOpacity })}
                    />
                  </section>
                </>
              )}

              {activeSection === "typography" && (
                <section aria-labelledby="typography-heading" className="space-y-4">
                  <div>
                    <h3 id="typography-heading" className="text-sm font-semibold text-foreground">
                      Typography
                    </h3>
                    <p className="text-xs text-muted-foreground">
                      Launches using your computer&apos;s system font. Override UI chrome and paragraph reading fonts independently.
                    </p>
                  </div>

                  <div className="space-y-3">
                    <FontDropdown
                      id="app-default-font-select"
                      label="App default font"
                      description="Applied to navigation, headings, tables, buttons, and interface labels."
                      value={draftSettings.appFont}
                      defaultLabel="System Default (OS Font)"
                      installedFonts={installedFonts}
                      fontLoadStatus={fontLoadStatus}
                      onRequestLocalFonts={triggerBrowserFontAccess}
                      onChange={(appFont) => updateDraft({ appFont })}
                    />

                    <FontDropdown
                      id="paragraph-font-select"
                      label="Paragraph text font"
                      description="Applied to policy summaries, editor comparison notes, and body paragraphs."
                      value={draftSettings.paragraphFont}
                      defaultLabel="Match App Default"
                      installedFonts={installedFonts}
                      fontLoadStatus={fontLoadStatus}
                      onRequestLocalFonts={triggerBrowserFontAccess}
                      onChange={(paragraphFont) => updateDraft({ paragraphFont })}
                    />
                  </div>

                  <div className="rounded-xl border bg-card p-4 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        Live Typography Preview
                      </span>
                      <Badge variant="outline">HB 1042</Badge>
                    </div>
                    <div className="text-base font-semibold text-foreground">
                      Title IX Athletics &amp; Grievance Procedures Summary
                    </div>
                    <p className="paragraph-text text-sm leading-relaxed text-muted-foreground">
                      Establishes standardized notice, hearing, and appeal requirements for public
                      higher-education institutions receiving state appropriations.
                    </p>
                  </div>
                </section>
              )}

              {activeSection === "themes" && (
                <section aria-label="Theme Studio">
                  {isCreatingTheme ? (
                    <ThemeEditorPanel
                      initialTheme={editingTheme}
                      onSaveTheme={(theme) => {
                        upsertCustomTheme(theme);
                        setIsCreatingTheme(false);
                        setEditingTheme(null);
                      }}
                      onCancel={() => {
                        setIsCreatingTheme(false);
                        setEditingTheme(null);
                      }}
                    />
                  ) : (
                    <ThemeLibrary
                      activeLightThemeId={draftSettings.lightThemeId}
                      activeDarkThemeId={draftSettings.darkThemeId}
                      resolvedMode={resolvedMode}
                      customThemes={draftSettings.customThemes}
                      onSelectTheme={handleSelectTheme}
                      onCreateTheme={() => handleOpenCreator()}
                      onEditTheme={(theme) => handleOpenCreator(theme)}
                      onDuplicateTheme={(theme) => handleOpenCreator(theme)}
                      onDeleteTheme={deleteCustomTheme}
                    />
                  )}
                </section>
              )}
            </div>

            {/* Sticky Save / Revert Footer */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t bg-card/80 px-6 py-3.5">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={isAtLaunchDefaults}
                onClick={revertToDefaults}
                className="gap-1.5 text-muted-foreground hover:text-foreground"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                Revert to Defaults
              </Button>

              <div className="flex items-center gap-2">
                <Button type="button" variant="outline" size="sm" onClick={discardChanges}>
                  Cancel
                </Button>
                <Button type="button" size="sm" onClick={savePreferences}>
                  Save Preferences
                </Button>
              </div>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
