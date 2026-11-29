import type { Metadata } from "next";
import localFont from "next/font/local";
import { AppearanceProvider } from "@/components/appearance/appearance-provider";
import { SettingsModal } from "@/components/appearance/settings-modal";
import { SiteHeader } from "@/components/site-header";
import { buildBootInitScript } from "@/lib/appearance/apply";
import "./globals.css";

const googleSans = localFont({
  src: "./fonts/GoogleSans-Latin.woff2",
  weight: "400 700",
  variable: "--font-google-sans",
  display: "swap",
});

const googleSansCode = localFont({
  src: "./fonts/GoogleSansCode-Latin.woff2",
  weight: "400 600",
  variable: "--font-google-sans-code",
  display: "swap",
});

export const metadata: Metadata = {
  title: {
    default: "Title IX Policy Tracker",
    template: "%s — Title IX Policy Tracker",
  },
  description: "Track proposed and passed laws impacting Title IX across the United States.",
  openGraph: {
    title: "Title IX Policy Tracker",
    description: "Track proposed and passed laws impacting Title IX across the United States.",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      data-astryx-theme="neutral"
      className={`${googleSans.variable} ${googleSansCode.variable}`}
      suppressHydrationWarning
    >
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html: buildBootInitScript(),
          }}
        />
      </head>
      <body className="antialiased">
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-primary focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-foreground focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2"
        >
          Skip to main content
        </a>
        <AppearanceProvider>
          <SiteHeader />
          {children}
          <SettingsModal />
        </AppearanceProvider>
      </body>
    </html>
  );
}
