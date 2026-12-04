import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as yaml from "js-yaml";
import {
  DEFAULT_UPDATE_CHANNEL,
  SCHEMA_DOWNGRADE_EXIT_CODE,
  SCHEMA_DOWNGRADE_MARKER,
  SchemaDowngradeError,
  describeSchemaDowngrade,
  describeSkipReason,
  evaluateSchemaCompatibility,
  formatSchemaDowngradeReport,
  parseSchemaDowngradeReport,
  parseSchemaDowngradeStartupError,
  normalisePublisherNames,
  parseUpdateConfig,
  planUpdate,
  shouldOfferUpdate,
  type UpdateConfigParse,
  type UpdateSkipReason,
} from "./update-policy";

const parse = (text: string) => yaml.load(text);

/** Semver-like comparison good enough to exercise the boundary cases. */
function compareVersions(a: string, b: string): number {
  const toParts = (value: string) =>
    value.split("-")[0].split(".").map((part) => Number.parseInt(part, 10));
  const left = toParts(a);
  const right = toParts(b);
  for (let i = 0; i < 3; i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) {
      return diff > 0 ? 1 : -1;
    }
  }
  return 0;
}

describe("normalisePublisherNames", () => {
  it.each([
    { name: "a single string", input: "CN=Example", expected: ["CN=Example"] },
    { name: "a trimmed string", input: "  CN=Example  ", expected: ["CN=Example"] },
    { name: "an array", input: ["A", "B"], expected: ["A", "B"] },
    { name: "an array with blanks", input: ["A", "  ", ""], expected: ["A"] },
    { name: "an empty string", input: "", expected: [] },
    { name: "a whitespace string", input: "   ", expected: [] },
    { name: "a number", input: 42, expected: [] },
    { name: "null", input: null, expected: [] },
    { name: "undefined", input: undefined, expected: [] },
    { name: "an object", input: { a: 1 }, expected: [] },
  ])("handles $name", ({ input, expected }) => {
    expect(normalisePublisherNames(input)).toEqual(expected);
  });
});

describe("parseUpdateConfig", () => {
  it("parses a github config", () => {
    const result = parseUpdateConfig(
      "provider: github\npublisherName: CN=Example\nchannel: latest\n",
      parse,
    );
    expect(result).toEqual({
      kind: "OK",
      config: { provider: "github", publisherName: "CN=Example", channel: "latest" },
    });
  });

  it("parses a generic config with a url", () => {
    const result = parseUpdateConfig(
      "provider: generic\nurl: https://example.test/feed\npublisherName: CN=Example\n",
      parse,
    );
    expect(result).toEqual({
      kind: "OK",
      config: {
        provider: "generic",
        url: "https://example.test/feed",
        publisherName: "CN=Example",
      },
    });
  });

  it("drops blank channel and url rather than passing them through", () => {
    const result = parseUpdateConfig(
      "provider: github\npublisherName: CN=Example\nchannel: '   '\nurl: ''\n",
      parse,
    );
    expect(result).toEqual({
      kind: "OK",
      config: { provider: "github", publisherName: "CN=Example" },
    });
  });

  it.each([
    { name: "null", input: null, reason: "config-missing" },
    { name: "undefined", input: undefined, reason: "config-missing" },
    { name: "empty", input: "", reason: "config-missing" },
    { name: "whitespace", input: "   \n  ", reason: "config-missing" },
  ])("skips $name as $reason", ({ input, reason }) => {
    expect(parseUpdateConfig(input, parse)).toEqual({ kind: "SKIP", reason });
  });

  it("skips unparseable yaml as config-unreadable", () => {
    const boom = vi.fn(() => {
      throw new Error("bad yaml");
    });
    expect(parseUpdateConfig("provider: [", boom)).toEqual({
      kind: "SKIP",
      reason: "config-unreadable",
    });
  });

  it.each([
    { name: "a scalar", input: "just-a-string\n" },
    { name: "a number", input: "42\n" },
    { name: "an array", input: "- a\n- b\n" },
    { name: "null document", input: "null\n" },
    { name: "an object without provider", input: "publisherName: CN=Example\n" },
    { name: "a blank provider", input: "provider: '  '\n" },
  ])("skips $name as config-invalid", ({ input }) => {
    expect(parseUpdateConfig(input, parse)).toEqual({
      kind: "SKIP",
      reason: "config-invalid",
    });
  });
});

describe("planUpdate", () => {
  const okConfig = (body: string): UpdateConfigParse =>
    parseUpdateConfig(body, parse);

  it("disables updates for a development build", () => {
    const plan = planUpdate(false, { kind: "SKIP", reason: "config-missing" });
    expect(plan).toEqual({
      enabled: false,
      reason: "not-packaged",
      publisherNames: [],
    });
  });

  it("reports not-packaged even when a config happens to parse", () => {
    const plan = planUpdate(false, okConfig("provider: github\npublisherName: CN=X\n"));
    expect(plan.enabled).toBe(false);
    expect(plan.reason).toBe("not-packaged");
  });

  /**
   * The core WP-15A rule 4 gate. electron-updater treats a missing
   * publisherName as a *successful* signature verification, so a config
   * without one must never enable the updater.
   */
  it.each([
    { name: "absent", body: "provider: github\n" },
    { name: "empty string", body: "provider: github\npublisherName: ''\n" },
    { name: "whitespace only", body: "provider: github\npublisherName: '   '\n" },
    { name: "empty array", body: "provider: github\npublisherName: []\n" },
    { name: "array of blanks", body: "provider: github\npublisherName: ['', '  ']\n" },
  ])("refuses to enable updates when publisherName is $name", ({ body }) => {
    const plan = planUpdate(true, okConfig(body));
    expect(plan.enabled).toBe(false);
    expect(plan.reason).toBe("publisher-name-missing");
    expect(plan.publisherNames).toEqual([]);
  });

  it("carries skip reasons from the parse through unchanged", () => {
    const plan = planUpdate(true, { kind: "SKIP", reason: "config-invalid" });
    expect(plan).toEqual({
      enabled: false,
      reason: "config-invalid",
      publisherNames: [],
    });
  });

  it("enables a github feed and applies the default channel", () => {
    const plan = planUpdate(true, okConfig("provider: github\npublisherName: CN=X\n"));
    expect(plan).toEqual({
      enabled: true,
      publisherNames: ["CN=X"],
      channel: DEFAULT_UPDATE_CHANNEL,
    });
  });

  it("honours an explicit channel", () => {
    const plan = planUpdate(
      true,
      okConfig("provider: github\npublisherName: CN=X\nchannel: beta\n"),
    );
    expect(plan.channel).toBe("beta");
  });

  it.each([
    { name: "upper case", provider: "GitHub" },
    { name: "surrounding whitespace", provider: "  github  " },
  ])("normalises a $name provider", ({ provider }) => {
    const plan = planUpdate(
      true,
      okConfig(`provider: "${provider}"\npublisherName: CN=X\n`),
    );
    expect(plan.enabled).toBe(true);
  });

  it("enables a generic feed only when it declares a url", () => {
    const withUrl = planUpdate(
      true,
      okConfig(
        "provider: generic\nurl: https://example.test/feed\npublisherName: CN=X\n",
      ),
    );
    expect(withUrl.enabled).toBe(true);
  });

  it("refuses a generic feed with no url", () => {
    const plan = planUpdate(
      true,
      okConfig("provider: generic\npublisherName: CN=X\n"),
    );
    expect(plan.enabled).toBe(false);
    expect(plan.reason).toBe("feed-url-missing");
  });

  it("refuses an unsupported provider", () => {
    const plan = planUpdate(
      true,
      okConfig("provider: s3\npublisherName: CN=X\n"),
    );
    expect(plan.enabled).toBe(false);
    expect(plan.reason).toBe("provider-unsupported");
  });

  it.each([
    { name: "multiple names", body: "provider: github\npublisherName: [A, B]\n", expected: ["A", "B"] },
    { name: "a single name", body: "provider: github\npublisherName: A\n", expected: ["A"] },
  ])("returns all publisher names for $name", ({ body, expected }) => {
    const plan = planUpdate(true, okConfig(body));
    expect(plan.publisherNames).toEqual(expected);
  });

  it("never throws for any skip reason", () => {
    const reasons: UpdateSkipReason[] = [
      "not-packaged",
      "config-missing",
      "config-unreadable",
      "config-invalid",
      "publisher-name-missing",
      "provider-unsupported",
      "feed-url-missing",
            "signature-verification-unsupported",
          ];
    for (const reason of reasons) {
      expect(() => describeSkipReason(reason)).not.toThrow();
      expect(describeSkipReason(reason).length).toBeGreaterThan(0);
    }
  });
});

describe("shouldOfferUpdate", () => {
  it.each([
    { name: "a newer patch", current: "1.0.0", candidate: "1.0.1", expected: true },
    { name: "a newer minor", current: "1.0.0", candidate: "1.1.0", expected: true },
    { name: "a newer major", current: "1.0.0", candidate: "2.0.0", expected: true },
    { name: "the same version", current: "1.0.0", candidate: "1.0.0", expected: false },
    { name: "an older version", current: "1.0.1", candidate: "1.0.0", expected: false },
    { name: "a much older version", current: "2.0.0", candidate: "1.0.0", expected: false },
  ])("returns $expected for $name", ({ current, candidate, expected }) => {
    expect(shouldOfferUpdate(current, candidate, compareVersions)).toBe(expected);
  });

  it.each([
    { name: "an empty current", current: "", candidate: "1.0.0", expected: false },
        { name: "an empty candidate", current: "1.0.0", candidate: "", expected: false },
        { name: "whitespace", current: "1.0.0", candidate: "   ", expected: false },
      ])("refuses when $name is given", ({ current, candidate, expected }) => {
        expect(shouldOfferUpdate(current, candidate, compareVersions)).toBe(expected);
  });

  it("refuses rather than guesses when the comparator throws", () => {
    const explosion = () => {
      throw new Error("unparseable");
    };
    expect(shouldOfferUpdate("not-a-version", "also-not", explosion)).toBe(false);
  });
});

describe("schema-version downgrade guard", () => {
  const KNOWN = [
    "20260918000000_init",
    "20261203050000_activate_title_vii_and_title_vi",
    "20261203010000_multi_pillar_and_views",
  ];
  const DROP_LEGACY = "20261203060000_drop_legacy_instrument_triage";

  describe("evaluateSchemaCompatibility", () => {
    it("is compatible with an empty database and lists every known migration as pending, sorted", () => {
      expect(evaluateSchemaCompatibility([], KNOWN)).toEqual({
        kind: "COMPATIBLE",
        pending: [
          "20260918000000_init",
          "20261203010000_multi_pillar_and_views",
          "20261203050000_activate_title_vii_and_title_vi",
        ],
      });
    });

    it("is compatible when the database is behind the binary (normal upgrade)", () => {
      expect(evaluateSchemaCompatibility(["20260918000000_init"], KNOWN)).toEqual({
        kind: "COMPATIBLE",
        pending: [
          "20261203010000_multi_pillar_and_views",
          "20261203050000_activate_title_vii_and_title_vi",
        ],
      });
    });

    it("is compatible with nothing pending when the database matches the binary", () => {
      expect(evaluateSchemaCompatibility(KNOWN, KNOWN)).toEqual({
        kind: "COMPATIBLE",
        pending: [],
      });
    });

    it("refuses a post-Phase-5 database opened by a pre-Phase-5 binary", () => {
      expect(evaluateSchemaCompatibility([...KNOWN, DROP_LEGACY], KNOWN)).toEqual({
        kind: "DATABASE_NEWER",
        unknownMigrations: [DROP_LEGACY],
        newestKnownMigration: "20261203050000_activate_title_vii_and_title_vi",
      });
    });

    it("refuses an unknown migration even when it sorts before the newest known one", () => {
      const result = evaluateSchemaCompatibility(
        [...KNOWN, "20261001000000_hotfix_from_newer_build"],
        KNOWN,
      );
      expect(result.kind).toBe("DATABASE_NEWER");
      expect(result.kind === "DATABASE_NEWER" && result.unknownMigrations).toEqual([
        "20261001000000_hotfix_from_newer_build",
      ]);
    });

    it("reports every unknown migration, sorted and de-duplicated", () => {
      const result = evaluateSchemaCompatibility(
        ["z_later", DROP_LEGACY, DROP_LEGACY, "20260918000000_init"],
        KNOWN,
      );
      expect(result).toEqual({
        kind: "DATABASE_NEWER",
        unknownMigrations: [DROP_LEGACY, "z_later"],
        newestKnownMigration: "20261203050000_activate_title_vii_and_title_vi",
      });
    });

    it("refuses any applied migration when the binary ships none", () => {
      expect(evaluateSchemaCompatibility(["20260918000000_init"], [])).toEqual({
        kind: "DATABASE_NEWER",
        unknownMigrations: ["20260918000000_init"],
        newestKnownMigration: null,
      });
    });

    it("accepts any iterable (e.g. the Set read from _local_migrations)", () => {
      expect(
        evaluateSchemaCompatibility(new Set(KNOWN), new Set(KNOWN)).kind,
      ).toBe("COMPATIBLE");
    });

    it("knows the current checked-in migrations, including the Phase 5 drop", () => {
      const dir = path.resolve(process.cwd(), "prisma", "migrations");
      const shipped = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
      expect(shipped).toContain(DROP_LEGACY);
      expect(evaluateSchemaCompatibility(shipped, shipped).kind).toBe("COMPATIBLE");
      // A binary built before Phase 5 must refuse the database this build writes.
      const prePhase5 = shipped.filter((name) => name !== DROP_LEGACY);
      expect(evaluateSchemaCompatibility(shipped, prePhase5)).toMatchObject({
        kind: "DATABASE_NEWER",
        unknownMigrations: [DROP_LEGACY],
      });
    });
  });

  describe("user-facing messaging", () => {
    it("tells the user to upgrade the desktop app and that data was not changed", () => {
      const message = describeSchemaDowngrade([DROP_LEGACY]);
      expect(message).toMatch(/newer version of this app/);
      expect(message).toMatch(/install the latest version of the desktop app/i);
      expect(message).toMatch(/has not been changed/);
      expect(message).toContain(DROP_LEGACY);
    });

    it("still gives the upgrade instruction without migration names", () => {
      const message = describeSchemaDowngrade([]);
      expect(message).toMatch(/install the latest version/i);
      expect(message).not.toContain("()");
    });
  });

  describe("stderr report round-trip", () => {
    it("formats a single marker line that parses back to the same names", () => {
      const line = formatSchemaDowngradeReport([DROP_LEGACY, "z_later"]);
      expect(line.startsWith(SCHEMA_DOWNGRADE_MARKER)).toBe(true);
      expect(line).not.toContain("\n");
      expect(parseSchemaDowngradeReport(line)).toEqual([DROP_LEGACY, "z_later"]);
    });

    it("finds the report inside a shell startup error carrying a stderr tail", () => {
      const message =
        "Local server exited prematurely (code=78, signal=null): some log\n" +
        `${formatSchemaDowngradeReport([DROP_LEGACY])}\n`;
      expect(parseSchemaDowngradeReport(message)).toEqual([DROP_LEGACY]);
    });

    it("returns null when there is no report", () => {
      expect(parseSchemaDowngradeReport(undefined)).toBeNull();
      expect(parseSchemaDowngradeReport(null)).toBeNull();
      expect(parseSchemaDowngradeReport("")).toBeNull();
      expect(
        parseSchemaDowngradeReport("Local server exited prematurely (code=1): EACCES"),
      ).toBeNull();
    });

    it("treats a marker with a missing or malformed payload as a downgrade with no names", () => {
      expect(parseSchemaDowngradeReport(SCHEMA_DOWNGRADE_MARKER)).toEqual([]);
      expect(parseSchemaDowngradeReport(`${SCHEMA_DOWNGRADE_MARKER} {not json}`)).toEqual([]);
      expect(
        parseSchemaDowngradeReport(`${SCHEMA_DOWNGRADE_MARKER} {"unknownMigrations":"x"}`),
      ).toEqual([]);
      expect(
        parseSchemaDowngradeReport(
          `${SCHEMA_DOWNGRADE_MARKER} {"unknownMigrations":["a",1,null,"b"]}`,
        ),
      ).toEqual(["a", "b"]);
    });

    it("parses through CRLF, wrapping newlines, and surrounding log noise", () => {
      const report = formatSchemaDowngradeReport([DROP_LEGACY]);
      const crlfWrapped =
        "Local server exited prematurely (code=78, signal=null):\r\n" +
        `${report}\r\n` +
        "[local-server] leftover line\r\n";
      expect(parseSchemaDowngradeReport(crlfWrapped)).toEqual([DROP_LEGACY]);

      const jsonOnNextLine = `${SCHEMA_DOWNGRADE_MARKER}\r\n${JSON.stringify({
        unknownMigrations: [DROP_LEGACY],
      })}`;
      expect(parseSchemaDowngradeReport(jsonOnNextLine)).toEqual([DROP_LEGACY]);

      const noisy =
        "pglog: extension pg_trgm loaded\n" +
        `note: ${report}\n` +
        `{"unrelated":true}\n`;
      expect(parseSchemaDowngradeReport(noisy)).toEqual([DROP_LEGACY]);
    });

    it("does not treat a longer identifier or unrelated JSON as a report", () => {
      expect(parseSchemaDowngradeReport(`${SCHEMA_DOWNGRADE_MARKER}_CHECK failed`)).toBeNull();
      expect(parseSchemaDowngradeReport(`NOT_${SCHEMA_DOWNGRADE_MARKER}`)).toBeNull();
      expect(
        parseSchemaDowngradeReport(
          `${SCHEMA_DOWNGRADE_MARKER}_V2 {"unknownMigrations":["should-not-parse"]}`,
        ),
      ).toBeNull();
    });

    it("prefers a later well-formed report over an earlier malformed marker line", () => {
      const text =
        `${SCHEMA_DOWNGRADE_MARKER} {not json}\n` +
        `${formatSchemaDowngradeReport([DROP_LEGACY])}\n`;
      expect(parseSchemaDowngradeReport(text)).toEqual([DROP_LEGACY]);
    });

    it("uses reserved exit code 78 when stderr truncation loses the marker", () => {
      const report = formatSchemaDowngradeReport([DROP_LEGACY]);
      expect(
        parseSchemaDowngradeStartupError(
          `Local server exited prematurely (code=78, signal=null): ${report}`,
        ),
      ).toEqual([DROP_LEGACY]);
      expect(
        parseSchemaDowngradeStartupError(
          "Local server exited prematurely (code=78, signal=null): TITLEIX_SCHEMA_DOWNGR",
        ),
      ).toEqual([]);
      expect(parseSchemaDowngradeStartupError("child failed with exit code: 78")).toEqual([]);
    });

    it("does not infer a downgrade from other or partially matching exit codes", () => {
      expect(
        parseSchemaDowngradeStartupError("Local server exited prematurely (code=1)"),
      ).toBeNull();
      expect(
        parseSchemaDowngradeStartupError("Local server exited prematurely (code=780)"),
      ).toBeNull();
      expect(parseSchemaDowngradeStartupError("notcode=78")).toBeNull();
    });
  });

  describe("SchemaDowngradeError", () => {
    it("carries the names and a parseable, user-readable message", () => {
      const err = new SchemaDowngradeError([DROP_LEGACY], "20261203050000_x");
      expect(err).toBeInstanceOf(Error);
      expect(err.name).toBe("SchemaDowngradeError");
      expect(err.unknownMigrations).toEqual([DROP_LEGACY]);
      expect(err.newestKnownMigration).toBe("20261203050000_x");
      expect(parseSchemaDowngradeReport(err.message)).toEqual([DROP_LEGACY]);
      expect(err.message).toContain(describeSchemaDowngrade([DROP_LEGACY]));
    });
  });

  describe("packaged local server (scripts/local-server-entry.cjs) stays in sync", () => {
    const source = fs.readFileSync(
      path.resolve(process.cwd(), "scripts", "local-server-entry.cjs"),
      "utf8",
    );

    it("uses the same marker and exit code", () => {
      expect(source).toContain(`const SCHEMA_DOWNGRADE_MARKER = "${SCHEMA_DOWNGRADE_MARKER}";`);
      expect(source).toContain(
        `const SCHEMA_DOWNGRADE_EXIT_CODE = ${SCHEMA_DOWNGRADE_EXIT_CODE};`,
      );
    });

    it("checks for unknown applied migrations before applying any", () => {
      const guard = source.indexOf("throw new SchemaDowngradeError(unknownMigrations)");
      const applyLoop = source.indexOf("for (const dirName of dirs)");
      expect(guard).toBeGreaterThan(0);
      expect(applyLoop).toBeGreaterThan(guard);
      expect(source).toContain("process.exit(SCHEMA_DOWNGRADE_EXIT_CODE)");
      expect(source).toMatch(/const known = \[\.\.\.new Set\(dirs\)\]\.sort\(\)/);
    });

    it("flushes the stderr report before exiting", () => {
      expect(source).toMatch(
        /process\.stderr\.write\([\s\S]+?,\s*\(\)\s*=>\s*\{\s*process\.exit\(SCHEMA_DOWNGRADE_EXIT_CODE\);\s*\}\s*\)/,
      );
    });
  });
});
