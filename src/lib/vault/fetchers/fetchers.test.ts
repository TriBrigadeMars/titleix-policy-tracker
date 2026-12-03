import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import type { SafeFetchResult } from "@/lib/net/safe-fetch";
import { SafeFetchError } from "@/lib/net/safe-fetch";
import { QuotaExceededError } from "../quota";
import {
  captureUrl,
  fetchCongressBillText,
  fetchCourtListenerRecapDocument,
  fetchFederalRegisterDocument,
  fetchLegiScanBill,
  fetchOpenStatesBill,
  parseCongressSourceId,
  type FetchFn,
  type FetcherDeps,
} from "./index";
import { assertNotPaidEndpoint, recapStorageUrl } from "./courtlistener";

const PDF = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
const XML = Buffer.from('<?xml version="1.0"?><bill><section>Title IX</section></bill>');
const TEXT = Buffer.from("Nondiscrimination on the basis of sex in education programs.\n");

interface FakeResponse {
  status?: number;
  headers?: Record<string, string>;
  body: Buffer | object;
}

function toResult(url: string, r: FakeResponse): SafeFetchResult {
  const bytes = Buffer.isBuffer(r.body) ? r.body : Buffer.from(JSON.stringify(r.body));
  return {
    status: r.status ?? 200,
    headers: r.headers ?? {},
    requestUrl: url,
    finalUrl: url,
    redirectCount: 0,
    remoteAddress: "93.184.216.34",
    body: new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(bytes));
        c.close();
      },
    }),
    bytesReadPromise: Promise.resolve(bytes.byteLength),
  };
}

/** Route by URL prefix; records every call (url + options). */
function fakeFetch(routes: Record<string, FakeResponse | (() => never)>) {
  const calls: { url: string; options?: Parameters<FetchFn>[1] }[] = [];
  const fn: FetchFn = async (url, options) => {
    calls.push({ url, options });
    const key = Object.keys(routes)
      .sort((a, b) => b.length - a.length)
      .find((k) => url.startsWith(k));
    if (!key) throw new SafeFetchError("HOST_NOT_ALLOWED", `unexpected fetch ${url}`, { url });
    const route = routes[key];
    if (typeof route === "function") return route();
    return toResult(url, route);
  };
  return { fn, calls };
}

function deps(fetch: FetchFn, env: Record<string, string> = {}, consumeQuota = vi.fn()) {
  consumeQuota.mockImplementation(async (source: string, limit: number) => ({
    source,
    periodKey: "2026-12",
    usedCount: 1,
    limitCount: limit,
    remaining: limit - 1,
  }));
  const d: Partial<FetcherDeps> = {
    fetch,
    env,
    consumeQuota,
    now: () => new Date("2026-12-03T12:00:00Z"),
  };
  return { d, consumeQuota };
}

// ---------------------------------------------------------------------------
describe("LegiScan", () => {
  const KEY = "sekret-legiscan-key";
  const bill = {
    status: "OK",
    bill: {
      bill_id: 1234,
      change_hash: "abc123",
      state: "CO",
      bill_number: "HB1001",
      title: "Title IX act",
      texts: [
        { doc_id: 1, date: "2026-01-10", type: "Introduced", state_link: "https://leg.colorado.gov/old.pdf" },
        { doc_id: 2, date: "2026-02-10", type: "Engrossed", mime: "application/pdf", state_link: "https://leg.colorado.gov/hb1001.pdf" },
      ],
    },
  };

  it("prefers the free state_link and charges one quota unit", async () => {
    const { fn, calls } = fakeFetch({
      "https://api.legiscan.com/": { body: bill },
      "https://leg.colorado.gov/hb1001.pdf": { body: PDF, headers: { etag: '"e1"' } },
    });
    const { d, consumeQuota } = deps(fn, { LEGISCAN_API_KEY: KEY });
    const res = await fetchLegiScanBill("1234", { deps: d });
    expect(res.skipped).toBe(false);
    expect(res.upstreamHash).toBe("abc123");
    expect(res.files).toHaveLength(1);
    expect(res.files[0]).toMatchObject({
      sniffedMime: "application/pdf",
      upstreamHash: "abc123",
      etag: '"e1"',
      httpStatus: 200,
      finalUrl: "https://leg.colorado.gov/hb1001.pdf",
    });
    expect(res.files[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(consumeQuota).toHaveBeenCalledTimes(1);
    expect(consumeQuota).toHaveBeenCalledWith("legiscan", 25_000, 1);
    expect(calls[1].options?.trustedByProvenance).toBe(true);
    expect(calls.some((c) => c.url.includes("getBillText"))).toBe(false);
  });

  it("falls back to getBillText (quota-charged) when state_link fails", async () => {
    const { fn, calls } = fakeFetch({
      "https://api.legiscan.com/?key=sekret-legiscan-key&op=getBill": { body: bill },
      "https://api.legiscan.com/?key=sekret-legiscan-key&op=getBillText": {
        body: { status: "OK", text: { doc: PDF.toString("base64"), mime: "application/pdf" } },
      },
      "https://leg.colorado.gov/hb1001.pdf": () => {
        throw new SafeFetchError("PRIVATE_IP_BLOCKED", "blocked");
      },
    });
    const { d, consumeQuota } = deps(fn, { LEGISCAN_API_KEY: KEY });
    const res = await fetchLegiScanBill("1234", { deps: d });
    expect(consumeQuota).toHaveBeenCalledTimes(2);
    expect(calls.at(-1)!.url).toContain("op=getBillText&id=2");
    expect(res.files[0].sniffedMime).toBe("application/pdf");
    expect(res.files[0].requestUrl).not.toContain(KEY);
    expect(res.files[0].requestUrl).toContain("key=[REDACTED]");
    expect(res.metadata.retrievedVia).toBe("getBillText");
  });

  it("skips the download when change_hash matches the archived upstreamHash", async () => {
    const { fn, calls } = fakeFetch({ "https://api.legiscan.com/": { body: bill } });
    const { d } = deps(fn, { LEGISCAN_API_KEY: KEY });
    const res = await fetchLegiScanBill("1234", { existingUpstreamHash: "abc123", deps: d });
    expect(res).toMatchObject({ skipped: true, skipReason: "unchanged", files: [] });
    expect(calls).toHaveLength(1);
  });

  it("makes no API call at all when a known change_hash already matches", async () => {
    const { fn, calls } = fakeFetch({});
    const { d, consumeQuota } = deps(fn, { LEGISCAN_API_KEY: KEY });
    const res = await fetchLegiScanBill("1234", {
      existingUpstreamHash: "abc123",
      knownChangeHash: "abc123",
      deps: d,
    });
    expect(res.skipped).toBe(true);
    expect(calls).toHaveLength(0);
    expect(consumeQuota).not.toHaveBeenCalled();
  });

  it("propagates QuotaExceededError before calling the API", async () => {
    const { fn, calls } = fakeFetch({});
    const consumeQuota = vi.fn().mockRejectedValue(new QuotaExceededError("legiscan", "2026-12", 25000, 25000));
    const res = fetchLegiScanBill("1234", {
      deps: { fetch: fn, env: { LEGISCAN_API_KEY: KEY }, consumeQuota },
    });
    await expect(res).rejects.toBeInstanceOf(QuotaExceededError);
    expect(calls).toHaveLength(0);
  });

  it("never leaks the API key in errors", async () => {
    const { fn } = fakeFetch({
      "https://api.legiscan.com/": () => {
        throw new SafeFetchError("TIMEOUT", `timed out https://api.legiscan.com/?key=${KEY}&op=getBill`, {
          url: `https://api.legiscan.com/?key=${KEY}`,
        });
      },
    });
    const { d } = deps(fn, { LEGISCAN_API_KEY: KEY });
    const err = await fetchLegiScanBill("1234", { deps: d }).catch((e) => e);
    expect(err.code).toBe("TIMEOUT");
    expect(err.message).not.toContain(KEY);
    expect(err.url).not.toContain(KEY);
  });

  it("rejects non-numeric ids and a missing key", async () => {
    const { fn } = fakeFetch({});
    await expect(fetchLegiScanBill("1;drop", { deps: deps(fn, { LEGISCAN_API_KEY: KEY }).d })).rejects.toMatchObject({ code: "INVALID_SOURCE_ID" });
    await expect(fetchLegiScanBill("1", { deps: deps(fn, {}).d })).rejects.toMatchObject({ code: "NOT_CONFIGURED" });
  });
});

// ---------------------------------------------------------------------------
describe("Congress.gov", () => {
  it("parses HR-1234-119 style ids", () => {
    expect(parseCongressSourceId("HR-1234-119")).toEqual({ congress: 119, type: "hr", number: 1234 });
    expect(parseCongressSourceId("s.j.res-5-118")).toEqual({ congress: 118, type: "sjres", number: 5 });
    expect(() => parseCongressSourceId("XX-1-119")).toThrow();
    expect(() => parseCongressSourceId("HR1234")).toThrow();
  });

  const textVersions = {
    textVersions: [
      {
        date: "2026-01-05T00:00:00Z",
        type: "Introduced in House",
        formats: [
          { type: "PDF", url: "https://www.congress.gov/119/bills/hr1234/BILLS-119hr1234ih.pdf" },
          { type: "Formatted Text", url: "https://www.congress.gov/119/bills/hr1234/BILLS-119hr1234ih.htm" },
        ],
      },
      {
        date: "2026-03-01T00:00:00Z",
        type: "Engrossed in House",
        formats: [
          { type: "PDF", url: "https://www.congress.gov/119/bills/hr1234/BILLS-119hr1234eh.pdf" },
          { type: "Formatted Text", url: "https://www.congress.gov/119/bills/hr1234/BILLS-119hr1234eh.htm" },
          { type: "Formatted XML", url: "https://www.congress.gov/119/bills/hr1234/BILLS-119hr1234eh.xml" },
        ],
      },
    ],
  };

  it("hits /v3/bill/{congress}/{type}/{number}/text and prefers USLM XML on the newest version", async () => {
    const { fn, calls } = fakeFetch({
      "https://api.congress.gov/v3/bill/119/hr/1234/text": {
        body: textVersions,
        headers: { "x-ratelimit-remaining": "4000" },
      },
      "https://www.congress.gov/119/bills/hr1234/BILLS-119hr1234eh.xml": { body: XML },
    });
    const { d } = deps(fn, { CONGRESS_GOV_API_KEY: "ck" });
    const res = await fetchCongressBillText("HR-1234-119", { deps: d });
    expect(calls[0].url).toBe("https://api.congress.gov/v3/bill/119/hr/1234/text?format=json");
    expect(calls[0].url).not.toContain("ck");
    expect(calls[0].options?.headers?.["X-Api-Key"]).toBe("ck");
    expect(res.files[0].sniffedMime).toBe("application/xml");
    expect(res.metadata.rateLimitRemaining).toBe(4000);
    expect(res.citation).toBe("H.R. 1234, 119th Cong.");
  });

  it("falls back to Formatted Text, then PDF", async () => {
    const onlyHtm = { textVersions: [textVersions.textVersions[0]] };
    const { fn, calls } = fakeFetch({
      "https://api.congress.gov/": { body: onlyHtm },
      "https://www.congress.gov/": { body: Buffer.from("<html><body>bill</body></html>") },
    });
    await fetchCongressBillText("HR-1234-119", { deps: deps(fn, { CONGRESS_GOV_API_KEY: "ck" }).d });
    expect(calls[1].url.endsWith(".htm")).toBe(true);

    const onlyPdf = { textVersions: [{ date: "2026-01-01", type: "IH", formats: [{ type: "PDF", url: "https://www.congress.gov/a.pdf" }] }] };
    const f2 = fakeFetch({
      "https://api.congress.gov/": { body: onlyPdf },
      "https://www.congress.gov/": { body: PDF },
    });
    const r2 = await fetchCongressBillText("HR-1234-119", { deps: deps(f2.fn, { CONGRESS_GOV_API_KEY: "ck" }).d });
    expect(r2.files[0].sniffedMime).toBe("application/pdf");
  });

  it("stops when X-RateLimit-Remaining is (nearly) exhausted", async () => {
    const { fn, calls } = fakeFetch({
      "https://api.congress.gov/": { body: textVersions, headers: { "x-ratelimit-remaining": "2" } },
    });
    await expect(
      fetchCongressBillText("HR-1234-119", { deps: deps(fn, { CONGRESS_GOV_API_KEY: "ck" }).d })
    ).rejects.toMatchObject({ code: "RATE_LIMITED", status: 429 });
    expect(calls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
describe("Open States", () => {
  const osBill = {
    id: "ocd-bill/0f0e0d0c-0000-1111-2222-333344445555",
    identifier: "SB 7",
    title: "Campus safety",
    session: "2026",
    jurisdiction: { name: "Texas" },
    versions: [
      { note: "Filed", date: "2026-01-02", links: [{ url: "https://capitol.texas.gov/sb7-filed.htm", media_type: "text/html" }] },
      {
        note: "Enrolled",
        date: "2026-05-01",
        links: [
          { url: "https://capitol.texas.gov/sb7-enr.htm", media_type: "text/html" },
          { url: "https://capitol.texas.gov/sb7-enr.pdf", media_type: "application/pdf" },
        ],
      },
    ],
    documents: [
      { note: "Fiscal Note", date: "2026-02-01", links: [{ url: "https://capitol.texas.gov/fn.pdf", media_type: "application/pdf" }] },
    ],
  };

  it("requests versions+documents and follows the newest PDF link via provenance-trusted safeFetch", async () => {
    const { fn, calls } = fakeFetch({
      "https://v3.openstates.org/bills/": { body: osBill },
      "https://capitol.texas.gov/": { body: PDF },
    });
    const res = await fetchOpenStatesBill(osBill.id, {
      includeDocuments: true,
      deps: deps(fn, { OPEN_STATES_API_KEY: "ok" }).d,
    });
    expect(calls[0].url).toBe(
      "https://v3.openstates.org/bills/ocd-bill/0f0e0d0c-0000-1111-2222-333344445555?include=versions&include=documents"
    );
    expect(calls[0].options?.headers?.["X-API-KEY"]).toBe("ok");
    expect(calls[1].url).toBe("https://capitol.texas.gov/sb7-enr.pdf");
    expect(calls[1].options).toMatchObject({ trustedByProvenance: true, maxBytes: 25 * 1024 * 1024 });
    expect(res.files.map((f) => f.kind)).toEqual(["BILL_TEXT", "FISCAL_NOTE"]);
  });

  it("surfaces SSRF blocks from safeFetch", async () => {
    const { fn } = fakeFetch({
      "https://v3.openstates.org/bills/": { body: osBill },
      "https://capitol.texas.gov/": () => {
        throw new SafeFetchError("PRIVATE_IP_BLOCKED", "Resolved to a private address");
      },
    });
    await expect(
      fetchOpenStatesBill(osBill.id, { deps: deps(fn, { OPEN_STATES_API_KEY: "ok" }).d })
    ).rejects.toMatchObject({ code: "PRIVATE_IP_BLOCKED" });
  });

  it("rejects path-traversal ids", async () => {
    const { fn } = fakeFetch({});
    await expect(
      fetchOpenStatesBill("../admin", { deps: deps(fn, { OPEN_STATES_API_KEY: "ok" }).d })
    ).rejects.toMatchObject({ code: "INVALID_SOURCE_ID" });
  });
});

// ---------------------------------------------------------------------------
describe("Federal Register", () => {
  const frDoc = {
    document_number: "2024-07915",
    title: "Nondiscrimination on the Basis of Sex in Education Programs",
    type: "Rule",
    citation: "89 FR 33474",
    publication_date: "2024-04-29",
    raw_text_url: "https://www.federalregister.gov/documents/full_text/text/2024/04/29/2024-07915.txt",
    pdf_url: "https://www.govinfo.gov/content/pkg/FR-2024-04-29/pdf/2024-07915.pdf",
  };

  it("downloads raw text first, then the GovInfo PDF, without an API key", async () => {
    const { fn, calls } = fakeFetch({
      "https://www.federalregister.gov/api/v1/documents/2024-07915.json": { body: frDoc },
      "https://www.federalregister.gov/documents/full_text/": { body: TEXT },
      "https://www.govinfo.gov/": { body: PDF },
    });
    const res = await fetchFederalRegisterDocument("2024-07915", { deps: deps(fn).d });
    expect(calls.map((c) => c.url)).toEqual([
      "https://www.federalregister.gov/api/v1/documents/2024-07915.json",
      frDoc.raw_text_url,
      frDoc.pdf_url,
    ]);
    expect(res).toMatchObject({ kind: "REGULATION", citation: "89 FR 33474" });
    expect(res.files.map((f) => f.sniffedMime)).toEqual(["text/plain", "application/pdf"]);
    expect(res.publishedAt?.toISOString()).toBe("2024-04-29T00:00:00.000Z");
  });

  it("rejects malformed document numbers", async () => {
    await expect(
      fetchFederalRegisterDocument("../../etc", { deps: deps(fakeFetch({}).fn).d })
    ).rejects.toMatchObject({ code: "INVALID_SOURCE_ID" });
  });
});

// ---------------------------------------------------------------------------
describe("CourtListener", () => {
  const recap = {
    id: 555,
    docket_id: 42,
    document_number: 12,
    description: "Memorandum Opinion",
    is_available: true,
    filepath_local: "recap/gov.uscourts.dcd.42/gov.uscourts.dcd.42.12.0.pdf",
    sha1: "deadbeef",
  };

  it("uses Token auth and downloads only from storage.courtlistener.com", async () => {
    const { fn, calls } = fakeFetch({
      "https://www.courtlistener.com/api/rest/v4/recap-documents/555/": { body: recap },
      "https://www.courtlistener.com/api/rest/v4/dockets/42/": {
        body: { case_name: "Doe v. University", docket_number: "1:24-cv-00042" },
      },
      "https://storage.courtlistener.com/": { body: PDF },
    });
    const res = await fetchCourtListenerRecapDocument("555", {
      deps: deps(fn, { COURTLISTENER_API_TOKEN: "tok" }).d,
    });
    expect(calls[0].options?.headers?.Authorization).toBe("Token tok");
    expect(calls[2].url).toBe(`https://storage.courtlistener.com/${recap.filepath_local}`);
    // The public storage download never carries the API token.
    expect(calls[2].options?.headers?.Authorization).toBeUndefined();
    expect(res.title).toContain("Doe v. University");
    expect(res.files[0].upstreamHash).toBe("deadbeef");
    expect(calls.some((c) => c.url.includes("recap-fetch"))).toBe(false);
  });

  it("does not buy unavailable documents (no recap-fetch)", async () => {
    const { fn, calls } = fakeFetch({
      "https://www.courtlistener.com/api/rest/v4/recap-documents/": {
        body: { ...recap, is_available: false, filepath_local: null },
      },
      "https://www.courtlistener.com/api/rest/v4/dockets/": { body: {} },
    });
    const res = await fetchCourtListenerRecapDocument("555", {
      deps: deps(fn, { COURTLISTENER_API_TOKEN: "tok" }).d,
    });
    expect(res).toMatchObject({ skipped: true, skipReason: "not_available", files: [] });
    expect(calls.every((c) => !c.url.includes("recap-fetch") && !c.url.includes("storage."))).toBe(true);
  });

  it("guards against paid endpoints and off-host storage paths", () => {
    expect(() => assertNotPaidEndpoint("https://www.courtlistener.com/api/rest/v4/recap-fetch/")).toThrow();
    expect(recapStorageUrl("https://evil.example.com/x.pdf")).toBeNull();
    expect(recapStorageUrl("https://www.courtlistener.com/api/rest/v4/recap-fetch/1")).toBeNull();
    expect(recapStorageUrl("recap/a.pdf")).toBe("https://storage.courtlistener.com/recap/a.pdf");
  });
});

// ---------------------------------------------------------------------------
describe("URL capture", () => {
  it("records immutable provenance and sniffs content by magic bytes", async () => {
    const { fn } = fakeFetch({
      "https://www.ed.gov/": {
        body: PDF,
        headers: { etag: '"v1"', "content-type": "text/html" },
      },
    });
    const res = await captureUrl("https://www.ed.gov/dcl.pdf#page=2", { deps: deps(fn).d });
    const f = res.files[0];
    expect(f).toMatchObject({
      requestUrl: "https://www.ed.gov/dcl.pdf",
      finalUrl: "https://www.ed.gov/dcl.pdf",
      httpStatus: 200,
      etag: '"v1"',
      upstreamHash: '"v1"',
      sniffedMime: "application/pdf",
      declaredMime: "text/html",
    });
    expect(f.retrievedAt.toISOString()).toBe("2026-12-03T12:00:00.000Z");
    expect(f.sha256).toHaveLength(64);
  });

  it("rejects non-https URLs before fetching", async () => {
    const { fn, calls } = fakeFetch({});
    await expect(captureUrl("http://www.ed.gov/x", { deps: deps(fn).d })).rejects.toMatchObject({
      code: "INVALID_URL",
    });
    expect(calls).toHaveLength(0);
  });

  it("propagates host-policy and private-IP refusals", async () => {
    const { fn } = fakeFetch({
      "https://intranet.example.com/": () => {
        throw new SafeFetchError("PRIVATE_IP_BLOCKED", "private");
      },
    });
    await expect(captureUrl("https://intranet.example.com/a", { deps: deps(fn).d })).rejects.toMatchObject({
      code: "PRIVATE_IP_BLOCKED",
    });
  });

  it("fails on non-2xx responses", async () => {
    const { fn } = fakeFetch({ "https://www.ed.gov/": { status: 404, body: Buffer.from("nope") } });
    await expect(captureUrl("https://www.ed.gov/missing", { deps: deps(fn).d })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});
