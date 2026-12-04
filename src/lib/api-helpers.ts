import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import type { ZodType } from "zod";

import { isSafeFetchError } from "./net/safe-fetch";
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

/** Parse a base-10 integer query parameter and clamp it into `[min, max]`. */
export function clampInt(
  raw: string | null,
  fallback: number,
  min: number,
  max: number
): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/** Return a JSON error response (default 400 Bad Request). */
export function badRequest(error: string, status = 400): NextResponse {
  return NextResponse.json({ error }, { status });
}

/** Return a generic 404 JSON response for a missing or unreadable resource. */
export function notFoundResponse(what: string): NextResponse {
  return NextResponse.json({ error: `${what} not found` }, { status: 404 });
}

/**
 * Log the real error server-side and answer with a generic 500 that cannot
 * leak Prisma driver messages, SQL fragments, or blob-store filesystem paths.
 */
export function internalErrorResponse(scope: string, error: unknown): NextResponse {
  console.error(`[${scope}]`, error);
  return NextResponse.json({ error: "Something went wrong on the server." }, { status: 500 });
}

/** Map a `SafeFetchError` to a client-safe JSON response, or null otherwise. */
export function safeFetchErrorResponse(error: unknown): NextResponse | null {
  if (!isSafeFetchError(error)) return null;
  const status =
    error.code === "HOST_NOT_ALLOWED" || error.code === "PRIVATE_IP_BLOCKED"
      ? 403
      : error.code === "INVALID_URL"
        ? 400
        : error.code === "RESPONSE_TOO_LARGE"
          ? 413
          : error.code === "TIMEOUT"
            ? 504
            : 502;
  return NextResponse.json({ error: error.message, code: error.code }, { status });
}
