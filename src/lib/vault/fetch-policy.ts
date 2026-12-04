/**
 * Database-backed host policy for server-side document fetches.
 *
 * `FetchHostPolicy` rows are an EXACT-hostname allowlist (no wildcards) that
 * ADMINs edit through `/api/admin/fetch-policy`. Matching is case-insensitive
 * and ignores trailing dots.
 *
 * Semantics:
 *   - row with `allowed: true`  -> host may be fetched
 *   - row with `allowed: false` -> host is always refused, even for URLs that
 *     are trusted by provenance (e.g. a LegiScan `state_link`)
 *   - no row                    -> refused, unless the caller marks the URL
 *     `trustedByProvenance`
 *
 * `safeFetchWithPolicy` then delegates to `safeFetch`, which still enforces
 * HTTPS/443, no userinfo, public-unicast DNS answers with IP pinning, manual
 * re-validated redirects, timeouts and byte caps. `allowPrivateHosts` is
 * never forwarded: private / loopback / link-local ranges stay blocked even in
 * desktop mode so a captured URL cannot reach the user's LAN.
 */
import { prisma } from "@/lib/db";
import {
  SafeFetchError,
  safeFetch,
  type SafeFetchOptions,
  type SafeFetchResult,
} from "@/lib/net/safe-fetch";

/** Lower-case, trim, strip IPv6 brackets and any trailing dots. */
export function normalizePolicyHost(hostname: string): string {
  let h = hostname.trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  while (h.endsWith(".")) h = h.slice(0, -1);
  return h;
}

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const LOCAL_ONLY = /(^|\.)(localhost|local|internal|localdomain|home\.arpa)$/;

/**
 * Validate a hostname an ADMIN wants to add to the policy. Returns the
 * normalized host, or `null` when it is not a public DNS name (IP literals,
 * wildcards, ports, single-label and local-only names are all refused).
 */
export function validatePolicyHostname(input: string): string | null {
  if (typeof input !== "string") return null;
  const host = normalizePolicyHost(input);
  if (!host || host.length > 253) return null;
  if (host.includes("*") || host.includes(":") || host.includes("/")) return null;
  const labels = host.split(".");
  if (labels.length < 2) return null;
  if (!labels.every((l) => LABEL.test(l))) return null;
  // All-numeric TLD means an IPv4 literal (or something shaped like one).
  if (/^[0-9]+$/.test(labels[labels.length - 1])) return null;
  if (LOCAL_ONLY.test(host)) return null;
  return host;
}

export type HostPolicyDecision = "allowed" | "denied" | "unlisted";

/** Look up the policy row for an exact host. */
export async function getHostPolicyDecision(hostname: string): Promise<HostPolicyDecision> {
  const host = normalizePolicyHost(hostname);
  if (!host) return "denied";
  const row = await prisma.fetchHostPolicy.findUnique({
    where: { host },
    select: { allowed: true },
  });
  if (!row) return "unlisted";
  return row.allowed ? "allowed" : "denied";
}

/** True only when a `FetchHostPolicy` row exists for `hostname` with `allowed: true`. */
export async function isHostAllowedByPolicy(hostname: string): Promise<boolean> {
  return (await getHostPolicyDecision(hostname)) === "allowed";
}

/** Every host currently allowed by policy (normalized). */
export async function listAllowedPolicyHosts(): Promise<string[]> {
  const rows = await prisma.fetchHostPolicy.findMany({
    where: { allowed: true },
    select: { host: true },
  });
  return rows.map((r) => normalizePolicyHost(r.host)).filter(Boolean);
}

export type SafeFetchWithPolicyOptions = Omit<
  SafeFetchOptions,
  "allowPrivateHosts" | "allowedHosts" | "additionalAllowedHosts"
>;

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

function assertPolicyAllowsHop(hostname: string, href: string, trusted: boolean, decision: HostPolicyDecision): void {
  if (decision === "denied" || (decision === "unlisted" && !trusted)) {
    throw new SafeFetchError(
      "HOST_NOT_ALLOWED",
      `Host ${normalizePolicyHost(hostname)} is not allowed by the fetch policy`,
      { url: href }
    );
  }
}

/**
 * `safeFetch`, gated by the `FetchHostPolicy` table.
 *
 * `trustedByProvenance` is never forwarded: that flag would skip the host
 * allowlist on every redirect hop. The initial URL may be unlisted when it is
 * trusted (e.g. a LegiScan `state_link`); every hop — including redirects —
 * is then re-checked against `FetchHostPolicy` (`allowed` hosts, plus the
 * original trusted host). Private / loopback / link-local ranges stay blocked.
 */
export async function safeFetchWithPolicy(
  url: string | URL,
  options: SafeFetchWithPolicyOptions = {}
): Promise<SafeFetchResult> {
  const href = typeof url === "string" ? url : url.href;
  const host = hostOf(href);
  if (!host) {
    throw new SafeFetchError("INVALID_URL", "URL could not be parsed", { url: href });
  }

  const trusted = options.trustedByProvenance === true;
  const decision = await getHostPolicyDecision(host);
  assertPolicyAllowsHop(host, href, trusted, decision);

  // Strip anything that could widen the policy, whatever the caller passed.
  const {
    allowPrivateHosts: _ignorePrivate,
    allowedHosts: _ignoreAllowed,
    additionalAllowedHosts: _ignoreAdditional,
    trustedByProvenance: _ignoreTrusted,
    ...rest
  } = options as SafeFetchOptions;
  void _ignorePrivate;
  void _ignoreAllowed;
  void _ignoreAdditional;
  void _ignoreTrusted;

  const allowedHosts = await listAllowedPolicyHosts();
  const startHost = normalizePolicyHost(host);
  // A provenance-trusted URL may itself be unlisted; later hops must still
  // appear on the policy allowlist (or be this same host).
  if (trusted && decision === "unlisted" && startHost && !allowedHosts.includes(startHost)) {
    allowedHosts.push(startHost);
  }

  const result = await safeFetch(href, {
    ...rest,
    trustedByProvenance: false,
    allowPrivateHosts: false,
    allowedHosts,
  });

  const finalHost = hostOf(result.finalUrl);
  if (finalHost) {
    const finalDecision = await getHostPolicyDecision(finalHost);
    const sameTrustedStart =
      trusted && normalizePolicyHost(finalHost) === startHost && finalDecision === "unlisted";
    if (finalDecision !== "allowed" && !sameTrustedStart) {
      await result.body.cancel().catch(() => undefined);
      throw new SafeFetchError(
        "HOST_NOT_ALLOWED",
        `Redirect target ${normalizePolicyHost(finalHost)} is not allowed by the fetch policy`,
        { url: result.finalUrl }
      );
    }
  }
  return result;
}
