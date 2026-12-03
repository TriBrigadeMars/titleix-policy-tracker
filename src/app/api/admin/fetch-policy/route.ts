import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { z } from "zod";

import { parseValidatedJson } from "@/lib/api-helpers";
import { requireRole } from "@/lib/auth-guards";
import { prisma } from "@/lib/db";
import {
  internalErrorResponse,
  libraryDisabledResponse,
} from "../../documents/_lib/access";
import { normalizePolicyHost, validatePolicyHostname } from "@/lib/vault/fetch-policy";

export const dynamic = "force-dynamic";

const policySelect = {
  id: true,
  host: true,
  allowed: true,
  note: true,
  updatedById: true,
  createdAt: true,
  updatedAt: true,
} as const;

/** GET /api/admin/fetch-policy — every host policy row (ADMIN). */
export async function GET() {
  const guard = await requireRole("ADMIN");
  if (!guard.ok) return guard.response;
  const disabled = await libraryDisabledResponse();
  if (disabled) return disabled;

  try {
    const policies = await prisma.fetchHostPolicy.findMany({
      orderBy: { host: "asc" },
      select: policySelect,
    });
    return NextResponse.json({ policies });
  } catch (error) {
    return internalErrorResponse("admin/fetch-policy/list", error);
  }
}

const upsertSchema = z.object({
  host: z.string().min(1).max(253),
  allowed: z.boolean().default(true),
  note: z.string().trim().max(500).nullable().optional(),
});

/**
 * POST /api/admin/fetch-policy — upsert an exact-host rule (ADMIN). Only
 * public DNS names are accepted: no IP literals, wildcards, ports, or
 * local-only names. Private IP ranges stay blocked by safeFetch regardless.
 */
export async function POST(request: Request) {
  const guard = await requireRole("ADMIN");
  if (!guard.ok) return guard.response;
  const disabled = await libraryDisabledResponse();
  if (disabled) return disabled;

  const body = await parseValidatedJson(request, upsertSchema);
  if (!body.ok) return body.response;

  const host = validatePolicyHostname(body.data.host);
  if (!host) {
    return NextResponse.json(
      {
        error:
          "host must be a public DNS hostname (no scheme, port, path, wildcard, IP address or local-only name)",
      },
      { status: 400 }
    );
  }

  const existing = await prisma.fetchHostPolicy.findUnique({ where: { host }, select: { id: true } });
  const data = {
    create: {
      host,
      allowed: body.data.allowed,
      note: body.data.note ?? null,
      updatedById: guard.user.id,
    },
    update: {
      allowed: body.data.allowed,
      ...(body.data.note !== undefined ? { note: body.data.note } : {}),
      updatedById: guard.user.id,
    },
  };
  try {
    // Two ADMINs upserting the same host concurrently can race on the
    // unique `host`; the loser's create fails with P2002. Retry once — the
    // row now exists, so the upsert takes its update path.
    let policy;
    try {
      policy = await prisma.fetchHostPolicy.upsert({ where: { host }, ...data, select: policySelect });
    } catch (error) {
      if (
        !(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")
      ) {
        throw error;
      }
      policy = await prisma.fetchHostPolicy.upsert({ where: { host }, ...data, select: policySelect });
    }
    return NextResponse.json(policy, { status: existing ? 200 : 201 });
  } catch (error) {
    return internalErrorResponse("admin/fetch-policy/upsert", error);
  }
}

/** DELETE /api/admin/fetch-policy?host=example.gov (or ?id=) — remove a rule (ADMIN). */
export async function DELETE(request: Request) {
  const guard = await requireRole("ADMIN");
  if (!guard.ok) return guard.response;
  const disabled = await libraryDisabledResponse();
  if (disabled) return disabled;

  const params = new URL(request.url).searchParams;
  const id = params.get("id")?.trim();
  const hostParam = params.get("host");
  if (!id && !hostParam) {
    return NextResponse.json({ error: "Provide ?host= or ?id=" }, { status: 400 });
  }

  try {
    const result = await prisma.fetchHostPolicy.deleteMany({
      where: id ? { id } : { host: normalizePolicyHost(hostParam!) },
    });
    if (result.count === 0) {
      return NextResponse.json({ error: "Host policy not found" }, { status: 404 });
    }
    return new NextResponse(null, { status: 204 });
  } catch (error) {
    return internalErrorResponse("admin/fetch-policy/delete", error);
  }
}
