"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";

interface PrimaryNavLinksProps {
  isEditor: boolean;
  isAdmin: boolean;
  /** Signed-in users see the protected Library tab; anonymous visitors do not. */
  isSignedIn?: boolean;
}

/**
 * Prefix-aware active match: "/" only matches itself, every other link also
 * matches its sub-routes (so `/library/abc` highlights Library).
 */
export function isNavActive(pathname: string | null | undefined, href: string): boolean {
  if (!pathname) return false;
  return href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(href + "/");
}

export function PrimaryNavLinks({ isEditor, isAdmin, isSignedIn = false }: PrimaryNavLinksProps) {
  const pathname = usePathname();
  const linkClass = (href: string) =>
    cn(
      "rounded-sm px-1 py-0.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
      isNavActive(pathname, href)
        ? "text-foreground underline underline-offset-4"
        : "text-muted-foreground hover:text-foreground"
    );
  const current = (href: string) => (isNavActive(pathname, href) ? "page" : undefined);

  return (
    <nav aria-label="Primary" className="flex items-center gap-4 text-sm font-medium">
      <Link href="/" aria-current={current("/")} className={linkClass("/")}>
        Comparison
      </Link>
      <Link href="/heatmap" aria-current={current("/heatmap")} className={linkClass("/heatmap")}>
        Heatmap
      </Link>
      {isSignedIn && (
        <Link href="/library" aria-current={current("/library")} className={linkClass("/library")}>
          Library
        </Link>
      )}
      {isEditor && (
        <Link href="/triage" aria-current={current("/triage")} className={linkClass("/triage")}>
          Triage
        </Link>
      )}
      {isAdmin && (
        <Link href="/admin" aria-current={current("/admin")} className={linkClass("/admin")}>
          Admin
        </Link>
      )}
    </nav>
  );
}
