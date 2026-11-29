"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import Link from "next/link";
import { LinkProvider } from "@astryxdesign/core/Link";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { applyAppearanceToDocument, resolveColorSchemeMode } from "@/lib/appearance/apply";
import {
  loadInstalledComputerFonts,
  requestBrowserLocalFonts,
  type LocalFontLoadStatus,
} from "@/lib/appearance/fonts";
import {
  APPEARANCE_STORAGE_KEY,
  areAppearanceSettingsEqual,
  DEFAULT_APPEARANCE_SETTINGS,
  normalizeAppearanceSettings,
  type AppearanceSettings,
  type ThemeDefinition,
  type ThemeMode,
} from "@/lib/appearance/types";

interface AppearanceContextValue {
  savedSettings: AppearanceSettings;
  draftSettings: AppearanceSettings;
  resolvedMode: ThemeMode;
  systemPrefersDark: boolean;
  isOpen: boolean;
  hasUnsavedChanges: boolean;
  isAtLaunchDefaults: boolean;
  installedFonts: string[];
  fontLoadStatus: LocalFontLoadStatus;
  openSettings: () => void;
  closeSettings: () => void;
  updateDraft: (patch: Partial<AppearanceSettings>) => void;
  savePreferences: () => void;
  discardChanges: () => void;
  revertToDefaults: () => void;
  upsertCustomTheme: (theme: ThemeDefinition) => void;
  deleteCustomTheme: (themeId: string) => void;
  triggerBrowserFontAccess: () => Promise<void>;
}

const AppearanceContext = createContext<AppearanceContextValue | null>(null);

function readStoredAppearance(): AppearanceSettings {
  if (typeof window === "undefined") {
    return DEFAULT_APPEARANCE_SETTINGS;
  }
  try {
    const raw = window.localStorage.getItem(APPEARANCE_STORAGE_KEY);
    if (!raw) return DEFAULT_APPEARANCE_SETTINGS;
    return normalizeAppearanceSettings(JSON.parse(raw));
  } catch {
    return DEFAULT_APPEARANCE_SETTINGS;
  }
}

function persistAppearance(settings: AppearanceSettings): void {
  if (typeof window === "undefined") return;
  const serialized = JSON.stringify(settings);
  try {
    window.localStorage.setItem(APPEARANCE_STORAGE_KEY, serialized);
  } catch {
    // Ignore storage quota errors
  }
  if (typeof window.titleIXDesktop?.saveAppearanceSettings === "function") {
    void window.titleIXDesktop.saveAppearanceSettings(serialized);
  }
}

export function AppearanceProvider({ children }: { children: ReactNode }) {
  const [savedSettings, setSavedSettings] = useState<AppearanceSettings>(
    DEFAULT_APPEARANCE_SETTINGS
  );
  const [draftSettings, setDraftSettings] = useState<AppearanceSettings>(
    DEFAULT_APPEARANCE_SETTINGS
  );
  const [isOpen, setIsOpen] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  const [systemPrefersDark, setSystemPrefersDark] = useState(false);
  const [installedFonts, setInstalledFonts] = useState<string[]>([]);
  const [fontLoadStatus, setFontLoadStatus] = useState<LocalFontLoadStatus>("idle");
  const [announcement, setAnnouncement] = useState("");

  // Initial client hydration from localStorage + Electron IPC
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    setSystemPrefersDark(media.matches);

    const initial = readStoredAppearance();
    setSavedSettings(initial);
    setDraftSettings(initial);
    setHydrated(true);

    const onMediaChange = (event: MediaQueryListEvent) => {
      setSystemPrefersDark(event.matches);
    };
    media.addEventListener("change", onMediaChange);

    if (typeof window.titleIXDesktop?.loadAppearanceSettings === "function") {
      void window.titleIXDesktop.loadAppearanceSettings().then((raw) => {
        if (!raw) return;
        try {
          const fromDesktop = normalizeAppearanceSettings(JSON.parse(raw));
          setSavedSettings(fromDesktop);
          setDraftSettings(fromDesktop);
          window.localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(fromDesktop));
        } catch {
          // Ignore malformed desktop settings file
        }
      });
    }

    return () => {
      media.removeEventListener("change", onMediaChange);
    };
  }, []);

  // Load installed computer fonts when available without prompting (Electron)
  useEffect(() => {
    if (!hydrated) return;
    void loadInstalledComputerFonts().then((res) => {
      setFontLoadStatus(res.status);
      if (res.families.length > 0) {
        setInstalledFonts(res.families);
      }
    });
  }, [hydrated]);

  // Apply live draft while modal is open, saved settings otherwise
  const activeSettings = isOpen ? draftSettings : savedSettings;
  useEffect(() => {
    if (!hydrated) return;
    applyAppearanceToDocument(document.documentElement, activeSettings, systemPrefersDark);
  }, [activeSettings, hydrated, systemPrefersDark]);

  // Global Ctrl+, / Cmd+, shortcut to toggle Settings modal
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key === ",") {
        event.preventDefault();
        setIsOpen((prev) => {
          if (!prev) {
            setDraftSettings(savedSettings);
          }
          return !prev;
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [savedSettings]);

  const openSettings = useCallback(() => {
    setDraftSettings(savedSettings);
    setIsOpen(true);
  }, [savedSettings]);

  const closeSettings = useCallback(() => {
    setDraftSettings(savedSettings);
    setIsOpen(false);
  }, [savedSettings]);

  const updateDraft = useCallback((patch: Partial<AppearanceSettings>) => {
    setDraftSettings((prev) => normalizeAppearanceSettings({ ...prev, ...patch }));
  }, []);

  const savePreferences = useCallback(() => {
    const normalized = normalizeAppearanceSettings(draftSettings);
    setSavedSettings(normalized);
    setDraftSettings(normalized);
    persistAppearance(normalized);
    setIsOpen(false);
    setAnnouncement("Appearance preferences saved.");
  }, [draftSettings]);

  const discardChanges = useCallback(() => {
    setDraftSettings(savedSettings);
    setIsOpen(false);
    setAnnouncement("Unsaved appearance changes discarded.");
  }, [savedSettings]);

  const revertToDefaults = useCallback(() => {
    const defaults: AppearanceSettings = {
      ...DEFAULT_APPEARANCE_SETTINGS,
      customThemes: [],
    };
    setSavedSettings(defaults);
    setDraftSettings(defaults);
    persistAppearance(defaults);
    setAnnouncement("Appearance settings reverted to launch defaults.");
  }, []);

  const upsertCustomTheme = useCallback((theme: ThemeDefinition) => {
    setDraftSettings((prev) => {
      const exists = prev.customThemes.some((t) => t.id === theme.id);
      const nextCustomThemes = exists
        ? prev.customThemes.map((t) => (t.id === theme.id ? theme : t))
        : [...prev.customThemes, theme];
      return normalizeAppearanceSettings({
        ...prev,
        customThemes: nextCustomThemes,
        colorScheme: theme.mode,
        ...(theme.mode === "dark" ? { darkThemeId: theme.id } : { lightThemeId: theme.id }),
      });
    });
  }, []);

  const deleteCustomTheme = useCallback((themeId: string) => {
    setDraftSettings((prev) => {
      const nextCustomThemes = prev.customThemes.filter((t) => t.id !== themeId);
      return normalizeAppearanceSettings({
        ...prev,
        customThemes: nextCustomThemes,
        lightThemeId:
          prev.lightThemeId === themeId
            ? DEFAULT_APPEARANCE_SETTINGS.lightThemeId
            : prev.lightThemeId,
        darkThemeId:
          prev.darkThemeId === themeId
            ? DEFAULT_APPEARANCE_SETTINGS.darkThemeId
            : prev.darkThemeId,
      });
    });
  }, []);

  const triggerBrowserFontAccess = useCallback(async () => {
    const res = await requestBrowserLocalFonts();
    setFontLoadStatus(res.status);
    if (res.families.length > 0) {
      setInstalledFonts(res.families);
    }
  }, []);

  const resolvedMode = resolveColorSchemeMode(activeSettings.colorScheme, systemPrefersDark);
  const hasUnsavedChanges = useMemo(
    () => !areAppearanceSettingsEqual(draftSettings, savedSettings),
    [draftSettings, savedSettings]
  );
  const isAtLaunchDefaults = useMemo(
    () =>
      areAppearanceSettingsEqual(draftSettings, DEFAULT_APPEARANCE_SETTINGS) &&
      areAppearanceSettingsEqual(savedSettings, DEFAULT_APPEARANCE_SETTINGS),
    [draftSettings, savedSettings]
  );

  const value = useMemo<AppearanceContextValue>(
    () => ({
      savedSettings,
      draftSettings,
      resolvedMode,
      systemPrefersDark,
      isOpen,
      hasUnsavedChanges,
      isAtLaunchDefaults,
      installedFonts,
      fontLoadStatus,
      openSettings,
      closeSettings,
      updateDraft,
      savePreferences,
      discardChanges,
      revertToDefaults,
      upsertCustomTheme,
      deleteCustomTheme,
      triggerBrowserFontAccess,
    }),
    [
      savedSettings,
      draftSettings,
      resolvedMode,
      systemPrefersDark,
      isOpen,
      hasUnsavedChanges,
      isAtLaunchDefaults,
      installedFonts,
      fontLoadStatus,
      openSettings,
      closeSettings,
      updateDraft,
      savePreferences,
      discardChanges,
      revertToDefaults,
      upsertCustomTheme,
      deleteCustomTheme,
      triggerBrowserFontAccess,
    ]
  );

  return (
    <AppearanceContext.Provider value={value}>
      <Theme theme={neutralTheme} mode={resolvedMode}>
        <LinkProvider component={Link}>
          {children}
          <div className="sr-only" aria-live="polite" aria-atomic="true">
            {announcement}
          </div>
        </LinkProvider>
      </Theme>
    </AppearanceContext.Provider>
  );
}

export function useAppearance(): AppearanceContextValue {
  const ctx = useContext(AppearanceContext);
  if (!ctx) {
    throw new Error("useAppearance must be used inside AppearanceProvider");
  }
  return ctx;
}
