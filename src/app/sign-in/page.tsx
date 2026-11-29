import type { Metadata } from "next";
import { redirect } from "next/navigation";

export const metadata: Metadata = {
  title: "Sign In",
};
import { signInWithGoogle } from "@/app/auth-actions";
import { auth } from "@/lib/auth";
import { isLocalMode } from "@/lib/local-mode";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

const ERROR_MESSAGES: Record<string, string> = {
  AccessDenied: "That account is not permitted to sign in.",
  Configuration: "Sign-in is misconfigured. Contact an administrator.",
  Verification: "That sign-in link has expired. Please try again.",
};

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  // The desktop shell already provides the session, and Google sign-in
  // cannot work in local mode.
  if (isLocalMode()) {
    redirect("/");
  }

  const session = await auth();
  if (session?.user) {
    redirect("/");
  }

  const { error } = await searchParams;

  return (
    <main id="main-content" tabIndex={-1} className="flex min-h-[calc(100vh-4rem)] items-center justify-center p-4 pb-16">
      <Card className="w-full max-w-md shadow-sm">
        <CardHeader className="space-y-2">
          <CardTitle>
            <h1 className="text-2xl font-semibold tracking-tight">Sign in</h1>
          </CardTitle>
          <CardDescription className="leading-relaxed">
            Title IX Policy Tracker requires an account to view tracking data.
            Sign in with your Google account to continue.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {error && (
            <p
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
            >
              {ERROR_MESSAGES[error] ?? "Sign-in failed. Please try again."}
            </p>
          )}

          <form action={signInWithGoogle}>
            <Button type="submit" className="w-full">
              Continue with Google
            </Button>
          </form>

          <p className="text-xs text-muted-foreground">
            New accounts start with read-only access. Editor and admin roles are
            granted by an administrator.
          </p>
        </CardContent>
      </Card>
    </main>
  );
}