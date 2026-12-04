// All docket fixtures below are SYNTHETIC test data, not real cases.
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import { SafeFetchError, type SafeLookup, type SafeTransport, type TransportRequest } from "@/lib/net/safe-fetch";

import {
  COURTLISTENER_SEARCH_URL,
  LITIGATION_REFERENCE_LINKS,
  assertCourtListenerSearchUrl,
  buildCourtListenerSearchUrl,
  courtListenerDocketUrl,
  courtListenerScanOptions,
  courtPrefixedIdentifier,
  createCourtListenerAdapter,
  createSafeCourtListenerFetch,
  isFederalCourt,
  mapCourtListenerResults,
  normalizeDocketNumber,
  redactSecret,
  scanCourtListener,
  type CourtListenerFetchJson,
} from "./courtlistener";

const TOKEN = "cl-secret-token-123";
const lookup: SafeLookup = async () => [{ address: "93.184.216.34", family: 4 }];

function docket(overrides: Record<string, unknown> = {}) {
  return {
    docket_id: 101,
    docketNumber: "1:25-cv-00123",
    court_id: "dcd",
    court: "District Court, District of Columbia",
    caseName: "Synthetic Plaintiff v. Synthetic Agency",
    dateFiled: "2025-03-04",
    dateTerminated: null,
    docket_absolute_url: "/docket/101/synthetic-plaintiff-v-synthetic-agency/",
    cause: "42:2000d Civil Rights",
    suitNature: "Civil Rights: Other",
    ...overrides,
  };
}

function page(results: unknown[], next: string | null = null) {
  return { count: results.length, next, previous: null, results };
}

function routedFetch(routes: Record<string, unknown>): { fetchJson: CourtListenerFetchJson; seen: string[] } {
  const seen: string[] = [];
  const fetchJson: CourtListenerFetchJson = async (url) => {
    seen.push(url);
    for (const [prefix, body] of Object.entries(routes)) if (url === prefix) return body;
    return page([]);
  };
  return { fetchJson, seen };
}

describe("court-prefixed identifiers", () => {
  it("prefixes the normalised court slug to the lowercased docket number", () => {
    expect(courtPrefixedIdentifier("DCD", " 1:25-CV-00123 ")).toBe("dcd-1:25-cv-00123");
    expect(normalizeDocketNumber("1:25 - cv - 00123")).toBe("1:25-cv-00123");
  });

  it("keeps identical docket numbers in different courts distinct", () => {
    const { rows } = mapCourtListenerResults(
      [docket(), docket({ court_id: "mad", docket_id: 202 })],
      { pillars: ["title_vi"] }
    );
    expect(rows.map((r) => r.identifier)).toEqual(["dcd-1:25-cv-00123", "mad-1:25-cv-00123"]);
    expect(new Set(rows.map((r) => r.sourceId)).size).toBe(2);
  });

  it("rejects malformed court slugs and docket numbers", () => {
    expect(courtPrefixedIdentifier("../etc", "1:25-cv-1")).toBeNull();
    expect(courtPrefixedIdentifier("dcd", "<script>")).toBeNull();
    expect(courtPrefixedIdentifier("dcd", "")).toBeNull();
    expect(courtPrefixedIdentifier(null, "1:25-cv-1")).toBeNull();
  });

  it("recognises federal courts only", () => {
    for (const c of ["scotus", "ca1", "ca9", "ca11", "cadc", "cafc", "dcd", "mad", "nysd", "cacd", "txnd"]) {
      expect(isFederalCourt(c), c).toBe(true);
    }
    for (const c of ["ca12", "nysb", "cal", "tex", "nyappdiv", "mass"]) expect(isFederalCourt(c), c).toBe(false);
  });
});

describe("mapCourtListenerResults", () => {
  it("maps a docket to a LITIGATION RawInstrument", () => {
    const { rows, invalid, nonFederal } = mapCourtListenerResults([docket()], { pillars: ["title_vi"] });
    expect(invalid).toBe(0);
    expect(nonFederal).toBe(0);
    expect(rows[0]).toMatchObject({
      jurisdictionCode: "US",
      type: "LITIGATION",
      identifier: "dcd-1:25-cv-00123",
      source: "courtlistener",
      sourceId: "dcd-1:25-cv-00123",
      title: "Synthetic Plaintiff v. Synthetic Agency",
      status: "PROPOSED",
      introducedAt: "2025-03-04",
      passedAt: null,
      effectiveAt: null,
      sourceUrl: "https://www.courtlistener.com/docket/101/synthetic-plaintiff-v-synthetic-agency/",
      pillars: ["title_vi"],
      courtId: "dcd",
      courtListenerDocketId: 101,
      terminatedAt: null,
    });
    expect(rows[0].rawSummary).toContain("Open docket");
  });

  it("drops state courts by default and accepts a custom resolver", () => {
    const state = docket({ court_id: "cal", docketNumber: "S123456" });
    expect(mapCourtListenerResults([state], { pillars: ["title_ix"] })).toMatchObject({ rows: [], nonFederal: 1 });
    const { rows } = mapCourtListenerResults([state], {
      pillars: ["title_ix"],
      jurisdictionFor: (c) => (c === "cal" ? "CA" : null),
    });
    expect(rows[0]).toMatchObject({ jurisdictionCode: "CA", identifier: "cal-s123456" });
  });

  it("skips malformed rows without throwing", () => {
    const { rows, invalid } = mapCourtListenerResults(
      [null, "x", { docketNumber: 5 }, docket({ court_id: null }), docket({ docketNumber: "" }), docket()],
      { pillars: ["title_vii"] }
    );
    expect(rows).toHaveLength(1);
    expect(invalid).toBe(5);
  });

  it("refuses non-CourtListener or protocol-relative docket URLs and invalid dates", () => {
    expect(courtListenerDocketUrl("//evil.example/x")).toBeNull();
    expect(courtListenerDocketUrl("https://evil.example/x")).toBeNull();
    expect(courtListenerDocketUrl("javascript:alert(1)")).toBeNull();
    const { rows } = mapCourtListenerResults([docket({ dateFiled: "2025-02-30", dateTerminated: "2025-06-01" })], {
      pillars: ["title_vi"],
    });
    expect(rows[0]).toMatchObject({ introducedAt: null, terminatedAt: "2025-06-01" });
    const invalidTermination = mapCourtListenerResults([docket({ dateTerminated: "2025-02-30" })], { pillars: ["title_vi"] });
    expect(invalidTermination.rows[0].terminatedAt).toBeNull();
    expect(invalidTermination.rows[0].rawSummary).toContain("Open docket");
  });
});

describe("curated reference links", () => {
  it("lists NYU Meltzer, Georgetown Law and DAGA as non-scraped https links", () => {
    expect(LITIGATION_REFERENCE_LINKS.map((l) => l.id)).toEqual([
      "nyu-meltzer-dei-litigation-tracker",
      "georgetown-litigation-tracker",
      "daga-federal-litigation-tracker",
    ]);
    for (const link of LITIGATION_REFERENCE_LINKS) {
      expect(link.scraped).toBe(false);
      expect(new URL(link.url).protocol).toBe("https:");
      expect(link.pillars.length).toBeGreaterThan(0);
      expect(Object.isFrozen(link)).toBe(true);
      expect(Object.isFrozen(link.pillars)).toBe(true);
    }
    expect(Object.isFrozen(LITIGATION_REFERENCE_LINKS)).toBe(true);
  });
});

describe("scanCourtListener", () => {
  it("builds v4 RECAP search URLs with a dateFiled bound", () => {
    const url = new URL(buildCourtListenerSearchUrl("title_vi", "2025-01-01"));
    expect(url.origin + url.pathname).toBe(COURTLISTENER_SEARCH_URL);
    expect(url.searchParams.get("type")).toBe("r");
    expect(url.searchParams.get("q")).toContain('"Title VI"');
    expect(url.searchParams.get("q")).toContain("dateFiled:[2025-01-01 TO *]");
  });

  it("follows the next cursor, dedupes across pillars and unions pillar tags", async () => {
    const vi1 = buildCourtListenerSearchUrl("title_vi");
    const vi2 = `${COURTLISTENER_SEARCH_URL}?type=r&cursor=abc`;
    const ix1 = buildCourtListenerSearchUrl("title_ix");
    const { fetchJson, seen } = routedFetch({
      [vi1]: page([docket()], vi2),
      [vi2]: page([docket({ court_id: "mad", docket_id: 2 })]),
      [ix1]: page([docket()]),
    });
    const result = await scanCourtListener(fetchJson, { pillars: ["title_vi", "title_ix"] });
    expect(seen).toEqual([vi1, vi2, ix1]);
    expect(result.stopReason).toBe("exhausted");
    expect(result.rows.map((r) => r.identifier)).toEqual(["dcd-1:25-cv-00123", "mad-1:25-cv-00123"]);
    expect(result.rows[0].pillars).toEqual(["title_vi", "title_ix"]);
  });

  it("refuses a next cursor that leaves the v4 search endpoint", async () => {
    const vi1 = buildCourtListenerSearchUrl("title_vi");
    for (const next of [
      "https://evil.example/api/rest/v4/search/?cursor=x",
      "http://www.courtlistener.com/api/rest/v4/search/?cursor=x",
      "https://www.courtlistener.com/api/rest/v4/recap-fetch/",
      "https://www.courtlistener.com/api/rest/v4/dockets/?cursor=x",
      "https://www.courtlistener.com/api/rest/v4/search/../recap-fetch/",
      "https://www.courtlistener.com/api/rest/v4/search/%2e%2e/recap-fetch/",
      "https://user:pass@www.courtlistener.com/api/rest/v4/search/?cursor=x",
      "https://www.courtlistener.com/api/rest/v4/search/?type=o&cursor=x",
      "//evil.example/api/rest/v4/search/?cursor=x",
    ]) {
      const { fetchJson } = routedFetch({ [vi1]: page([docket()], next) });
      await expect(scanCourtListener(fetchJson, { pillars: ["title_vi"] })).rejects.toThrow(/CourtListener/);
    }
  });

  it("resolves a relative next cursor against the v4 search URL", async () => {
    const vi1 = buildCourtListenerSearchUrl("title_vi");
    const relative = "/api/rest/v4/search/?type=r&cursor=rel";
    const { fetchJson, seen } = routedFetch({
      [vi1]: page([docket()], relative),
      [`${COURTLISTENER_SEARCH_URL}?type=r&cursor=rel`]: page([]),
    });
    const result = await scanCourtListener(fetchJson, { pillars: ["title_vi"] });
    expect(seen[1]).toBe(`${COURTLISTENER_SEARCH_URL}?type=r&cursor=rel`);
    expect(result.stopReason).toBe("exhausted");
  });

  it("honours the page budget and cap", async () => {
    const vi1 = buildCourtListenerSearchUrl("title_vi");
    const vi2 = `${COURTLISTENER_SEARCH_URL}?type=r&cursor=p2`;
    const { fetchJson } = routedFetch({
      [vi1]: page([docket(), docket({ court_id: "mad" })], vi2),
      [vi2]: page([docket({ court_id: "nysd" })]),
    });
    expect((await scanCourtListener(fetchJson, { pillars: ["title_vi"], maxPages: 1 })).stopReason).toBe("page_budget");
    const capped = await scanCourtListener(fetchJson, { pillars: ["title_vi"], cap: 1 });
    expect(capped).toMatchObject({ stopReason: "cap_reached" });
    expect(capped.rows).toHaveLength(1);
  });

  it("reports zero page and cap budgets without making a request", async () => {
    const fetchJson = vi.fn<CourtListenerFetchJson>();
    const noPages = await scanCourtListener(fetchJson, { pillars: ["title_vi"], maxPages: 0 });
    expect(noPages).toMatchObject({ pages: 0, stopReason: "page_budget", rows: [] });
    expect(noPages.queries).toEqual([{ pillar: "title_vi", pages: 0, stopReason: "page_budget" }]);

    const noCap = await scanCourtListener(fetchJson, { pillars: ["title_vi"], cap: 0 });
    expect(noCap).toMatchObject({ pages: 0, stopReason: "cap_reached", rows: [] });
    expect(noCap.queries).toEqual([{ pillar: "title_vi", pages: 0, stopReason: "cap_reached" }]);
    expect(fetchJson).not.toHaveBeenCalled();
  });

  it("fails on a malformed page envelope and validates options", async () => {
    const { fetchJson } = routedFetch({ [buildCourtListenerSearchUrl("title_vi")]: { nope: true } });
    await expect(scanCourtListener(fetchJson, { pillars: ["title_vi"] })).rejects.toThrow(/malformed page/);
    await expect(scanCourtListener(fetchJson, { since: "2025-13-01" })).rejects.toThrow(/since/);
    await expect(scanCourtListener(fetchJson, { maxPages: -1 })).rejects.toThrow(/maxPages/);
  });

  it("translates ingest options", () => {
    const opts = courtListenerScanOptions(
      { pillars: "title_ix,bogus", since: "all", limit: 7 },
      new Date("2026-12-03T00:00:00Z")
    );
    expect(opts).toMatchObject({ pillars: ["title_ix"], since: undefined, cap: 7 });
    expect(courtListenerScanOptions({}, new Date("2026-12-03T00:00:00Z")).since).toBe("2026-09-04");
  });
});

describe("createSafeCourtListenerFetch", () => {
  function respond(status: number, body: string, seen?: TransportRequest[]): SafeTransport {
    return async (req) => {
      seen?.push(req);
      return { status, headers: {}, body: Readable.from([Buffer.from(body)]) };
    };
  }

  it("sends the token as an Authorization header to www.courtlistener.com only", async () => {
    const seen: TransportRequest[] = [];
    const fetchJson = createSafeCourtListenerFetch(TOKEN, { lookup, transport: respond(200, JSON.stringify(page([])), seen) });
    await fetchJson(buildCourtListenerSearchUrl("title_vi"));
    expect(seen[0].url.hostname).toBe("www.courtlistener.com");
    const auth = Object.entries(seen[0].headers).find(([k]) => k.toLowerCase() === "authorization")?.[1];
    expect(auth).toBe(`Token ${TOKEN}`);
    expect(seen[0].url.href).not.toContain(TOKEN);
  });

  it("refuses other hosts and the paid recap-fetch endpoint before any request", async () => {
    const transport = vi.fn<SafeTransport>();
    const fetchJson = createSafeCourtListenerFetch(TOKEN, { lookup, transport });
    await expect(fetchJson("https://api.congress.gov/v3/bill")).rejects.toThrow();
    await expect(fetchJson("https://www.courtlistener.com/api/rest/v4/recap-fetch/")).rejects.toThrow(/recap-fetch/);
    expect(() => assertCourtListenerSearchUrl("https://www.courtlistener.com:8443/api/rest/v4/search/")).toThrow();
    expect(transport).not.toHaveBeenCalled();
  });

  it("never exposes the token in error messages", async () => {
    const leaky: SafeTransport = async () => {
      throw new Error(`socket closed while sending Token ${TOKEN} (${encodeURIComponent(TOKEN)})`);
    };
    const url = buildCourtListenerSearchUrl("title_vi");
    const err = await createSafeCourtListenerFetch(TOKEN, { lookup, transport: leaky })(url).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain(TOKEN);
    await expect(createSafeCourtListenerFetch(TOKEN, { lookup, transport: respond(401, "{}") })(url)).rejects.toThrow(
      /status 401/
    );
    await expect(createSafeCourtListenerFetch(TOKEN, { lookup, transport: respond(200, "<html>") })(url)).rejects.toThrow(
      /non-JSON/
    );
    expect(redactSecret(`a ${TOKEN} b`, TOKEN)).toBe("a [REDACTED] b");
  });

  it("does not copy SafeFetchError.url or cause when the cursor embeds the token", async () => {
    const leaky: SafeTransport = async () => {
      throw new SafeFetchError("NETWORK_ERROR", "upstream failed", {
        url: `${COURTLISTENER_SEARCH_URL}?token=${TOKEN}`,
        cause: new Error(`raw ${TOKEN}`),
      });
    };
    const err = await createSafeCourtListenerFetch(TOKEN, { lookup, transport: leaky })(
      buildCourtListenerSearchUrl("title_vi")
    ).catch((e: Error) => e);
    expect((err as Error).message).not.toContain(TOKEN);
    expect((err as { url?: string }).url).toBeUndefined();
    expect((err as { cause?: unknown }).cause).toBeUndefined();
    expect(JSON.stringify(err)).not.toContain(TOKEN);
  });

  it("redacts the token from copied upstream error codes", async () => {
    const leaky: SafeTransport = async () => {
      const error = new Error(`upstream ${TOKEN}`) as Error & { code?: string };
      error.code = `ERR_${TOKEN}`;
      throw error;
    };
    const err = await createSafeCourtListenerFetch(TOKEN, { lookup, transport: leaky })(
      buildCourtListenerSearchUrl("title_vi")
    ).catch((e: Error) => e);
    expect((err as Error).message).toBe("Network error: upstream [REDACTED]");
    expect((err as Error & { code?: string }).code).not.toContain(TOKEN);
    expect(JSON.stringify(err)).not.toContain(TOKEN);
  });

  it("does not follow a same-origin redirect onto recap-fetch with the token", async () => {
    const seen: TransportRequest[] = [];
    const transport: SafeTransport = async (req) => {
      seen.push(req);
      return {
        status: 302,
        headers: { location: "/api/rest/v4/recap-fetch/" },
        body: Readable.from([Buffer.from("")]),
      };
    };
    await expect(
      createSafeCourtListenerFetch(TOKEN, { lookup, transport })(buildCourtListenerSearchUrl("title_vi"))
    ).rejects.toThrow(/redirect/i);
    expect(seen).toHaveLength(1);
    expect(seen[0].url.pathname).toBe("/api/rest/v4/search/");
  });

  it("rejects an empty or header-injecting token", () => {
    expect(() => createSafeCourtListenerFetch("")).toThrow();
    expect(() => createSafeCourtListenerFetch("abc\r\nX-Evil: 1")).toThrow();
  });
});

describe("createCourtListenerAdapter", () => {
  it("fails closed without a token", async () => {
    const adapter = createCourtListenerAdapter({ token: () => undefined });
    await expect(adapter.fetch()).rejects.toThrow(/COURTLISTENER_API_TOKEN is not set/);
  });

  it("returns LITIGATION rows through an injected fetcher", async () => {
    const since = "2026-09-04";
    const { fetchJson } = routedFetch({ [buildCourtListenerSearchUrl("title_vii", since)]: page([docket()]) });
    const onScan = vi.fn();
    const adapter = createCourtListenerAdapter({ fetchJson, now: () => new Date("2026-12-03T00:00:00Z"), onScan });
    const rows = await adapter.fetch({ pillars: "title_vii" });
    expect(adapter.name).toBe("courtlistener");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "LITIGATION", identifier: "dcd-1:25-cv-00123", pillars: ["title_vii"] });
    expect(onScan).toHaveBeenCalledOnce();
  });
});
