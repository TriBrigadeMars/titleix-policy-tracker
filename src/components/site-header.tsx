import Link from "next/link";
import { signOutAction } from "@/app/auth-actions";
import { SettingsLauncher } from "@/components/appearance/settings-launcher";
import { PrimaryNavLinks } from "@/components/primary-nav-links";
import { auth } from "@/lib/auth";
import { isLocalMode } from "@/lib/local-mode";
import { hasRole } from "@/lib/roles";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";

export async function SiteHeader() {
  const session = await auth();
  const isEditor = session?.user?.role ? hasRole(session.user.role, "EDITOR") : false;
  const isAdmin = session?.user?.role ? hasRole(session.user.role, "ADMIN") : false;
  const localMode = isLocalMode();

  return (
    <header className="sticky top-0 z-30 border-b border-border/80 bg-background/90 backdrop-blur-md">
      <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-3 px-4 py-2.5 sm:px-6">
        <div className="flex flex-wrap items-center gap-4 sm:gap-6">
          <Link
            href="/"
            className="inline-flex items-center gap-2.5 rounded-md font-semibold text-base tracking-tight text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
          >
            <span
              aria-hidden="true"
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-primary text-xs font-bold text-primary-foreground shadow-sm"
            >
              T9
            </span>
            <span>Title IX Policy Tracker</span>
          </Link>
          <PrimaryNavLinks isEditor={isEditor} isAdmin={isAdmin} />
        </div>

        <div className="flex items-center gap-2.5">
          {localMode ? (
            // The desktop shell owns the session in local mode: there is one
            // user and no way back in after signing out, so offer neither.
            <div className="flex items-center gap-2">
              {session?.user && (
                <span className="hidden text-xs font-medium text-muted-foreground sm:inline">
                  {session.user.name ?? session.user.email}
                </span>
              )}
              <Badge variant="outline" className="font-medium">
                Local mode
              </Badge>
            </div>
          ) : session?.user ? (
            <div className="flex items-center gap-2">
              <span className="hidden text-xs font-medium text-muted-foreground sm:inline">
                {session.user.name ?? session.user.email}
              </span>
              <Badge variant="outline">{session.user.role}</Badge>
              <form action={signOutAction}>
                <Button type="submit" variant="ghost" size="sm" className="h-8 text-xs">
                  Sign out
                </Button>
              </form>
            </div>
          ) : (
            <Button asChild variant="ghost" size="sm" className="h-8 text-xs">
              <Link href="/sign-in">Sign in</Link>
            </Button>
          )}
          <SettingsLauncher />
        </div>
      </div>
    </header>
  );
}
