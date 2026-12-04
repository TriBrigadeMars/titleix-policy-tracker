/**
 * Pure decision logic for the auto-update path.
 *
 * This module deliberately imports nothing from Electron or electron-updater:
 * every decision the updater makes is a total function of explicit inputs, so
 * it can be unit tested without spawning a window, and so `updater.ts` stays a
 * thin adapter rather than a place where policy hides.
 *
 * Why the configuration gate is not "just call checkForUpdates()":
 *
 * electron-updater's `NsisUpdater.verifySignature()` reads `publisherName`
 * from the packaged `app-update.yml`, and returns `null` — which the caller
 * treats as *verification succeeded* — when that key is absent. The skip
 * happens before the overridable `verifyUpdateCodeSignature` hook runs, so a
 * custom verifier cannot close the gap. A build whose update config carries no
 * publisher name therefore downloads and installs unverified binaries while
 * every layer of the library reports success.
 *
 * WP-15A hard rule 4 is explicit: unsigned ⇒ ship no updater. So the presence
 * of a publisher name is treated here as the precondition for running the
 * updater at all, rather than as an optimisation to add later.
 */

/** The subset of a packaged `app-update.yml` this policy reasons about. */
export interface PackagedUpdateConfig {
  provider: string;
  publisherName?: string | string[];
  channel?: string;
  url?: string;
}

export type UpdateConfigParse =
  | { kind: "OK"; config: PackagedUpdateConfig }
  | { kind: "SKIP"; reason: UpdateSkipReason };

export type UpdateSkipReason =
  | "not-packaged"
  | "config-missing"
  | "config-unreadable"
  | "config-invalid"
  | "publisher-name-missing"
  | "provider-unsupported"
  | "feed-url-missing"
  | "signature-verification-unsupported";

export interface UpdatePlan {
  /** Whether the updater may run at all in this process. */
  enabled: boolean;
  /** Populated only when `enabled` is false. */
  reason?: UpdateSkipReason;
  /** Publisher names the downloaded installer must be signed by, when enabled. */
  publisherNames: string[];
  /** Update channel the feed should be read from. */
  channel?: string;
}

export const DEFAULT_UPDATE_CHANNEL = "latest";

/**
 * Providers whose feed electron-updater can read without credentials in the
 * packaged app. `github` derives its location from `repository` in
 * package.json and the app's own version, so it needs neither a URL nor a
 * token for a public repository.
 */
const SUPPORTED_PROVIDERS = new Set(["github", "generic"]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Normalise `publisherName` to a non-empty array of trimmed names.
 *
 * electron-updater's `windowsExecutableCodeSignatureVerifier` treats an empty
 * string as a *full distinguished name* comparison against a parsed DN of
 * zero entries, which silently matches nothing rather than erroring. Blank and
 * whitespace-only entries are dropped here so that failure mode is impossible.
 */
export function normalisePublisherNames(value: unknown): string[] {
  if (isNonEmptyString(value)) {
    return [value.trim()];
  }
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter(isNonEmptyString)
    .map((name) => (name as string).trim());
}

/**
 * Parse the raw text of a packaged `app-update.yml`.
 *
 * Kept as a total function returning a discriminated union rather than
 * throwing, because the caller's only sane reaction to every failure here is
 * the same: do not run the updater, and log why.
 */
export function parseUpdateConfig(
  raw: string | null | undefined,
  parseYaml: (text: string) => unknown,
): UpdateConfigParse {
  if (raw == null) {
    return { kind: "SKIP", reason: "config-missing" };
  }
  if (raw.trim().length === 0) {
    return { kind: "SKIP", reason: "config-missing" };
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch {
    return { kind: "SKIP", reason: "config-unreadable" };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { kind: "SKIP", reason: "config-invalid" };
  }

  const record = parsed as Record<string, unknown>;
  if (!isNonEmptyString(record.provider)) {
    return { kind: "SKIP", reason: "config-invalid" };
  }

  const config: PackagedUpdateConfig = { provider: record.provider.trim() };
  if (record.publisherName !== undefined) {
    config.publisherName = record.publisherName as string | string[];
  }
  if (isNonEmptyString(record.channel)) {
    config.channel = record.channel.trim();
  }
  if (isNonEmptyString(record.url)) {
    config.url = record.url.trim();
  }

  return { kind: "OK", config };
}

/**
 * Decide whether the updater may start, and with what parameters.
 *
 * Deny-by-default: every path that is not provably safe returns
 * `enabled: false` with a reason. `isPackaged` is checked first because a dev
 * build has no `app-update.yml` at all and no signed installer to compare
 * against, so "not packaged" is the accurate diagnosis rather than
 * "config missing".
 */
export function planUpdate(
  isPackaged: boolean,
  parsed: UpdateConfigParse,
): UpdatePlan {
  if (!isPackaged) {
    return { enabled: false, reason: "not-packaged", publisherNames: [] };
  }

  if (parsed.kind === "SKIP") {
    return { enabled: false, reason: parsed.reason, publisherNames: [] };
  }

  const { config } = parsed;

  const publisherNames = normalisePublisherNames(config.publisherName);
  if (publisherNames.length === 0) {
    // The single most important gate: without this, electron-updater reports
    // success for an unsigned or wrong-publisher installer.
    return { enabled: false, reason: "publisher-name-missing", publisherNames: [] };
  }

  const provider = config.provider.trim().toLowerCase();
  if (!SUPPORTED_PROVIDERS.has(provider)) {
    return { enabled: false, reason: "provider-unsupported", publisherNames: [] };
  }

  // `generic` has no repository to derive a location from, so the feed URL is
  // mandatory. `github` resolves its own.
  if (provider === "generic" && !isNonEmptyString(config.url)) {
    return { enabled: false, reason: "feed-url-missing", publisherNames: [] };
  }

  return {
    enabled: true,
    publisherNames,
    channel: config.channel ?? DEFAULT_UPDATE_CHANNEL,
  };
}

/** Human-readable explanation for a skip, used in logs and the About dialog. */
export function describeSkipReason(reason: UpdateSkipReason): string {
  switch (reason) {
    case "not-packaged":
      return "development build; automatic updates are disabled";
    case "config-missing":
      return "app-update.yml is not packaged; automatic updates are disabled";
    case "config-unreadable":
      return "app-update.yml could not be read; automatic updates are disabled";
    case "config-invalid":
      return "app-update.yml is malformed; automatic updates are disabled";
    case "publisher-name-missing":
      return "app-update.yml declares no publisherName, so downloaded installers could not be signature-verified; automatic updates are disabled";
    case "provider-unsupported":
      return "update provider in app-update.yml is not supported; automatic updates are disabled";
    case "feed-url-missing":
      return "generic update feed declared no url; automatic updates are disabled";
    case "signature-verification-unsupported":
      return "this build's update provider cannot verify installer signatures; automatic updates are disabled";
  }
}

/**
 * Whether an update should be offered to the user, given the running version
 * and the version advertised by the feed.
 *
 * Uses semver's precedence rules via the supplied `compare`. Pre-release
 * downgrades and re-offers of the running version are rejected: re-prompting
 * to install what is already installed is a support burden, not a feature.
 */
export function shouldOfferUpdate(
  currentVersion: string,
  candidateVersion: string,
  compare: (a: string, b: string) => number,
): boolean {
  if (!isNonEmptyString(currentVersion) || !isNonEmptyString(candidateVersion)) {
    return false;
  }
  let result: number;
  try {
    result = compare(candidateVersion, currentVersion);
  } catch {
    // Unparseable version — refuse rather than guess.
    return false;
  }
  return result > 0;
}

// ── Schema-version downgrade guard ─────────────────────────
//
// The local database records every applied migration directory name in
// `_local_migrations`. A binary only knows the migrations it shipped with, so
// an applied name it does not recognise means the database was last opened by
// a newer build. Opening it anyway is unsafe: the older binary's Prisma
// client would query columns a newer migration dropped (for example
// `instruments.triage_status` / `relevance_confidence`, removed by
// 20261203060000_drop_legacy_instrument_triage) and could write rows the
// newer schema no longer expects. Migrations are forward-only, so the only
// safe remedy is to upgrade the app.
//
// The check is pure so it can be shared by the TypeScript bootstrap
// (src/lib/local-runtime/pglite-bootstrap.ts) and unit tested here; the
// packaged plain-CommonJS server (scripts/local-server-entry.cjs) mirrors it
// and reports through the same marker line on stderr.

/** Process exit code the local server uses for a refused newer database (EX_CONFIG). */
export const SCHEMA_DOWNGRADE_EXIT_CODE = 78;

/** Prefix of the single stderr line that reports a refused newer database. */
export const SCHEMA_DOWNGRADE_MARKER = "TITLEIX_SCHEMA_DOWNGRADE";

export type SchemaCompatibility =
  | {
      kind: "COMPATIBLE";
      /** Known migrations not yet applied, in apply (lexical) order. */
      pending: string[];
    }
  | {
      kind: "DATABASE_NEWER";
      /** Applied migrations this binary does not ship, sorted. */
      unknownMigrations: string[];
      /** Newest migration this binary ships, or null when it ships none. */
      newestKnownMigration: string | null;
    };

/**
 * Compare the migrations recorded in the database with the ones this binary
 * ships. Any applied name outside the known set makes the database newer than
 * the binary — including a name that sorts *before* the newest known one,
 * since a renamed or back-dated migration is just as unknown to this schema.
 */
export function evaluateSchemaCompatibility(
  appliedMigrations: Iterable<string>,
  knownMigrations: Iterable<string>,
): SchemaCompatibility {
  const known = [...new Set(knownMigrations)].sort();
  const knownSet = new Set(known);
  const applied = new Set(appliedMigrations);

  const unknownMigrations = [...applied].filter((name) => !knownSet.has(name)).sort();
  if (unknownMigrations.length > 0) {
    return {
      kind: "DATABASE_NEWER",
      unknownMigrations,
      newestKnownMigration: known.length > 0 ? known[known.length - 1] : null,
    };
  }

  return { kind: "COMPATIBLE", pending: known.filter((name) => !applied.has(name)) };
}

/** User-facing explanation shown when a newer database is refused. */
export function describeSchemaDowngrade(unknownMigrations: readonly string[]): string {
  const list = unknownMigrations.length > 0 ? ` (${unknownMigrations.join(", ")})` : "";
  return (
    "Your local Title IX database was last opened by a newer version of this " +
    "app and uses a database schema this version does not understand" +
    `${list}. To protect your data, this version will not open it. ` +
    "Please install the latest version of the desktop app and open it again. " +
    "Your data has not been changed."
  );
}

/** One-line machine-readable report written to stderr by the local server. */
export function formatSchemaDowngradeReport(unknownMigrations: readonly string[]): string {
  return `${SCHEMA_DOWNGRADE_MARKER} ${JSON.stringify({ unknownMigrations: [...unknownMigrations] })}`;
}

/**
 * Find a schema-downgrade report in arbitrary text (an error message or a
 * stderr tail) and return its unknown migration names, or null when the text
 * carries no report. A marker with an unreadable payload still counts as a
 * downgrade, with an empty list, so the user sees the upgrade instruction
 * rather than a generic startup error.
 */
const SCHEMA_DOWNGRADE_TOKEN = new RegExp(
  `(^|[^A-Za-z0-9_])${SCHEMA_DOWNGRADE_MARKER}(?![A-Za-z0-9_])`,
);

export function parseSchemaDowngradeReport(text: string | null | undefined): string[] | null {
  if (!text) return null;

  // Walk every token-bounded marker so a longer identifier (e.g.
  // TITLEIX_SCHEMA_DOWNGRADE_CHECK) is ignored, and so a real report can
  // still be found after arbitrary log noise — including Windows CRLF.
  let searchFrom = 0;
  let sawMarker = false;
  while (searchFrom < text.length) {
    const slice = text.slice(searchFrom);
    const token = SCHEMA_DOWNGRADE_TOKEN.exec(slice);
    if (!token) break;
    sawMarker = true;
    const markerAt = searchFrom + token.index + token[1].length;
    const rest = text.slice(markerAt + SCHEMA_DOWNGRADE_MARKER.length);
    // Same line, or one wrapping newline (LF / CRLF), then a single-line JSON
    // object. Later `{...}` log lines are not consumed.
    const payload = /^[ \t]*(?:\r\n|\n|\r)?[ \t]*(\{[^\r\n]*\})/.exec(rest);
    if (payload) {
      try {
        const parsed = JSON.parse(payload[1]) as { unknownMigrations?: unknown };
        if (Array.isArray(parsed.unknownMigrations)) {
          return parsed.unknownMigrations.filter(
            (name): name is string => typeof name === "string",
          );
        }
      } catch {
        // Malformed payload: keep scanning for a later well-formed report.
      }
    }
    searchFrom = markerAt + SCHEMA_DOWNGRADE_MARKER.length;
  }

  return sawMarker ? [] : null;
}

/**
 * Parse the error surfaced by the desktop's managed local server. Exit code 78
 * is reserved for this guard, so it remains a reliable fallback when a stderr
 * buffer or chunk boundary loses even part of the marker itself.
 */
const SCHEMA_DOWNGRADE_EXIT = new RegExp(
  `\\b(?:code\\s*[:=]|exit\\s+code(?:\\s*[:=])?)\\s*${SCHEMA_DOWNGRADE_EXIT_CODE}(?![A-Za-z0-9_])`,
  "i",
);

export function parseSchemaDowngradeStartupError(
  text: string | null | undefined,
): string[] | null {
  const report = parseSchemaDowngradeReport(text);
  if (report !== null) return report;
  return text && SCHEMA_DOWNGRADE_EXIT.test(text) ? [] : null;
}

/** Thrown by the local bootstrap instead of opening a newer database. */
export class SchemaDowngradeError extends Error {
  readonly unknownMigrations: string[];
  readonly newestKnownMigration: string | null;

  constructor(unknownMigrations: readonly string[], newestKnownMigration: string | null) {
    super(
      `${formatSchemaDowngradeReport(unknownMigrations)}\n${describeSchemaDowngrade(unknownMigrations)}`,
    );
    this.name = "SchemaDowngradeError";
    this.unknownMigrations = [...unknownMigrations];
    this.newestKnownMigration = newestKnownMigration;
  }
}
