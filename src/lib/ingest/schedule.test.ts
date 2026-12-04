import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RawInstrument } from "@/lib/ingest";
import type { CandidateScan } from "@/lib/ingest/candidate-filter";

const { congressFetch, openStatesFetch, legiscanFetch, masterListFetch, sourceConflicts, runIngest, recordSkippedIngest } =
  vi.hoisted(() => ({
    congressFetch: vi.fn(),
    openStatesFetch: vi.fn(),
    legiscanFetch: vi.fn(),
    masterListFetch: vi.fn(),
    sourceConflicts: vi.fn(),
    runIngest: vi.fn(),
    recordSkippedIngest: vi.fn(),
  }));

vi.mock("@/lib/ingest/congress", () => ({
  congressAdapter: { name: "congress.gov", fetch: congressFetch },
}));
vi.mock("@/lib/ingest/openstates", () => ({
  openStatesAdapter: { name: "openstates", fetch: openStatesFetch },
}));
vi.mock("@/lib/ingest/legiscan", async (importOriginal) => ({
  ...await importOriginal<typeof import("./legiscan")>(),
  legiScanAdapter: { name: "legiscan", fetch: legiscanFetch },
  fetchLegiScanMasterList: masterListFetch,
}));
vi.mock("@/lib/ingest/source-policy", async (importOriginal) => ({
  ...await importOriginal<typeof import("./source-policy")>(),
  findSourceConflicts: sourceConflicts,
}));
vi.mock("@/lib/ingest/pipeline", () => ({
  runIngest,
  recordSkippedIngest,
  getLastSuccessfulRunAt: vi.fn(),
  getLastSuccessfulRun: vi.fn(),
  classifyIngestError: (error: unknown) =>
    error instanceof Error && /is not set/.test(error.message)
      ? "MissingApiKey"
      : "Unknown",
}));

import {
  decodeIngestCursor,
  decodeLegiScanCursor,
  encodeIngestCursor,
  legiScanCursor,
  planScan,
  CONGRESS_PAGE_SIZE,
  DEFAULT_MAX_PAGES_PER_SOURCE,
  DEFAULT_OPENSTATES_CAP,
  OPENSTATES_PAGE_DELAY_MS,
  OPENSTATES_PAGE_SIZE,
  findSourceOverlap,
  fetchCongressUntilCap,
  fetchLegiScanUntilCap,
  fetchOpenStatesUntilCap,
  runScheduledIngest,
  scanForCandidates,
  scheduledIngestConfigFromEnv,
  toCongressDateTime,
  warnIfIncompleteScan,
  toOpenStatesDateTime,
  type ScheduleDeps,
  type ScheduledIngestConfig,
} from "./schedule";

function bill(identifier: string, title = "Highway funding authorization"): RawInstrument {
  return {
    jurisdictionCode: "US",
    type: "BILL",
    identifier,
    title,
    status: "PROPOSED",
    introducedAt: null,
    passedAt: null,
    effectiveAt: null,
    sourceUrl: null,
    rawSummary: null,
  };
}

function match(identifier: string): RawInstrument {
  return bill(identifier, "Title IX athletics eligibility");
}

/** A full page of non-matching rows. */
function noise(prefix: string, size: number): RawInstrument[] {
  return Array.from({ length: size }, (_, i) => bill(`${prefix}-${i}`));
}

const noSleep = vi.fn(async () => {});

function deps(overrides: Partial<ScheduleDeps> = {}): ScheduleDeps {
  return {
    sleep: noSleep,
    lastSuccessfulRunAt: vi.fn(async () => null),
    ...overrides,
  };
}

function config(overrides: Partial<ScheduledIngestConfig> = {}): ScheduledIngestConfig {
  return {
    congress: 119,
    congressCap: 10,
    openStatesJurisdictions: [],
    openStatesCap: 10,
    legiscanCap: 10,
    maxPagesPerSource: 5,
    ...overrides,
  };
}

const RUN_STARTED_AT = new Date("2026-12-01T00:00:00Z");

const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

beforeEach(() => {
  vi.clearAllMocks();
  sourceConflicts.mockResolvedValue([]);
  masterListFetch.mockResolvedValue({ masterlist: { session: { session_id: 1541, state_id: 5 } } });
  runIngest.mockImplementation(
    async (
      _source: string,
      fetchCandidates: (run: { id: string; startedAt: Date }) => Promise<
        CandidateScan & { stopReason?: string | null; cursorAt?: string | null }
      >
    ) => {
      const scan = await fetchCandidates({ id: "run-1", startedAt: RUN_STARTED_AT });
      const { kept, scanned } = scan;
      return {
        total: scanned,
        upserted: kept.length,
        skipped: 0,
        dropped: scanned - kept.length,
        runId: "run-1",
        stopReason: scan.stopReason ?? null,
        cursorAt: scan.cursorAt ?? null,
        pillarCounts: {},
      };
    }
  );
});

describe("scheduledIngestConfigFromEnv", () => {
  it("uses explicit caps and the default OpenStates list", () => {
    const previous = { ...process.env };
    delete process.env.INGEST_OPENSTATES_JURISDICTIONS;
    delete process.env.LEGISCAN_SESSION_ID;
    delete process.env.INGEST_MAX_PAGES;
    process.env.INGEST_CONGRESS = "119";
    process.env.INGEST_CONGRESS_LIMIT = "80";
    const config = scheduledIngestConfigFromEnv();
    expect(config.congressCap).toBe(80);
    expect(config.openStatesJurisdictions).toEqual(["ca", "tx"]);
    expect(config.legiscanSessionId).toBeUndefined();
    expect(config.maxPagesPerSource).toBe(DEFAULT_MAX_PAGES_PER_SOURCE);
    process.env = previous;
  });

  it("reads the page budget from INGEST_MAX_PAGES", () => {
    const previous = { ...process.env };
    process.env.INGEST_MAX_PAGES = "7";
    expect(scheduledIngestConfigFromEnv().maxPagesPerSource).toBe(7);
    process.env = previous;
  });
});

describe("date formats", () => {
  const at = new Date("2026-11-12T08:30:15.123Z");

  it("formats Congress.gov fromDateTime as YYYY-MM-DDTHH:MM:SSZ", () => {
    expect(toCongressDateTime(at)).toBe("2026-11-12T08:30:15Z");
  });

  it("formats OpenStates updated_since without Z or milliseconds", () => {
    expect(toOpenStatesDateTime(at)).toBe("2026-11-12T08:30:15");
  });
});

describe("scanForCandidates", () => {
  it("keeps matches that only appear on page 4 of 5", async () => {
    const fetchPage = vi.fn(async (i: number) =>
      i === 3 ? [...noise("p4", 48), match("m-1"), match("m-2")] : noise(`p${i + 1}`, 50)
    );

    const scan = await scanForCandidates({
      fetchPage,
      pageSize: 50,
      cap: 50,
      maxPages: 5,
    });

    expect(scan.kept.map((r) => r.identifier)).toEqual(["m-1", "m-2"]);
    expect(scan.scanned).toBe(250);
    expect(scan.stopReason).toBe("page_budget");
  });

  it("stops at the page budget even when nothing matches", async () => {
    const fetchPage = vi.fn(async (i: number) => noise(`p${i}`, 20));

    const scan = await scanForCandidates({
      fetchPage,
      pageSize: 20,
      cap: 50,
      maxPages: 3,
    });

    expect(fetchPage).toHaveBeenCalledTimes(3);
    expect(scan).toMatchObject({ kept: [], scanned: 60, pages: 3, stopReason: "page_budget" });
  });

  it("stops once kept rows reach the cap and makes no further request", async () => {
    const fetchPage = vi.fn(async (i: number) => [
      match(`m-${i}-a`),
      match(`m-${i}-b`),
      ...noise(`p${i}`, 18),
    ]);

    const scan = await scanForCandidates({
      fetchPage,
      pageSize: 20,
      cap: 3,
      maxPages: 10,
    });

    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(scan.kept).toHaveLength(3);
    expect(scan.stopReason).toBe("cap_reached");
  });

  it("stops on a short page", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce(noise("p1", 20))
      .mockResolvedValueOnce([match("m-1")]);

    const scan = await scanForCandidates({
      fetchPage,
      pageSize: 20,
      cap: 50,
      maxPages: 10,
    });

    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(scan).toMatchObject({ scanned: 21, stopReason: "exhausted" });
  });

  it("reports exhausted on an empty first page without warning", async () => {
    const fetchPage = vi.fn().mockResolvedValue([]);

    const scan = await scanForCandidates({
      fetchPage,
      pageSize: 10,
      cap: 5,
      maxPages: 3,
      source: "test:empty",
    });

    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(scan).toMatchObject({ pages: 1, scanned: 0, kept: [], stopReason: "exhausted" });
    expect(warn).not.toHaveBeenCalled();
  });

  it("waits between pages through the injected sleep, not before the first", async () => {
    const sleep = vi.fn(async () => {});
    const fetchPage = vi.fn(async (i: number) => noise(`p${i}`, 20));

    await scanForCandidates({
      fetchPage,
      pageSize: 20,
      cap: 50,
      maxPages: 3,
      delayMs: 1_000,
      sleep,
    });

    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(1_000);
  });
});

describe("scanForCandidates stopReason", () => {
  it("reports exhausted on a short page and does not warn", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce([match("m-1"), ...noise("p1", 9)])
      .mockResolvedValueOnce([match("m-2")]);

    const scan = await scanForCandidates({
      fetchPage,
      pageSize: 10,
      cap: 50,
      maxPages: 10,
      source: "test:exhausted",
    });

    expect(scan).toMatchObject({ pages: 2, scanned: 11, stopReason: "exhausted" });
    expect(scan.kept).toHaveLength(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it("reports exhausted when a short page fills the cap exactly with nothing left over", async () => {
    const fetchPage = vi.fn().mockResolvedValueOnce([match("m-1"), match("m-2")]);

    const scan = await scanForCandidates({ fetchPage, pageSize: 10, cap: 2, maxPages: 5 });

    expect(scan.stopReason).toBe("exhausted");
    expect(warn).not.toHaveBeenCalled();
  });

  it("reports cap_reached when candidates were left behind and warns with structured fields", async () => {
    const fetchPage = vi.fn(async (i: number) => [
      match(`m-${i}-a`),
      match(`m-${i}-b`),
      ...noise(`p${i}`, 8),
    ]);

    const scan = await scanForCandidates({
      fetchPage,
      pageSize: 10,
      cap: 3,
      maxPages: 10,
      source: "test:cap",
    });

    expect(scan).toMatchObject({ pages: 2, scanned: 20, stopReason: "cap_reached" });
    expect(scan.kept).toHaveLength(3);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("[ingest:test:cap]"),
      expect.objectContaining({
        event: "ingest.scan.incomplete",
        source: "test:cap",
        stopReason: "cap_reached",
        pages: 2,
        scanned: 20,
        kept: 3,
        cap: 3,
        maxPages: 10,
      })
    );
  });

  it("reports cap_reached when a full page fills the cap exactly", async () => {
    const fetchPage = vi.fn(async () => [match("m-a"), match("m-b"), ...noise("p", 8)]);

    const scan = await scanForCandidates({ fetchPage, pageSize: 10, cap: 2, maxPages: 10 });

    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(scan.stopReason).toBe("cap_reached");
  });

  it("reports page_budget when every page in the budget was full and warns", async () => {
    const fetchPage = vi.fn(async (i: number) => [match(`m-${i}`), ...noise(`p${i}`, 9)]);

    const scan = await scanForCandidates({
      fetchPage,
      pageSize: 10,
      cap: 50,
      maxPages: 3,
      source: "test:budget",
    });

    expect(fetchPage).toHaveBeenCalledTimes(3);
    expect(scan).toMatchObject({ pages: 3, scanned: 30, stopReason: "page_budget" });
    expect(scan.kept).toHaveLength(3);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("page_budget"),
      expect.objectContaining({ source: "test:budget", stopReason: "page_budget" })
    );
  });

  it("labels Congress and OpenStates warnings with their source", async () => {
    congressFetch.mockResolvedValue(noise("c", CONGRESS_PAGE_SIZE));
    await fetchCongressUntilCap(119, 100, { maxPages: 1 });
    expect(warn).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ source: "congress.gov:119", stopReason: "page_budget" })
    );

    openStatesFetch.mockResolvedValue(noise("o", OPENSTATES_PAGE_SIZE));
    await fetchOpenStatesUntilCap("ca", 50, { maxPages: 1, sleep: noSleep });
    expect(warn).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ source: "openstates:ca", stopReason: "page_budget" })
    );
  });

  it("warnIfIncompleteScan is silent for exhausted scans", () => {
    warnIfIncompleteScan(
      "x",
      { kept: [], scanned: 0, pages: 1, stopReason: "exhausted" },
      { cap: 1, maxPages: 1 }
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it("warnIfIncompleteScan does not throw when optional scan fields are missing", () => {
    warnIfIncompleteScan("x", { stopReason: "cap_reached" }, { cap: 2 });
    expect(warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        source: "x",
        stopReason: "cap_reached",
        pages: 0,
        scanned: 0,
        kept: 0,
        cap: 2,
        maxPages: 0,
      })
    );
  });

  it("reports page_budget without fetching when maxPages is 0", async () => {
    const fetchPage = vi.fn(async () => [match("m-1")]);
    const scan = await scanForCandidates({
      fetchPage,
      pageSize: 10,
      cap: 5,
      maxPages: 0,
      source: "test:pages0",
    });
    expect(fetchPage).not.toHaveBeenCalled();
    expect(scan).toMatchObject({ pages: 0, scanned: 0, stopReason: "page_budget" });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("page_budget"),
      expect.objectContaining({ source: "test:pages0", maxPages: 0 })
    );
  });

  it("reports cap_reached without fetching when cap is 0", async () => {
    const fetchPage = vi.fn(async () => [match("m-1")]);
    const scan = await scanForCandidates({
      fetchPage,
      pageSize: 10,
      cap: 0,
      maxPages: 5,
      source: "test:cap0",
    });
    expect(fetchPage).not.toHaveBeenCalled();
    expect(scan).toMatchObject({ pages: 0, kept: [], stopReason: "cap_reached" });
    expect(warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ source: "test:cap0", stopReason: "cap_reached", cap: 0 })
    );
  });
});

describe("fetchCongressUntilCap", () => {
  it("pages by offset at the documented maximum page size", async () => {
    congressFetch
      .mockResolvedValueOnce(noise("a", CONGRESS_PAGE_SIZE))
      .mockResolvedValueOnce([match("m-1")]);

    const scan = await fetchCongressUntilCap(119, 100, { maxPages: 20 });

    expect(scan.kept).toHaveLength(1);
    expect(scan.scanned).toBe(CONGRESS_PAGE_SIZE + 1);
    expect(congressFetch).toHaveBeenNthCalledWith(1, {
      congress: 119,
      limit: CONGRESS_PAGE_SIZE,
      offset: 0,
    });
    expect(congressFetch).toHaveBeenNthCalledWith(2, {
      congress: 119,
      limit: CONGRESS_PAGE_SIZE,
      offset: CONGRESS_PAGE_SIZE,
    });
  });

  it("passes fromDateTime when a previous run exists", async () => {
    congressFetch.mockResolvedValue([]);
    await fetchCongressUntilCap(119, 100, {
      maxPages: 20,
      since: new Date("2026-11-11T12:00:00.500Z"),
    });
    expect(congressFetch).toHaveBeenCalledWith({
      congress: 119,
      limit: CONGRESS_PAGE_SIZE,
      offset: 0,
      fromDateTime: "2026-11-11T12:00:00Z",
    });
  });
});

describe("fetchOpenStatesUntilCap", () => {
  it("finds matches on page 4 that the default cap used to cut off", async () => {
    // Each page returns as many rows as requested; only page 4 has matches.
    openStatesFetch.mockImplementation(async (opts: { page: number; limit: number }) =>
      opts.page === 4
        ? [match("ca-match"), ...noise("p4", opts.limit - 1)]
        : noise(`p${opts.page}`, opts.limit)
    );

    const scan = await fetchOpenStatesUntilCap("ca", DEFAULT_OPENSTATES_CAP, {
      maxPages: DEFAULT_MAX_PAGES_PER_SOURCE,
      sleep: noSleep,
    });

    expect(scan.kept.map((r) => r.identifier)).toContain("ca-match");
  });

  it("requests newest-updated first at the vendor's page size and waits between pages", async () => {
    openStatesFetch
      .mockResolvedValueOnce(noise("p1", OPENSTATES_PAGE_SIZE))
      .mockResolvedValueOnce([match("m-1")]);
    const sleep = vi.fn(async () => {});

    await fetchOpenStatesUntilCap("ca", 80, { maxPages: 20, sleep });

    expect(openStatesFetch).toHaveBeenNthCalledWith(1, {
      jurisdiction: "ca",
      limit: OPENSTATES_PAGE_SIZE,
      page: 1,
      sort: "updated_desc",
    });
    expect(openStatesFetch).toHaveBeenNthCalledWith(2, {
      jurisdiction: "ca",
      limit: OPENSTATES_PAGE_SIZE,
      page: 2,
      sort: "updated_desc",
    });
    expect(sleep).toHaveBeenCalledWith(OPENSTATES_PAGE_DELAY_MS);
  });

  it("passes updatedSince only when a previous run exists", async () => {
    openStatesFetch.mockResolvedValue([]);
    await fetchOpenStatesUntilCap("ca", 80, {
      maxPages: 20,
      sleep: noSleep,
      since: new Date("2026-11-11T12:00:00Z"),
    });
    expect(openStatesFetch).toHaveBeenCalledWith(
      expect.objectContaining({ updatedSince: "2026-11-11T12:00:00" })
    );
  });
});

describe("fetchLegiScanUntilCap", () => {
  it("keeps a match at position 5,000 of the master list", async () => {
    // Honour `limit` like the real adapter does, so a pre-filter cap would
    // truncate the list before the match is seen.
    legiscanFetch.mockImplementation(async (opts: { limit?: number }) => {
      const rows = [...noise("ls", 4_999), match("CA-AB5000"), ...noise("tail", 1_000)];
      return opts.limit ? rows.slice(0, opts.limit) : rows;
    });

    const scan = await fetchLegiScanUntilCap("1541", 100);

    expect(legiscanFetch).toHaveBeenCalledWith({ id: "1541" });
    expect(scan.kept.map((r) => r.identifier)).toEqual(["CA-AB5000"]);
    expect(scan.scanned).toBe(6_000);
  });

  it("applies the cap to kept rows after filtering", async () => {
    legiscanFetch.mockResolvedValue([
      ...noise("ls", 10),
      ...Array.from({ length: 5 }, (_, i) => match(`m-${i}`)),
    ]);

    const scan = await fetchLegiScanUntilCap("1541", 2);

    expect(scan.kept.map((r) => r.identifier)).toEqual(["m-0", "m-1"]);
    expect(scan.scanned).toBe(15);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("[ingest:legiscan]"),
      expect.objectContaining({
        source: "legiscan",
        stopReason: "cap_reached",
        kept: 2,
        cap: 2,
        scanned: 15,
      })
    );
  });

  it("does not warn when the LegiScan master list fits under the cap", async () => {
    legiscanFetch.mockResolvedValue([match("m-1")]);
    await fetchLegiScanUntilCap("1541", 2);
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps nothing but warns when a zero cap truncated matches", async () => {
    legiscanFetch.mockResolvedValue([match("m-1"), match("m-2")]);

    const scan = await fetchLegiScanUntilCap("1541", 0);

    expect(scan.kept).toEqual([]);
    expect(scan.scanned).toBe(2);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("[ingest:legiscan]"),
      expect.objectContaining({
        source: "legiscan",
        stopReason: "cap_reached",
        kept: 0,
        cap: 0,
        scanned: 2,
      })
    );
  });

  it("treats a negative cap like zero instead of slicing off the tail", async () => {
    legiscanFetch.mockResolvedValue([match("m-1"), match("m-2")]);

    const scan = await fetchLegiScanUntilCap("1541", -2);

    expect(scan.kept).toEqual([]);
    expect(scan.scanned).toBe(2);
  });
});

describe("runScheduledIngest", () => {
  it("requires a LegiScan session id and still runs the other sources", async () => {
    congressFetch.mockResolvedValue([match("c-1")]);
    openStatesFetch.mockResolvedValue([match("o-1")]);

    const results = await runScheduledIngest(
      config({ openStatesJurisdictions: ["ca"] }),
      deps()
    );

    expect(recordSkippedIngest).toHaveBeenCalledWith("legiscan", "MissingSessionId");
    expect(legiscanFetch).not.toHaveBeenCalled();
    expect(results.map((r) => r.source)).toEqual([
      "congress.gov:119",
      "openstates:ca",
      "legiscan",
    ]);
    expect(results[2]).toMatchObject({ ok: false, errorClass: "MissingSessionId" });
  });

  it("passes the session id to LegiScan without a pre-filter limit", async () => {
    congressFetch.mockResolvedValue([]);
    legiscanFetch.mockResolvedValue([match("l-1")]);

    await runScheduledIngest(config({ legiscanSessionId: "1541", legiscanCap: 25 }), deps());

    expect(masterListFetch).toHaveBeenCalledWith({ id: "1541" });
  });

  it("uses each source's last successful run as its since-filter", async () => {
    congressFetch.mockResolvedValue([]);
    openStatesFetch.mockResolvedValue([]);
    const lastSuccessfulRunAt = vi.fn(async (source: string) =>
      source === "openstates:ca" ? new Date("2026-11-11T12:00:00Z") : null
    );

    await runScheduledIngest(
      config({ openStatesJurisdictions: ["ca"] }),
      deps({ lastSuccessfulRunAt })
    );

    expect(lastSuccessfulRunAt).toHaveBeenCalledWith("congress.gov:119");
    expect(lastSuccessfulRunAt).toHaveBeenCalledWith("openstates:ca");
    // No previous Congress run: no filter.
    expect(congressFetch).toHaveBeenCalledWith(
      expect.not.objectContaining({ fromDateTime: expect.anything() })
    );
    expect(openStatesFetch).toHaveBeenCalledWith(
      expect.objectContaining({ updatedSince: "2026-11-11T12:00:00" })
    );
  });

  it("reports scanned and kept so dropped stays meaningful", async () => {
    congressFetch.mockResolvedValue([match("c-1"), bill("c-2"), bill("c-3")]);

    const [congress] = await runScheduledIngest(config(), deps());

    expect(congress.result).toMatchObject({ total: 3, upserted: 1, dropped: 2 });
  });
});


it("skips overlapping LegiScan before calling its adapter or writing instruments", async () => {
  congressFetch.mockResolvedValue([]);
  openStatesFetch.mockResolvedValue([]);
  const results = await runScheduledIngest(config({ openStatesJurisdictions: ["ca"], legiscanSessionId: "1541" }), deps());
  expect(legiscanFetch).not.toHaveBeenCalled();
  expect(runIngest.mock.calls.map(([source]) => source)).not.toContain("legiscan");
  expect(recordSkippedIngest).toHaveBeenCalledWith("legiscan", "SourceOverlap");
  expect(results.at(-1)).toMatchObject({ ok: false, errorClass: "SourceOverlap" });
});


it("finds source overlap case-insensitively without duplicates", () => {
  expect(findSourceOverlap(config({ openStatesJurisdictions: ["ca", "CA"] }), " Ca ")).toEqual(["CA"]);
  expect(findSourceOverlap(config({ openStatesJurisdictions: ["tx"] }), "CA")).toEqual([]);
  expect(findSourceOverlap(config(), "CA")).toEqual([]);
});

it("refuses an OpenStates state already owned by LegiScan before fetching", async () => {
  congressFetch.mockResolvedValue([]);
  sourceConflicts.mockImplementation(async (source: string) => source === "openstates" ? ["CA"] : []);
  const results = await runScheduledIngest(config({ openStatesJurisdictions: ["ca"] }), deps());
  expect(openStatesFetch).not.toHaveBeenCalled();
  expect(recordSkippedIngest).toHaveBeenCalledWith("openstates:ca", "SourceOverlap");
  expect(results[1].errorClass).toBe("SourceOverlap");
});

it("refuses LegiScan when persisted OpenStates rows own its state", async () => {
  congressFetch.mockResolvedValue([]);
  sourceConflicts.mockImplementation(async (source: string) => source === "legiscan" ? ["CA"] : []);
  await runScheduledIngest(config({ legiscanSessionId: "1541" }), deps());
  expect(recordSkippedIngest).toHaveBeenCalledWith("legiscan", "SourceOverlap");
  expect(runIngest.mock.calls.map(([source]) => source)).not.toContain("legiscan");
});

it("does not start LegiScan writes when session state cannot be established", async () => {
  congressFetch.mockResolvedValue([]);
  masterListFetch.mockResolvedValue({ masterlist: { session: { session_id: 1541 } } });
  const results = await runScheduledIngest(config({ legiscanSessionId: "1541" }), deps());
  expect(results.at(-1)?.ok).toBe(false);
  expect(runIngest.mock.calls.map(([source]) => source)).not.toContain("legiscan");
  expect(legiscanFetch).not.toHaveBeenCalled();
});

describe("ingest resume cursors", () => {
  it("round-trips a cursor and rejects malformed ones", () => {
    const raw = encodeIngestCursor({
      windowStart: "2026-11-30T00:00:00.000Z",
      since: "2026-11-29T00:00:00.000Z",
      next: { page: 3, skip: 2 },
    });
    expect(decodeIngestCursor(raw)).toEqual({
      v: 1,
      windowStart: "2026-11-30T00:00:00.000Z",
      since: "2026-11-29T00:00:00.000Z",
      next: { page: 3, skip: 2 },
    });
    expect(decodeIngestCursor("not json")).toBeNull();
    expect(decodeIngestCursor(JSON.stringify({ v: 2, windowStart: "x" }))).toBeNull();
    expect(decodeIngestCursor(null)).toBeNull();
    expect(
      decodeIngestCursor(
        JSON.stringify({ v: 1, windowStart: "2026-11-30T00:00:00Z", next: { page: -1, skip: 0 } })
      )?.next
    ).toBeNull();
  });

  it("plans a fresh scan from the legacy start time when no cursor exists", async () => {
    const started = new Date("2026-11-20T00:00:00Z");
    const plan = await planScan("congress.gov:119", RUN_STARTED_AT, {
      lastSuccessfulRunAt: vi.fn(),
      lastSuccessfulRun: vi.fn(async () => ({ startedAt: started, cursorAt: null })),
    });
    expect(plan).toEqual({
      since: started,
      startPage: 0,
      skipCandidates: 0,
      windowStart: RUN_STARTED_AT,
    });
  });

  it("resumes an incomplete window at the stored page with the same since", async () => {
    const cursorAt = encodeIngestCursor({
      windowStart: "2026-11-25T00:00:00.000Z",
      since: "2026-11-24T00:00:00.000Z",
      next: { page: 4, skip: 1 },
    });
    const plan = await planScan("x", RUN_STARTED_AT, {
      lastSuccessfulRunAt: vi.fn(),
      lastSuccessfulRun: vi.fn(async () => ({
        startedAt: new Date("2026-11-30T00:00:00Z"),
        cursorAt,
      })),
    });
    expect(plan).toEqual({
      since: new Date("2026-11-24T00:00:00.000Z"),
      startPage: 4,
      skipCandidates: 1,
      windowStart: new Date("2026-11-25T00:00:00.000Z"),
    });
  });

  it("starts the next window at the chain start once a window completes", async () => {
    const cursorAt = encodeIngestCursor({
      windowStart: "2026-11-25T00:00:00.000Z",
      since: "2026-11-24T00:00:00.000Z",
      next: null,
    });
    const plan = await planScan("x", RUN_STARTED_AT, {
      lastSuccessfulRunAt: vi.fn(),
      lastSuccessfulRun: vi.fn(async () => ({
        startedAt: new Date("2026-11-30T00:00:00Z"),
        cursorAt,
      })),
    });
    expect(plan.since).toEqual(new Date("2026-11-25T00:00:00.000Z"));
    expect(plan.startPage).toBe(0);
    expect(plan.windowStart).toEqual(RUN_STARTED_AT);
  });

  it("records where a capped scan stopped mid-page and resumes past kept rows", async () => {
    const page = [match("m-0"), match("m-1"), match("m-2"), ...noise("n", 7)];
    const first = await scanForCandidates({
      fetchPage: async () => page,
      pageSize: 10,
      cap: 2,
      maxPages: 5,
    });
    expect(first.stopReason).toBe("cap_reached");
    expect(first.resume).toEqual({ page: 0, skip: 2 });

    const fetchPage = vi.fn(async (i: number) => (i === 0 ? page : []));
    const second = await scanForCandidates({
      fetchPage,
      pageSize: 10,
      cap: 2,
      maxPages: 5,
      startPage: 0,
      skipCandidates: 2,
    });
    expect(second.kept.map((r) => r.identifier)).toEqual(["m-2"]);
    expect(second.stopReason).toBe("exhausted");
    expect(second.resume).toBeUndefined();
    expect(fetchPage.mock.calls.map(([i]) => i)).toEqual([0, 1]);
  });

  it("resumes at the next page after a page-budget stop", async () => {
    const scan = await scanForCandidates({
      fetchPage: async () => noise("n", 10),
      pageSize: 10,
      cap: 5,
      maxPages: 2,
      startPage: 3,
    });
    expect(scan.stopReason).toBe("page_budget");
    expect(scan.resume).toEqual({ page: 5, skip: 0 });
  });

  it("persists stopReason and a resume cursor through runScheduledIngest", async () => {
    congressFetch.mockResolvedValue(noise("c", CONGRESS_PAGE_SIZE));
    const previous = encodeIngestCursor({
      windowStart: "2026-11-25T00:00:00.000Z",
      since: "2026-11-24T00:00:00.000Z",
      next: { page: 2, skip: 0 },
    });
    const lastSuccessfulRun = vi.fn(async () => ({
      startedAt: new Date("2026-11-30T00:00:00Z"),
      cursorAt: previous,
    }));

    const [congress] = await runScheduledIngest(
      config({ openStatesJurisdictions: [], maxPagesPerSource: 2 }),
      deps({ lastSuccessfulRun })
    );

    expect(congressFetch).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        offset: 2 * CONGRESS_PAGE_SIZE,
        fromDateTime: "2026-11-24T00:00:00Z",
      })
    );
    expect(congress.result?.stopReason).toBe("page_budget");
    expect(decodeIngestCursor(congress.result?.cursorAt)).toEqual({
      v: 1,
      windowStart: "2026-11-25T00:00:00.000Z",
      since: "2026-11-24T00:00:00.000Z",
      next: { page: 4, skip: 0 },
    });
  });

  it("clears the resume point once the window is exhausted", async () => {
    congressFetch.mockResolvedValue([match("c-1")]);
    const [congress] = await runScheduledIngest(
      config({ openStatesJurisdictions: [] }),
      deps({ lastSuccessfulRun: vi.fn(async () => null) })
    );
    expect(congress.result?.stopReason).toBe("exhausted");
    expect(decodeIngestCursor(congress.result?.cursorAt)).toEqual({
      v: 1,
      windowStart: RUN_STARTED_AT.toISOString(),
      since: null,
      next: null,
    });
  });

  it("walks a capped LegiScan master list across runs", async () => {
    legiscanFetch.mockResolvedValue([
      ...noise("ls", 3),
      ...Array.from({ length: 5 }, (_, i) => match(`m-${i}`)),
    ]);
    const first = await fetchLegiScanUntilCap("1541", 2);
    expect(first.kept.map((r) => r.identifier)).toEqual(["m-0", "m-1"]);
    expect(first.nextSkip).toBe(2);

    const skip = decodeLegiScanCursor(legiScanCursor(first.nextSkip));
    const second = await fetchLegiScanUntilCap("1541", 2, undefined, { skipCandidates: skip });
    expect(second.kept.map((r) => r.identifier)).toEqual(["m-2", "m-3"]);

    const third = await fetchLegiScanUntilCap("1541", 2, undefined, { skipCandidates: 4 });
    expect(third.kept.map((r) => r.identifier)).toEqual(["m-4"]);
    expect(third.stopReason).toBe("exhausted");
    expect(legiScanCursor(third.nextSkip)).toBeNull();
    expect(decodeLegiScanCursor("garbage")).toBe(0);
  });
});
