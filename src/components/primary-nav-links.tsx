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
      "rounded-sm px-1 py-0.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
      active
        ? "text-foreground underline underline-offset-4"
        : "text-muted-foreground hover:text-foreground"
    );
  };

  return (
    <nav aria-label="Primary" className="flex items-center gap-4 text-sm font-medium">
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
