/**
 * SSRF-hardened server-side fetch client.
 *
 * Every outbound request made on behalf of a user-supplied or upstream-supplied
 * URL must go through `safeFetch`. It enforces:
 *   - URL policy: https only, default port 443, no userinfo, no IP literals or
 *     local-only names (unless `allowPrivateHosts` is set explicitly).
 *   - Host policy: an exact / `*.domain` allowlist, optionally skipped for URLs
 *     that are trusted by provenance (LegiScan / OpenStates links). Every other
 *     check still applies to those URLs.
 *   - IP policy: every DNS answer must be public unicast. The vetted address is
 *     pinned at connect time, so a second (rebinding) DNS answer is never used.
 *     TLS SNI, certificate verification and the Host header keep the hostname.
 *   - Manual redirects (max 3 by default); each hop is re-validated in full.
 *   - Overall timeout, Content-Length pre-check and a streaming byte cap.
 *
 * Zero dependencies: Node built-ins only.
 */
import dns from "node:dns";
import https from "node:https";
import net from "node:net";
import type { IncomingHttpHeaders } from "node:http";
import type { Readable } from "node:stream";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type SafeFetchErrorCode =
  | "INVALID_URL"
  | "HOST_NOT_ALLOWED"
  | "PRIVATE_IP_BLOCKED"
  | "TOO_MANY_REDIRECTS"
  | "RESPONSE_TOO_LARGE"
  | "TIMEOUT"
  | "NETWORK_ERROR";

export class SafeFetchError extends Error {
  readonly code: SafeFetchErrorCode;
  readonly url?: string;

  constructor(
    code: SafeFetchErrorCode,
    message: string,
    options: { url?: string; cause?: unknown } = {}
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "SafeFetchError";
    this.code = code;
    this.url = options.url;
  }
}

export function isSafeFetchError(value: unknown): value is SafeFetchError {
  return value instanceof SafeFetchError;
}

// ---------------------------------------------------------------------------
// Host policy
// ---------------------------------------------------------------------------

/** Exact hostnames, or `*.domain` wildcards (which match subdomains only). */
export const DEFAULT_ALLOWED_HOSTS: readonly string[] = Object.freeze([
  "congress.gov",
  "*.congress.gov",
  "govinfo.gov",
  "*.govinfo.gov",
  "federalregister.gov",
  "www.federalregister.gov",
  "regulations.gov",
  "api.regulations.gov",
  "ed.gov",
  "*.ed.gov",
  "courtlistener.com",
  "www.courtlistener.com",
  "storage.courtlistener.com",
  "legiscan.com",
  "api.legiscan.com",
  "*.arcgis.com",
  "data.cdc.gov",
  "onemap.cdc.gov",
  "api.usa.gov",
  "api.census.gov",
  "tigerweb.geo.census.gov",
  "gisportal.hrsa.gov",
  "data.hrsa.gov",
  "countyhealthrankings.org",
  "www.countyhealthrankings.org",
  "cityhealthdashboard.com",
  "www.cityhealthdashboard.com",
]);

function normalizeHostname(host: string): string {
  let h = host.trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  while (h.endsWith(".")) h = h.slice(0, -1);
  return h;
}

/**
 * True when `hostname` matches one of `patterns`. A pattern is either an exact
 * hostname or `*.domain`, which matches any subdomain of `domain` (at any
 * depth) but not `domain` itself and not look-alikes such as `evildomain`.
 */
export function isHostAllowed(
  hostname: string,
  patterns: readonly string[] = DEFAULT_ALLOWED_HOSTS
): boolean {
  const host = normalizeHostname(hostname);
  if (!host) return false;
  for (const raw of patterns) {
    const pattern = normalizeHostname(raw);
    if (!pattern) continue;
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(1); // ".domain"
      if (suffix.length > 1 && host.length > suffix.length && host.endsWith(suffix)) {
        return true;
      }
    } else if (host === pattern) {
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// IP classification
// ---------------------------------------------------------------------------

function parseIpv4(ip: string): number | null {
  if (net.isIPv4(ip) === false) return null;
  const parts = ip.split(".");
  let value = 0;
  for (const part of parts) value = value * 256 + Number(part);
  return value >>> 0;
}

function inV4(value: number, base: string, prefix: number): boolean {
  const b = parseIpv4(base) as number;
  if (prefix === 0) return true;
  const mask = prefix === 32 ? 0xffffffff : (~((1 << (32 - prefix)) - 1)) >>> 0;
  return ((value & mask) >>> 0) === ((b & mask) >>> 0);
}

const BLOCKED_V4: ReadonlyArray<[string, number]> = [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // RFC1918
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata (169.254.169.254)
  ["172.16.0.0", 12], // RFC1918
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // deprecated 6to4 relay anycast
  ["192.168.0.0", 16], // RFC1918
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + limited broadcast
];

function isPublicV4Value(value: number): boolean {
  for (const [base, prefix] of BLOCKED_V4) {
    if (inV4(value, base, prefix)) return false;
  }
  return true;
}

/** Parse an IPv6 address into eight 16-bit groups, or null if invalid. */
function parseIpv6(ip: string): number[] | null {
  if (net.isIPv6(ip) === false) return null;
  let text = ip;
  let tail: number[] = [];
  // Embedded dotted IPv4 in the last 32 bits (e.g. ::ffff:127.0.0.1).
  const lastColon = text.lastIndexOf(":");
  const lastPart = text.slice(lastColon + 1);
  if (lastPart.indexOf(".") !== -1) {
    const v4 = parseIpv4(lastPart);
    if (v4 === null) return null;
    tail = [(v4 >>> 16) & 0xffff, v4 & 0xffff];
    text = text.slice(0, lastColon + 1);
    // Keep a trailing "::" intact; a single trailing ":" is a separator.
    if (text.endsWith(":") && !text.endsWith("::")) text = text.slice(0, -1);
  }
  const headTail = text.split("::");
  if (headTail.length > 2) return null;
  const toGroups = (s: string) => (s === "" ? [] : s.split(":").map((g) => parseInt(g, 16)));
  const head = toGroups(headTail[0]);
  const rest = headTail.length === 2 ? toGroups(headTail[1]) : [];
  const explicit = head.length + rest.length + tail.length;
  let groups: number[];
  if (headTail.length === 2) {
    const zeros = 8 - explicit;
    if (zeros < 0) return null;
    groups = head.concat(new Array<number>(zeros).fill(0), rest, tail);
  } else {
    groups = head.concat(tail);
  }
  if (groups.length !== 8 || groups.some((g) => !(g >= 0 && g <= 0xffff))) return null;
  return groups;
}

function isPublicV6Groups(g: number[]): boolean {
  const zeroUpTo = (n: number) => g.slice(0, n).every((x) => x === 0);

  // ::ffff:0:0/96 IPv4-mapped -> judge the embedded IPv4 address.
  if (zeroUpTo(5) && g[5] === 0xffff) {
    return isPublicV4Value(((g[6] << 16) >>> 0) + g[7]);
  }
  // ::ffff:0:0:0/96 IPv4-translated (SIIT, RFC 2765). RFC 6890 / the IANA
  // special-purpose registry list this range as not globally reachable: like
  // NAT64, delivery relies on an on-path translator, so it is rejected
  // outright even when the embedded IPv4 address itself is public.
  if (zeroUpTo(4) && g[4] === 0xffff && g[5] === 0) {
    return false;
  }
  // ::/96 covers ::, ::1 and deprecated IPv4-compatible addresses.
  if (zeroUpTo(6)) return false;
  // 64:ff9b::/96 well-known NAT64 and 64:ff9b:1::/48 local-use NAT64.
  if (g[0] === 0x64 && g[1] === 0xff9b) return false;
  // 100::/64 discard-only.
  if (g[0] === 0x100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return false;
  // 2001:db8::/32 documentation.
  if (g[0] === 0x2001 && g[1] === 0xdb8) return false;
  // 2001::/23 IETF protocol assignments (Teredo, ORCHID, benchmarking, ...).
  if (g[0] === 0x2001 && g[1] < 0x200) return false;
  // 2002::/16 6to4 -> judge the embedded IPv4 address.
  if (g[0] === 0x2002) {
    if (!isPublicV4Value(((g[1] << 16) >>> 0) + g[2])) return false;
  }
  // fc00::/7 ULA, fe80::/10 link-local, fec0::/10 site-local, ff00::/8 multicast
  // are all outside 2000::/3; only global unicast is accepted.
  return (g[0] & 0xe000) === 0x2000;
}

/**
 * True only for public unicast IPv4 / IPv6 addresses. Anything unparsable,
 * private, loopback, link-local, reserved, documentation, multicast, NAT64,
 * IPv4-translated (SIIT), or IPv4-mapped to one of those, is rejected.
 */
export function isPublicUnicastIp(address: string): boolean {
  if (typeof address !== "string") return false;
  let ip = address.trim();
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);
  const zone = ip.indexOf("%");
  if (zone !== -1) ip = ip.slice(0, zone);
  const v4 = parseIpv4(ip);
  if (v4 !== null) return isPublicV4Value(v4);
  const v6 = parseIpv6(ip);
  if (v6 !== null) return isPublicV6Groups(v6);
  return false;
}

// ---------------------------------------------------------------------------
// URL validation
// ---------------------------------------------------------------------------

export interface UrlPolicyOptions {
  /**
   * Explicit opt-in (unit tests / ADMIN override) that permits IP literals,
   * `localhost`, `*.local`, `*.internal` and private IP answers. HTTPS, port
   * 443, userinfo and allowlist rules still apply.
   */
  allowPrivateHosts?: boolean;
}

function hostnameIsIpLiteral(host: string): boolean {
  if (net.isIP(host) !== 0) return true;
  const zone = host.indexOf("%");
  return zone !== -1 && net.isIP(host.slice(0, zone)) !== 0;
}

function isLocalOnlyName(host: string): boolean {
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "local" ||
    host.endsWith(".local") ||
    host === "internal" ||
    host.endsWith(".internal")
  );
}

/** Parse and check a URL against the scheme / port / userinfo / host-name policy. */
export function validateFetchUrl(input: string | URL, options: UrlPolicyOptions = {}): URL {
  const raw = typeof input === "string" ? input : input.href;
  let url: URL;
  try {
    url = new URL(raw);
  } catch (cause) {
    throw new SafeFetchError("INVALID_URL", "URL could not be parsed", { url: raw, cause });
  }
  if (url.protocol !== "https:") {
    throw new SafeFetchError("INVALID_URL", `Only https: URLs are allowed (got ${url.protocol})`, {
      url: url.href,
    });
  }
  // WHATWG URL normalizes an explicit :443 to "" for https.
  if (url.port !== "") {
    throw new SafeFetchError("INVALID_URL", "Only the default HTTPS port (443) is allowed", {
      url: url.href,
    });
  }
  if (url.username !== "" || url.password !== "") {
    throw new SafeFetchError("INVALID_URL", "URLs with embedded credentials are not allowed", {
      url: url.href,
    });
  }
  const host = normalizeHostname(url.hostname);
  if (!host) {
    throw new SafeFetchError("INVALID_URL", "URL has no hostname", { url: url.href });
  }
  if (!options.allowPrivateHosts) {
    if (hostnameIsIpLiteral(host)) {
      throw new SafeFetchError("INVALID_URL", "IP-literal hosts are not allowed", {
        url: url.href,
      });
    }
    if (isLocalOnlyName(host)) {
      throw new SafeFetchError("INVALID_URL", `Local-only hostname "${host}" is not allowed`, {
        url: url.href,
      });
    }
  }
  return url;
}

// ---------------------------------------------------------------------------
// DNS + pinning
// ---------------------------------------------------------------------------

export interface LookupAddress {
  address: string;
  family: number;
}

export type SafeLookup = (hostname: string) => Promise<LookupAddress[]>;

export const defaultLookup: SafeLookup = async (hostname) => {
  const result = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return result.map((r) => ({ address: r.address, family: r.family }));
};

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number
) => void;

/**
 * A `net`/`tls` compatible lookup function that ignores the hostname it is
 * asked about and always answers with the already-vetted address. This is
 * what closes the DNS-rebinding window between validation and connect.
 */
export function createPinnedLookup(address: string, family: number): net.LookupFunction {
  const fam = family === 6 ? 6 : 4;
  const pinned = function pinnedLookup(
    _hostname: string,
    optionsOrCallback: unknown,
    maybeCallback?: unknown
  ): void {
    const callback = (
      typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback
    ) as LookupCallback;
    const opts =
      typeof optionsOrCallback === "object" && optionsOrCallback !== null
        ? (optionsOrCallback as { all?: boolean })
        : {};
    process.nextTick(() => {
      if (opts.all) callback(null, [{ address, family: fam }]);
      else callback(null, address, fam);
    });
  };
  return pinned as unknown as net.LookupFunction;
}

/** Build `https.request` options that connect to `address` but speak to `url.hostname`. */
export function buildPinnedRequestOptions(
  url: URL,
  address: string,
  family: number,
  headers: Record<string, string> = {}
): https.RequestOptions {
  const hostname = normalizeHostname(url.hostname);
  const fam = family === 6 ? 6 : 4;
  const options: https.RequestOptions & { autoSelectFamily?: boolean } = {
    protocol: "https:",
    hostname,
    port: 443,
    method: "GET",
    path: `${url.pathname}${url.search}`,
    headers: { ...headers, host: hostname },
    lookup: createPinnedLookup(address, family),
    // Pin a single family and disable Happy Eyeballs. Node 20–26 otherwise
    // calls lookup(hostname, { all: true }) and would race extra answers.
    family: fam,
    autoSelectFamily: false,
    // No connection pooling: a pooled socket must never be reused across pins.
    agent: false,
    rejectUnauthorized: true,
  };
  // SNI must be a hostname, never an IP literal.
  if (net.isIP(hostname) === 0) options.servername = hostname;
  return options;
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

export interface TransportRequest {
  url: URL;
  /** Vetted, pinned address to connect to. */
  address: string;
  family: number;
  headers: Record<string, string>;
  signal: AbortSignal;
  timeoutMs: number;
}

export interface TransportResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Readable;
}

export type SafeTransport = (request: TransportRequest) => Promise<TransportResponse>;

export const defaultTransport: SafeTransport = (request) =>
  new Promise<TransportResponse>((resolve, reject) => {
    const options = buildPinnedRequestOptions(
      request.url,
      request.address,
      request.family,
      request.headers
    );
    options.signal = request.signal;
    options.timeout = request.timeoutMs;
    const req = https.request(options, (res) => {
      resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res });
    });
    req.on("timeout", () => {
      req.destroy(
        new SafeFetchError("TIMEOUT", "Socket timed out", { url: request.url.href })
      );
    });
    req.on("error", reject);
    req.end();
  });

// ---------------------------------------------------------------------------
// safeFetch
// ---------------------------------------------------------------------------

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;
export const DEFAULT_MAX_REDIRECTS = 3;

export interface SafeFetchOptions extends UrlPolicyOptions {
  /** Hosts added to `DEFAULT_ALLOWED_HOSTS` (exact or `*.domain`). */
  additionalAllowedHosts?: string[];
  /** Replace the default allowlist entirely. */
  allowedHosts?: readonly string[];
  /**
   * The URL came from a trusted upstream API (LegiScan / OpenStates). Skips
   * the host allowlist only; HTTPS, port, IP, redirect, timeout and size
   * checks all still apply (and redirects stay trusted).
   */
  trustedByProvenance?: boolean;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** Injectable for tests. */
  lookup?: SafeLookup;
  /** Injectable for tests. */
  transport?: SafeTransport;
}

export interface SafeFetchResult {
  status: number;
  headers: IncomingHttpHeaders;
  requestUrl: string;
  finalUrl: string;
  redirectCount: number;
  /** The vetted address the final response was fetched from. */
  remoteAddress: string;
  body: ReadableStream<Uint8Array>;
  /** Resolves with the total body bytes once the stream ends; rejects on error. */
  bytesReadPromise: Promise<number>;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const STRIPPED_ON_CROSS_ORIGIN = ["authorization", "cookie", "proxy-authorization"];

function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const v = headers[name];
  return Array.isArray(v) ? v[0] : v;
}

/**
 * Fail closed on spoofed Content-Length (negative, NaN, mixed duplicates).
 * Returns undefined when the header is absent (stream cap still applies).
 */
function parsedContentLength(headers: IncomingHttpHeaders): number | "invalid" | undefined {
  const raw = headers["content-length"];
  if (raw === undefined) return undefined;
  const pieces = (Array.isArray(raw) ? raw : [raw]).flatMap((part) =>
    String(part)
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== "")
  );
  if (pieces.length === 0) return "invalid";
  if (!pieces.every((p) => p === pieces[0])) return "invalid";
  if (!/^\d+$/.test(pieces[0])) return "invalid";
  const n = Number(pieces[0]);
  if (!Number.isSafeInteger(n)) return "invalid";
  return n;
}

function abortReason(signal: AbortSignal, url: string): SafeFetchError {
  const reason: unknown = signal.reason;
  if (reason instanceof SafeFetchError) return reason;
  return new SafeFetchError("NETWORK_ERROR", "Request aborted", { url, cause: reason });
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal, url: string): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReason(signal, url));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal, url));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      }
    );
  });
}

function toSafeError(err: unknown, signal: AbortSignal, url: string): SafeFetchError {
  if (err instanceof SafeFetchError) return err;
  if (signal.aborted) return abortReason(signal, url);
  const message = err instanceof Error ? err.message : String(err);
  return new SafeFetchError("NETWORK_ERROR", `Network error: ${message}`, { url, cause: err });
}

async function resolveVetted(
  url: URL,
  lookup: SafeLookup,
  allowPrivate: boolean,
  signal: AbortSignal
): Promise<LookupAddress> {
  const host = normalizeHostname(url.hostname);
  const literal = net.isIP(host);
  let addresses: LookupAddress[];
  if (literal !== 0) {
    addresses = [{ address: host, family: literal }];
  } else {
    try {
      addresses = await raceAbort(lookup(host), signal, url.href);
    } catch (err) {
      throw toSafeError(err, signal, url.href);
    }
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new SafeFetchError("NETWORK_ERROR", `DNS returned no addresses for ${host}`, {
      url: url.href,
    });
  }
  if (!allowPrivate) {
    const bad = addresses.find((a) => !isPublicUnicastIp(a.address));
    if (bad) {
      throw new SafeFetchError(
        "PRIVATE_IP_BLOCKED",
        `${host} resolves to a non-public address (${bad.address})`,
        { url: url.href }
      );
    }
  }
  const chosen = addresses[0];
  return { address: chosen.address, family: chosen.family === 6 ? 6 : 4 };
}

function checkHostPolicy(url: URL, options: SafeFetchOptions): void {
  if (options.trustedByProvenance) return;
  const patterns = (options.allowedHosts ?? DEFAULT_ALLOWED_HOSTS).concat(
    options.additionalAllowedHosts ?? []
  );
  if (!isHostAllowed(url.hostname, patterns)) {
    throw new SafeFetchError("HOST_NOT_ALLOWED", `Host ${url.hostname} is not on the allowlist`, {
      url: url.href,
    });
  }
}

function limitBody(
  source: Readable,
  maxBytes: number,
  url: string,
  onFinish: () => void
): { body: ReadableStream<Uint8Array>; bytesReadPromise: Promise<number> } {
  let total = 0;
  let settled = false;
  let resolveBytes!: (n: number) => void;
  let rejectBytes!: (e: unknown) => void;
  const bytesReadPromise = new Promise<number>((res, rej) => {
    resolveBytes = res;
    rejectBytes = rej;
  });
  // Callers that only consume `body` must not trip an unhandled rejection.
  bytesReadPromise.catch(() => undefined);

  const finish = (err?: SafeFetchError) => {
    if (settled) return;
    settled = true;
    onFinish();
    if (err) rejectBytes(err);
    else resolveBytes(total);
  };

  const iterator = source[Symbol.asyncIterator]() as AsyncIterator<Buffer | string>;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await iterator.next();
        if (done) {
          finish();
          controller.close();
          return;
        }
        const chunk = typeof value === "string" ? Buffer.from(value) : value;
        total += chunk.byteLength;
        if (total > maxBytes) {
          const err = new SafeFetchError(
            "RESPONSE_TOO_LARGE",
            `Response exceeded ${maxBytes} bytes`,
            { url }
          );
          source.destroy();
          finish(err);
          controller.error(err);
          return;
        }
        // Copy out of Node's Buffer pool so consumers cannot observe reused memory.
        const copy = new Uint8Array(chunk.byteLength);
        copy.set(chunk);
        controller.enqueue(copy);
      } catch (e) {
        const err =
          e instanceof SafeFetchError
            ? e
            : new SafeFetchError("NETWORK_ERROR", "Response stream failed", { url, cause: e });
        source.destroy();
        finish(err);
        controller.error(err);
      }
    },
    cancel() {
      source.destroy();
      finish();
    },
  });
  return { body, bytesReadPromise };
}

/**
 * Fetch `input` under the full SSRF policy. Only GET is supported. The body is
 * returned as a byte-capped stream; use `readSafeFetchBuffer` / `readSafeFetchText`
 * to collect it.
 */
export async function safeFetch(
  input: string | URL,
  options: SafeFetchOptions = {}
): Promise<SafeFetchResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const lookup = options.lookup ?? defaultLookup;
  const transport = options.transport ?? defaultTransport;
  const allowPrivate = options.allowPrivateHosts === true;

  const requestUrl = typeof input === "string" ? input : input.href;
  const controller = new AbortController();
  let currentBody: Readable | null = null;

  const timer = setTimeout(() => {
    const err = new SafeFetchError("TIMEOUT", `Request timed out after ${timeoutMs} ms`, {
      url: requestUrl,
    });
    controller.abort(err);
    if (currentBody) currentBody.destroy(err);
  }, timeoutMs);
  if (typeof timer === "object" && timer && "unref" in timer) timer.unref();

  const onExternalAbort = () => {
    const err = new SafeFetchError("NETWORK_ERROR", "Request aborted", {
      url: requestUrl,
      cause: options.signal?.reason,
    });
    controller.abort(err);
    if (currentBody) currentBody.destroy(err);
  };
  if (options.signal) {
    if (options.signal.aborted) onExternalAbort();
    else options.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const cleanup = () => {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onExternalAbort);
  };

  const baseHeaders: Record<string, string> = {
    "user-agent": "titleix-policy-tracker/safe-fetch",
    accept: "*/*",
  };
  for (const [k, v] of Object.entries(options.headers ?? {})) {
    const key = k.toLowerCase();
    if (key === "host" || key === "accept-encoding" || key === "connection") continue;
    baseHeaders[key] = v;
  }
  // Ask for identity encoding so the byte cap counts what is actually stored.
  baseHeaders["accept-encoding"] = "identity";

  try {
    let url = validateFetchUrl(requestUrl, options);
    let headers = { ...baseHeaders };
    let redirectCount = 0;

    for (;;) {
      checkHostPolicy(url, options);
      const pinned = await resolveVetted(url, lookup, allowPrivate, controller.signal);

      let response: TransportResponse;
      try {
        response = await raceAbort(
          transport({
            url,
            address: pinned.address,
            family: pinned.family,
            headers,
            signal: controller.signal,
            timeoutMs,
          }),
          controller.signal,
          url.href
        );
      } catch (err) {
        throw toSafeError(err, controller.signal, url.href);
      }
      currentBody = response.body;

      const location = headerValue(response.headers, "location");
      if (REDIRECT_STATUSES.has(response.status) && location) {
        response.body.destroy();
        currentBody = null;
        if (redirectCount >= maxRedirects) {
          throw new SafeFetchError(
            "TOO_MANY_REDIRECTS",
            `More than ${maxRedirects} redirects`,
            { url: url.href }
          );
        }
        let next: URL;
        try {
          next = new URL(location, url);
        } catch (cause) {
          throw new SafeFetchError("INVALID_URL", "Redirect Location could not be parsed", {
            url: url.href,
            cause,
          });
        }
        next = validateFetchUrl(next, options);
        if (next.origin !== url.origin) {
          headers = { ...headers };
          for (const h of STRIPPED_ON_CROSS_ORIGIN) delete headers[h];
        }
        url = next;
        redirectCount += 1;
        continue;
      }

      const declaredLength = parsedContentLength(response.headers);
      if (declaredLength === "invalid" || (typeof declaredLength === "number" && declaredLength > maxBytes)) {
        response.body.destroy();
        currentBody = null;
        throw new SafeFetchError(
          "RESPONSE_TOO_LARGE",
          declaredLength === "invalid"
            ? "Malformed Content-Length header"
            : `Content-Length ${declaredLength} exceeds ${maxBytes} bytes`,
          { url: url.href }
        );
      }

      const { body, bytesReadPromise } = limitBody(response.body, maxBytes, url.href, cleanup);
      return {
        status: response.status,
        headers: response.headers,
        requestUrl,
        finalUrl: url.href,
        redirectCount,
        remoteAddress: pinned.address,
        body,
        bytesReadPromise,
      };
    }
  } catch (err) {
    cleanup();
    if (currentBody) currentBody.destroy();
    throw toSafeError(err, controller.signal, requestUrl);
  }
}

// ---------------------------------------------------------------------------
// Body helpers
// ---------------------------------------------------------------------------

/** Collect the body into a Buffer, applying an (optional, tighter) byte cap. */
export async function readSafeFetchBuffer(
  result: Pick<SafeFetchResult, "body" | "finalUrl">,
  maxBytes: number = DEFAULT_MAX_BYTES
): Promise<Buffer> {
  const reader = result.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new SafeFetchError("RESPONSE_TOO_LARGE", `Response exceeded ${maxBytes} bytes`, {
          url: result.finalUrl,
        });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export async function readSafeFetchText(
  result: Pick<SafeFetchResult, "body" | "finalUrl">,
  maxBytes: number = DEFAULT_MAX_BYTES
): Promise<string> {
  const buf = await readSafeFetchBuffer(result, maxBytes);
  return buf.toString("utf8");
}

// ---------------------------------------------------------------------------
// Content sniffing
// ---------------------------------------------------------------------------

export const DOCX_MIME =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

function startsWithBytes(bytes: Uint8Array, prefix: number[], offset = 0): boolean {
  if (bytes.length < offset + prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) if (bytes[offset + i] !== prefix[i]) return false;
  return true;
}

function zipEntryNameStartsWithWord(bytes: Uint8Array, nameOff: number, nameLen: number): boolean {
  if (nameLen < 5 || nameOff + 5 > bytes.length) return false;
  return (
    bytes[nameOff] === 0x77 &&
    bytes[nameOff + 1] === 0x6f &&
    bytes[nameOff + 2] === 0x72 &&
    bytes[nameOff + 3] === 0x64 &&
    bytes[nameOff + 4] === 0x2f
  );
}

/** True when a ZIP local/central header in the first 64 KiB names a `word/` part. */
function zipLooksLikeDocx(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, 64 * 1024);
  for (let i = 0; i + 30 <= limit; i++) {
    if (bytes[i] !== 0x50 || bytes[i + 1] !== 0x4b) continue;
    if (bytes[i + 2] === 0x03 && bytes[i + 3] === 0x04) {
      const nameLen = bytes[i + 26] | (bytes[i + 27] << 8);
      if (zipEntryNameStartsWithWord(bytes, i + 30, nameLen)) return true;
    } else if (bytes[i + 2] === 0x01 && bytes[i + 3] === 0x02 && i + 46 <= limit) {
      const nameLen = bytes[i + 28] | (bytes[i + 29] << 8);
      if (zipEntryNameStartsWithWord(bytes, i + 46, nameLen)) return true;
    }
  }
  return false;
}

function hasDisallowedControlBytes(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0x09 || b === 0x0a || b === 0x0d) continue;
    if (b < 0x20 || b === 0x7f) return true;
  }
  return false;
}

function looksLikeExecutable(bytes: Uint8Array): boolean {
  // DOS/PE MZ, ELF, Mach-O (32/64, swapped).
  if (startsWithBytes(bytes, [0x4d, 0x5a])) return true;
  if (startsWithBytes(bytes, [0x7f, 0x45, 0x4c, 0x46])) return true;
  if (startsWithBytes(bytes, [0xcf, 0xfa, 0xed, 0xfe])) return true;
  if (startsWithBytes(bytes, [0xce, 0xfa, 0xed, 0xfe])) return true;
  if (startsWithBytes(bytes, [0xfe, 0xed, 0xfa, 0xcf])) return true;
  if (startsWithBytes(bytes, [0xfe, 0xed, 0xfa, 0xce])) return true;
  return false;
}

const HTML_PREFIXES = [
  "<!doctype html",
  "<html",
  "<head",
  "<body",
  "<script",
  "<iframe",
  "<h1",
  "<div",
  "<font",
  "<table",
  "<a",
  "<style",
  "<title",
  "<b",
  "<br",
  "<p",
  "<!--",
  "<svg",
];

function looksLikeHtml(text: string): boolean {
  const lower = text.slice(0, 1024).toLowerCase();
  for (const prefix of HTML_PREFIXES) {
    if (lower.startsWith(prefix)) {
      const next = lower.charAt(prefix.length);
      // Tag names must end at whitespace, ">" or "/" (comments end anywhere).
      if (prefix === "<!--" || next === "" || next === ">" || next === "/" || /\s/.test(next)) {
        return true;
      }
    }
  }
  return false;
}

function looksLikeCsv(text: string): boolean {
  const lines = text
    .split(/\r?\n/)
    .filter((l) => l.trim() !== "")
    .slice(0, 20);
  if (lines.length < 2) return false;
  const counts = lines.map((l) => l.split(",").length - 1);
  return counts[0] > 0 && counts.every((c) => c === counts[0]);
}

/**
 * Decide a content type from the bytes themselves. `declaredContentType` is
 * only a hint for choices the bytes cannot settle (CSV vs plain text); it is
 * never trusted over the magic bytes.
 */
export function sniffContentType(bytes: Uint8Array, declaredContentType?: string): string {
  const declared = (declaredContentType ?? "").split(";")[0].trim().toLowerCase();

  if (startsWithBytes(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return "application/pdf";
  if (
    startsWithBytes(bytes, [0x50, 0x4b, 0x03, 0x04]) ||
    startsWithBytes(bytes, [0x50, 0x4b, 0x05, 0x06]) ||
    startsWithBytes(bytes, [0x50, 0x4b, 0x07, 0x08])
  ) {
    // Only trust ZIP header filename fields, not "word/" buried in compressed data.
    if (zipLooksLikeDocx(bytes)) return DOCX_MIME;
    return "application/zip";
  }

  if (looksLikeExecutable(bytes) || hasDisallowedControlBytes(bytes)) {
    return "application/octet-stream";
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return "application/octet-stream";
  }
  if (text.indexOf("\u0000") !== -1) return "application/octet-stream";
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const trimmed = text.replace(/^\s+/, "");

  if (trimmed.startsWith("<?xml")) return "application/xml";
  if (looksLikeHtml(trimmed)) return "text/html";
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      JSON.parse(trimmed);
      return "application/json";
    } catch {
      // fall through to text
    }
  }
  if (declared === "text/csv" || looksLikeCsv(text)) return "text/csv";
  return "text/plain";
}
