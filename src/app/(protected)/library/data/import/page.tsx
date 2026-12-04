import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { DataImportWizard } from "@/components/data-import-wizard";
import type { LibraryRole } from "@/components/library-shell";
import { auth } from "@/lib/auth";
import { getFeatureConfig } from "@/lib/feature-config";
import { hasRole, isUserRole } from "@/lib/roles";

/**
 * `/library/data/import` lives under `(protected)` so it is never public: the
 * layout redirects anonymous visitors, and this page re-checks the session
 * before rendering anything that can start an import.
 *
 * The custom-imports feature flag is evaluated on the server. When it is off
 * the page explains why instead of mounting the wizard (which would only fail
 * every request).
 */

export const metadata: Metadata = {
  title: "Pipe In Data",
};

export const dynamic = "force-dynamic";

function ImportsDisabledNotice({ isAdmin }: { isAdmin: boolean }) {
  return (
    <div className="container mx-auto px-4 py-10">
      <div role="status" className="mx-auto max-w-xl space-y-2 rounded-md border p-6">
        <h1 className="text-xl font-semibold">Custom data imports are turned off</h1>
        <p className="text-sm text-muted-foreground">
          This deployment has not enabled the custom imports module. An administrator can turn it
          on in the feature settings (it must also be allowed by the deployment&apos;s{" "}
          <code>TITLEIX_MODULES</code> setting, if one is set).
        </p>
        {isAdmin && (
          <p className="text-sm">
            <Link href="/admin" className="underline underline-offset-4">
              Open admin settings
            </Link>
          </p>
        )}
      </div>
    </div>
  );
}

export default async function DataImportPage() {
  const session = await auth();
  const user = session?.user;
  if (!user?.id) redirect("/sign-in");

  const role: LibraryRole = isUserRole(user.role) ? user.role : "READER";
  const features = await getFeatureConfig();

  if (!features.customImportsEnabled) {
    return <ImportsDisabledNotice isAdmin={hasRole(role, "ADMIN")} />;
  }

  return (
    <div className="container mx-auto px-4 py-6">
      <DataImportWizard userRole={role} />
    </div>
  );
}
