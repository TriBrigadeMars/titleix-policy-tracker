import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import type { ZodType } from "zod";

import { formatIssues } from "./validation";

/**
 * Parse and validate a JSON request body against a Zod schema.
 *
 * Returns `{ ok: true, data }` on success, or `{ ok: false, response }` with a
 * 400 Response for malformed JSON (`"Invalid JSON body"`) or schema violations
 * (`{ error: "Invalid request body", issues }`). Routes return the response
 * directly when `ok` is false.
 */
export async function parseValidatedJson<T>(
  request: Request,
  schema: ZodType<T>
): Promise<{ ok: true; data: T } | { ok: false; response: NextResponse }> {
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return {
      ok: false,
      response: NextResponse.json({ error: "Invalid JSON body" }, { status: 400 }),
    };
  }

  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Invalid request body", issues: formatIssues(parsed.error) },
        { status: 400 }
      ),
    };
  }

  return { ok: true, data: parsed.data };
}

/** True when a Prisma error is a foreign key violation (P2003). */
export function isForeignKeyError(
  error: unknown
): error is Prisma.PrismaClientKnownRequestError {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2003"
  );
}

/** Extract and trim the `id` query parameter, or null when absent/blank. */
export function extractRequiredId(request: Request): string | null {
  const id = new URL(request.url).searchParams.get("id")?.trim();
  return id ?? null;
}
