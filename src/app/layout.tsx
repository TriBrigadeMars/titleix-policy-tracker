import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { AppearanceProvider } from "@/components/appearance/appearance-provider";
import { SettingsLauncher } from "@/components/appearance/settings-launcher";
import { SettingsModal } from "@/components/appearance/settings-modal";
import { SiteHeader } from "@/components/site-header";
import { buildBootInitScript } from "@/lib/appearance/apply";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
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
    <html lang="en" suppressHydrationWarning>
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html: buildBootInitScript(),
          }}
        />
      </head>
      <body className={`${geistSans.variable} ${geistMono.variable} antialiased`}>
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-primary focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-foreground focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2"
        >
          Skip to main content
        </a>
        <AppearanceProvider>
          <SiteHeader />
          {children}
          <SettingsLauncher />
          <SettingsModal />
        </AppearanceProvider>
      </body>
    </html>
  );
}
