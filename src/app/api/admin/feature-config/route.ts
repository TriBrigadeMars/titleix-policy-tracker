import { NextResponse } from "next/server";
import { requireRole } from "@/lib/auth-guards";
import { parseValidatedJson } from "@/lib/api-helpers";
import {
  computeEffectiveConfig,
  featureConfigPatchSchema,
  getStoredFeatureConfig,
  parseFeatureCeiling,
  updateFeatureConfig,
} from "@/lib/feature-config";

export const dynamic = "force-dynamic";

/** GET /api/admin/feature-config — stored row, env ceiling and effective config. */
export async function GET() {
  const guard = await requireRole("ADMIN");
  if (!guard.ok) return guard.response;

  let stored;
  try {
    stored = await getStoredFeatureConfig();
  } catch (error) {
    // `getFeatureConfig` degrades for pages; the admin panel needs the real
    // row, so surface a sanitized error instead of Prisma internals.
    console.error("[feature-config] read failed:", error);
    return NextResponse.json({ error: "Couldn't read the feature config." }, { status: 500 });
  }
  const ceiling = parseFeatureCeiling();
  return NextResponse.json({
    stored,
    ceiling,
    effective: computeEffectiveConfig(stored, ceiling),
  });
}

/**
 * PATCH /api/admin/feature-config — ADMIN only. Values beyond the env ceiling
 * are stored but stay inactive; the response shows both.
 */
export async function PATCH(request: Request) {
  const guard = await requireRole("ADMIN");
  if (!guard.ok) return guard.response;

  const body = await parseValidatedJson(request, featureConfigPatchSchema);
  if (!body.ok) return body.response;

  let result;
  try {
    result = await updateFeatureConfig(body.data, guard.user.id);
  } catch (error) {
    console.error("[feature-config] update failed:", error);
    return NextResponse.json(
      { error: "Couldn't update the feature config." },
      { status: 500 }
    );
  }
  return NextResponse.json({ stored: result.stored, ceiling: parseFeatureCeiling(), effective: result.effective });
}
