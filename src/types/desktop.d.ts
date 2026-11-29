export {};

declare global {
  interface Window {
    titleIXDesktop?: {
      readonly platform: string;
      readonly version: string;
      readonly listSystemFonts?: () => Promise<string[]>;
      readonly loadAppearanceSettings?: () => Promise<string | null>;
      readonly saveAppearanceSettings?: (rawJson: string) => Promise<boolean>;
    };
  }
}
