import { prisma } from "@/lib/db";
import { JURISDICTIONS_CATALOG } from "@/lib/seed-catalog";
import { stateCodeFromOpenStatesJurisdiction } from "./state";

/** OpenStates accepts names and OCD IDs as well as postal abbreviations. */
export function sourceStateCode(value: string): string {
  const input = value.trim().toLowerCase();
  return stateCodeFromOpenStatesJurisdiction(input)
    ?? JURISDICTIONS_CATALOG.find((j) => j.code.toLowerCase() === input || j.name.toLowerCase() === input)?.code
    ?? input.toUpperCase();
}

export type IngestSourceId = "congress" | "federalregister" | "legiscan" | "openstates";

export interface IngestSourcePolicy {
  id: IngestSourceId;
  /** Federal sources write `US` rows only; state sources own state bills. */
  scope: "federal" | "state";
  /** Env var holding the API key, or `null` for a key-free source. */
  apiKeyEnv: string | null;
  /** Hosts the adapter may request (exact names, checked by `safeFetch`). */
  allowedHosts: readonly string[];
}

/**
 * Supported ingest sources. `federalregister` is key-free: it must never be
 * skipped or failed for a missing API key.
 */
export const INGEST_SOURCE_POLICIES: Readonly<Record<IngestSourceId, IngestSourcePolicy>> = Object.freeze({
  congress: { id: "congress", scope: "federal", apiKeyEnv: "CONGRESS_GOV_API_KEY", allowedHosts: ["api.congress.gov"] },
  federalregister: { id: "federalregister", scope: "federal", apiKeyEnv: null, allowedHosts: ["www.federalregister.gov"] },
  legiscan: { id: "legiscan", scope: "state", apiKeyEnv: "LEGISCAN_API_KEY", allowedHosts: ["api.legiscan.com"] },
  openstates: { id: "openstates", scope: "state", apiKeyEnv: "OPEN_STATES_API_KEY", allowedHosts: ["v3.openstates.org"] },
});

export function isSupportedSource(value: string): value is IngestSourceId {
  return Object.prototype.hasOwnProperty.call(INGEST_SOURCE_POLICIES, value);
}

export function sourceRequiresApiKey(source: IngestSourceId): boolean {
  return INGEST_SOURCE_POLICIES[source].apiKeyEnv !== null;
}

/** True when the source can run: key-free, or its key env var is non-blank. */
export function isSourceConfigured(
  source: IngestSourceId,
  env: Record<string, string | undefined> = process.env
): boolean {
  const key = INGEST_SOURCE_POLICIES[source].apiKeyEnv;
  return key === null || Boolean(env[key]?.trim());
}

export type StateSource = "legiscan" | "openstates";
/** Owner decision recorded in docs/hardening/README.md, 2026-11-12. */
export const LEGISCAN_ONLY_STATES = ["CO", "KS", "NM", "OK", "UT", "WY"] as const;

export class SourceOverlapError extends Error {
  constructor(readonly states: string[]) {
    super(`SourceOverlap: ${states.join(", ")} already belongs to the other state source. Use ?force=1 only for an intentional admin override.`);
    this.name = "SourceOverlapError";
  }
}

/** Check persisted source ownership as well as the six LegiScan-only states. */
export async function findSourceConflicts(source: StateSource, codes: string[]): Promise<string[]> {
  const states = [...new Set(codes.map(sourceStateCode))];
  if (!states.length) return [];
  const other = source === "legiscan" ? "openstates" : "legiscan";
  const existing = await prisma.instrument.findMany({
    where: { type: "BILL", source: other, jurisdiction: { code: { in: states } } },
    distinct: ["jurisdictionId"],
    select: { jurisdiction: { select: { code: true } } },
  });
  return [...new Set([
    ...existing.map((row) => row.jurisdiction.code),
    ...(source === "openstates" ? states.filter((code) => LEGISCAN_ONLY_STATES.some((state) => state === code)) : []),
  ])].sort();
}
