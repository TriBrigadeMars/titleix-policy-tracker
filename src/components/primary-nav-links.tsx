"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";

interface PrimaryNavLinksProps {
  isEditor: boolean;
  isAdmin: boolean;
}

export function PrimaryNavLinks({ isEditor, isAdmin }: PrimaryNavLinksProps) {
  const pathname = usePathname();
  const linkClass = (href: string) => {
    const active = pathname === href;
    return cn(
      "rounded-md px-3 py-1.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1",
      active
        ? "bg-card text-foreground shadow-sm"
        : "text-muted-foreground hover:text-foreground hover:bg-background/50"
    );
  };

  return (
    <nav
      aria-label="Primary"
      className="inline-flex items-center gap-1 rounded-lg border border-border/60 bg-muted/60 p-1"
    >
      <Link href="/" aria-current={pathname === "/" ? "page" : undefined} className={linkClass("/")}>
        Comparison
      </Link>
      <Link
        href="/heatmap"
        aria-current={pathname === "/heatmap" ? "page" : undefined}
        className={linkClass("/heatmap")}
      >
        Heatmap
      </Link>
      {isEditor && (
        <Link
          href="/triage"
          aria-current={pathname === "/triage" ? "page" : undefined}
          className={linkClass("/triage")}
        >
          Triage
        </Link>
      )}
      {isAdmin && (
        <Link
          href="/admin"
          aria-current={pathname === "/admin" ? "page" : undefined}
          className={linkClass("/admin")}
        >
          Admin
        </Link>
      )}
    </nav>
  );
}
