import { EventEmitter } from "node:events";
import type { IncomingHttpHeaders } from "node:http";
import https from "node:https";
import { PassThrough, Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ALLOWED_HOSTS,
  DOCX_MIME,
  SafeFetchError,
  buildPinnedRequestOptions,
  createPinnedLookup,
  defaultTransport,
  isHostAllowed,
  isPublicUnicastIp,
  readSafeFetchBuffer,
  readSafeFetchText,
  safeFetch,
  sniffContentType,
  validateFetchUrl,
  type LookupAddress,
  type SafeLookup,
  type SafeTransport,
  type TransportRequest,
  type TransportResponse,
} from "./safe-fetch";

const PUBLIC_V4 = "93.184.216.34";
const PUBLIC_V6 = "2606:2800:220:1:248:1893:25c8:1946";

async function expectCode(promise: Promise<unknown>, code: string): Promise<SafeFetchError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(SafeFetchError);
    expect((err as SafeFetchError).code).toBe(code);
    return err as SafeFetchError;
  }
  throw new Error(`expected rejection with ${code}`);
}

function expectSyncCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(SafeFetchError);
    expect((err as SafeFetchError).code).toBe(code);
    return;
  }
  throw new Error(`expected throw with ${code}`);
}

function staticLookup(map: Record<string, string[]>): SafeLookup & { calls: string[] } {
  const calls: string[] = [];
  const fn = (async (host: string): Promise<LookupAddress[]> => {
    calls.push(host);
    const addrs = map[host] ?? [PUBLIC_V4];
    return addrs.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  }) as SafeLookup & { calls: string[] };
  fn.calls = calls;
  return fn;
}

type Route = (req: TransportRequest) => TransportResponse;

function mockTransport(routes: Record<string, Route>): SafeTransport & {
  requests: TransportRequest[];
} {
  const requests: TransportRequest[] = [];
  const fn = (async (req: TransportRequest) => {
    requests.push(req);
    const route = routes[req.url.href];
    if (!route) throw new Error(`no route for ${req.url.href}`);
    return route(req);
  }) as SafeTransport & { requests: TransportRequest[] };
  fn.requests = requests;
  return fn;
}

function ok(body: string | Buffer[], headers: Record<string, string> = {}): Route {
  return () => ({
    status: 200,
    headers,
    body: Readable.from(typeof body === "string" ? [Buffer.from(body)] : body),
  });
}

function redirect(location: string, status = 302): Route {
  return () => ({ status, headers: { location }, body: Readable.from([]) });
}

describe("isPublicUnicastIp", () => {
  it.each([
    "0.0.0.0",
    "0.1.2.3",
    "10.0.0.1",
    "100.64.0.1",
    "100.127.255.254",
    "127.0.0.1",
    "127.255.255.255",
    "169.254.169.254",
    "169.254.0.1",
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.8",
    "192.0.2.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.19.255.255",
    "198.51.100.7",
    "203.0.113.9",
    "224.0.0.1",
    "239.255.255.250",
    "240.0.0.1",
    "255.255.255.255",
  ])("rejects private/reserved IPv4 %s", (ip) => {
    expect(isPublicUnicastIp(ip)).toBe(false);
  });

  it.each([
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "::ffff:7f00:1",
    "::ffff:a9fe:a9fe",
    "::ffff:10.0.0.1",
    "::ffff:192.168.0.1",
    "::ffff:0:127.0.0.1",
    "::ffff:0:10.1.2.3",
    "::ffff:0:8.8.8.8",
    "::ffff:0:1.1.1.1",
    "::127.0.0.1",
    "64:ff9b::a9fe:a9fe",
    "64:ff9b::8.8.8.8",
    "100::1",
    "2001:db8::1",
    "2001::1",
    "2002:7f00:1::1",
    "2002:7f00:0001::",
    "fc00::1",
    "fd12:3456:789a::1",
    "fe80::1",
    "fe80::1%eth0",
    "febf::1",
    "fec0::1",
    "ff02::1",
    "[::1]",
  ])("rejects private/reserved IPv6 %s", (ip) => {
    expect(isPublicUnicastIp(ip)).toBe(false);
  });

  it.each([PUBLIC_V4, "8.8.8.8", "1.1.1.1", "172.32.0.1", "100.128.0.1", "::ffff:93.184.216.34", "::ffff:5db8:d822", PUBLIC_V6, "2607:f8b0:4005:80a::200e", "2002:5db8:d822::1"])(
    "accepts public unicast %s",
    (ip) => {
      expect(isPublicUnicastIp(ip)).toBe(true);
    }
  );

  it.each(["", "not-an-ip", "256.1.1.1", "1.2.3", "example.com", "1::2::3"])(
    "rejects unparsable %s",
    (ip) => {
      expect(isPublicUnicastIp(ip)).toBe(false);
    }
  );
});

describe("validateFetchUrl", () => {
  it("accepts an https URL on the default port and normalizes explicit :443", () => {
    expect(validateFetchUrl("https://www.congress.gov/bill/1").hostname).toBe("www.congress.gov");
    expect(validateFetchUrl("https://www.congress.gov:443/x").port).toBe("");
    expect(validateFetchUrl("https://www.congress.gov./bill/1").hostname).toBe("www.congress.gov.");
  });

  it.each([
    ["http://www.congress.gov/", "plain http"],
    ["ftp://www.congress.gov/", "ftp"],
    ["file:///etc/passwd", "file"],
    ["https://www.congress.gov:8443/", "non-443 port"],
    ["https://user:pass@www.congress.gov/", "userinfo"],
    ["https://user@www.congress.gov/", "username only"],
    ["https://127.0.0.1/", "IPv4 literal"],
    ["https://[::1]/", "IPv6 literal"],
    ["https://2130706433/", "integer IPv4 literal"],
    ["https://0x7f.1/", "hex IPv4 literal"],
    ["https://localhost/", "localhost"],
    ["https://LOCALHOST./", "localhost with trailing dot"],
    ["https://127.1/", "2-part IPv4"],
    ["https://10.1/", "2-part RFC1918"],
    ["https://0177.0.0.1/", "octal IPv4"],
    ["https://[::ffff:0:127.0.0.1]/", "IPv4-translated loopback"],
    ["https://[2002:7f00:1::]/", "6to4 loopback"],
    ["https://[64:ff9b::127.0.0.1]/", "NAT64 loopback"],
    ["https://0.0.0.0/", "unspecified IPv4"],
    ["https://255.255.255.255/", "broadcast"],
    ["https://api.localhost/", "*.localhost"],
    ["https://printer.local/", "*.local"],
    ["https://metadata.google.internal/", "*.internal"],
    ["not a url", "garbage"],
  ])("rejects %s (%s)", (url) => {
    expectSyncCode(() => validateFetchUrl(url), "INVALID_URL");
  });

  it("allowPrivateHosts permits literals and local names but not http or other ports", () => {
    expect(validateFetchUrl("https://127.0.0.1/", { allowPrivateHosts: true }).hostname).toBe(
      "127.0.0.1"
    );
    expect(validateFetchUrl("https://localhost/", { allowPrivateHosts: true }).hostname).toBe(
      "localhost"
    );
    expectSyncCode(
      () => validateFetchUrl("http://localhost/", { allowPrivateHosts: true }),
      "INVALID_URL"
    );
    expectSyncCode(
      () => validateFetchUrl("https://localhost:8080/", { allowPrivateHosts: true }),
      "INVALID_URL"
    );
  });
});

describe("isHostAllowed", () => {
  it("matches exact hosts and *.domain wildcards from the default list", () => {
    expect(isHostAllowed("congress.gov")).toBe(true);
    expect(isHostAllowed("api.congress.gov")).toBe(true);
    expect(isHostAllowed("WWW.FederalRegister.gov.")).toBe(true);
    expect(isHostAllowed("services.arcgis.com")).toBe(true);
    expect(isHostAllowed("services1.arcgis.com")).toBe(true);
    expect(isHostAllowed("a.b.arcgis.com")).toBe(true);
    expect(isHostAllowed("ocrcas.ed.gov")).toBe(true);
    expect(isHostAllowed("congress.gov.")).toBe(true);
    expect(isHostAllowed("API.Congress.GOV.")).toBe(true);
  });

  it("rejects look-alikes and the bare wildcard apex", () => {
    expect(isHostAllowed("evilarcgis.com")).toBe(false);
    expect(isHostAllowed("arcgis.com")).toBe(false);
    expect(isHostAllowed("arcgis.com.evil.com")).toBe(false);
    expect(isHostAllowed("congress.gov.evil.com")).toBe(false);
    expect(isHostAllowed("notcongress.gov")).toBe(false);
    expect(isHostAllowed("federalregister.gov.attacker.net")).toBe(false);
    expect(isHostAllowed("example.com")).toBe(false);
    expect(isHostAllowed("")).toBe(false);
  });

  it("supports a custom list", () => {
    expect(isHostAllowed("example.org", ["example.org"])).toBe(true);
    expect(isHostAllowed("x.example.org", ["*.example.org"])).toBe(true);
    expect(isHostAllowed("example.org", ["*.example.org"])).toBe(false);
  });

  it("seeds every required default host", () => {
    for (const h of [
      "*.arcgis.com",
      "legiscan.com",
      "api.legiscan.com",
      "storage.courtlistener.com",
      "tigerweb.geo.census.gov",
      "www.cityhealthdashboard.com",
    ]) {
      expect(DEFAULT_ALLOWED_HOSTS).toContain(h);
    }
  });
});

describe("pinned connection (DNS-rebinding protection)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("createPinnedLookup always answers with the vetted address, whatever is asked", async () => {
    const lookup = createPinnedLookup(PUBLIC_V4, 4) as unknown as (
      h: string,
      o: unknown,
      cb?: unknown
    ) => void;
    const single = await new Promise<[string, number]>((resolve) =>
      lookup("rebind.example", {}, (_e: unknown, a: string, f: number) => resolve([a, f]))
    );
    expect(single).toEqual([PUBLIC_V4, 4]);
    const all = await new Promise<unknown>((resolve) =>
      lookup("rebind.example", { all: true }, (_e: unknown, a: unknown) => resolve(a))
    );
    expect(all).toEqual([{ address: PUBLIC_V4, family: 4 }]);
    const autoSelect = await new Promise<unknown>((resolve) =>
      lookup(
        "rebind.example",
        { all: true, family: 0, hints: 0, verbatim: true },
        (_e: unknown, a: unknown) => resolve(a)
      )
    );
    expect(autoSelect).toEqual([{ address: PUBLIC_V4, family: 4 }]);
    const legacy = await new Promise<string>((resolve) =>
      lookup("rebind.example", (_e: unknown, a: string) => resolve(a))
    );
    expect(legacy).toBe(PUBLIC_V4);
  });

  it("buildPinnedRequestOptions keeps hostname for SNI/Host but pins the IP", () => {
    const opts = buildPinnedRequestOptions(
      new URL("https://services.arcgis.com/a/b?f=json"),
      PUBLIC_V6,
      6,
      { accept: "*/*", host: "evil.example" }
    );
    expect(opts.hostname).toBe("services.arcgis.com");
    expect(opts.servername).toBe("services.arcgis.com");
    expect(opts.port).toBe(443);
    expect(opts.path).toBe("/a/b?f=json");
    expect((opts.headers as Record<string, string>).host).toBe("services.arcgis.com");
    expect(opts.agent).toBe(false);
    expect(opts.rejectUnauthorized).toBe(true);
    expect((opts as https.RequestOptions & { autoSelectFamily?: boolean }).autoSelectFamily).toBe(
      false
    );
    expect(opts.family).toBe(6);
    expect(typeof opts.lookup).toBe("function");
  });

  it("defaultTransport hands https.request a lookup that resolves only to the pinned IP", async () => {
    let captured: https.RequestOptions | undefined;
    vi.spyOn(https, "request").mockImplementation(((
      options: https.RequestOptions,
      cb: (res: unknown) => void
    ) => {
      captured = options;
      const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
      req.end = () => {
        const res = Object.assign(Readable.from([Buffer.from("ok")]), {
          statusCode: 200,
          headers: { "content-type": "text/plain" },
        });
        cb(res);
      };
      req.destroy = () => undefined;
      return req;
    }) as unknown as typeof https.request);

    const controller = new AbortController();
    const res = await defaultTransport({
      url: new URL("https://www.congress.gov/x"),
      address: PUBLIC_V4,
      family: 4,
      headers: { accept: "*/*" },
      signal: controller.signal,
      timeoutMs: 1000,
    });
    expect(res.status).toBe(200);
    expect(captured?.servername).toBe("www.congress.gov");
    expect((captured?.headers as Record<string, string>).host).toBe("www.congress.gov");
    const pinned = await new Promise<string>((resolve) =>
      (captured?.lookup as unknown as (h: string, o: unknown, cb: unknown) => void)(
        "www.congress.gov",
        {},
        (_e: unknown, a: string) => resolve(a)
      )
    );
    expect(pinned).toBe(PUBLIC_V4);
  });

  it("passes the vetted address to the transport and resolves each host once", async () => {
    const lookup = staticLookup({ "www.congress.gov": [PUBLIC_V4] });
    const transport = mockTransport({ "https://www.congress.gov/a": ok("hello") });
    const res = await safeFetch("https://www.congress.gov/a", { lookup, transport });
    expect(await readSafeFetchText(res)).toBe("hello");
    expect(await res.bytesReadPromise).toBe(5);
    expect(lookup.calls).toEqual(["www.congress.gov"]);
    expect(transport.requests[0].address).toBe(PUBLIC_V4);
    expect(transport.requests[0].family).toBe(4);
    expect(transport.requests[0].headers["accept-encoding"]).toBe("identity");
    expect(res.remoteAddress).toBe(PUBLIC_V4);
    expect(res.status).toBe(200);
    expect(res.redirectCount).toBe(0);
    expect(res.finalUrl).toBe("https://www.congress.gov/a");
  });

  it("blocks when ANY resolved address is private (mixed answer)", async () => {
    const lookup = staticLookup({ "www.congress.gov": [PUBLIC_V4, "127.0.0.1"] });
    const transport = mockTransport({});
    await expectCode(
      safeFetch("https://www.congress.gov/a", { lookup, transport }),
      "PRIVATE_IP_BLOCKED"
    );
    expect(transport.requests).toHaveLength(0);

    const mixedFamily = staticLookup({ "www.congress.gov": [PUBLIC_V6, "10.0.0.1"] });
    await expectCode(
      safeFetch("https://www.congress.gov/a", { lookup: mixedFamily, transport: mockTransport({}) }),
      "PRIVATE_IP_BLOCKED"
    );
  });

  it("blocks metadata / IPv4-mapped answers", async () => {
    for (const addr of ["169.254.169.254", "::ffff:169.254.169.254", "fd00::1"]) {
      const lookup = staticLookup({ "services.arcgis.com": [addr] });
      await expectCode(
        safeFetch("https://services.arcgis.com/x", { lookup, transport: mockTransport({}) }),
        "PRIVATE_IP_BLOCKED"
      );
    }
  });

  it("fails with NETWORK_ERROR when DNS returns nothing or throws", async () => {
    await expectCode(
      safeFetch("https://www.congress.gov/a", {
        lookup: async () => [],
        transport: mockTransport({}),
      }),
      "NETWORK_ERROR"
    );
    await expectCode(
      safeFetch("https://www.congress.gov/a", {
        lookup: async () => {
          throw new Error("ENOTFOUND");
        },
        transport: mockTransport({}),
      }),
      "NETWORK_ERROR"
    );
  });
});

describe("safeFetch host policy", () => {
  it("rejects hosts not on the allowlist before any DNS lookup", async () => {
    const lookup = staticLookup({});
    await expectCode(
      safeFetch("https://evilarcgis.com/x", { lookup, transport: mockTransport({}) }),
      "HOST_NOT_ALLOWED"
    );
    expect(lookup.calls).toHaveLength(0);
  });

  it("honours additionalAllowedHosts", async () => {
    const res = await safeFetch("https://data.example.org/x", {
      additionalAllowedHosts: ["data.example.org"],
      lookup: staticLookup({}),
      transport: mockTransport({ "https://data.example.org/x": ok("1") }),
    });
    expect(await readSafeFetchText(res)).toBe("1");
  });

  it("trustedByProvenance skips the allowlist but still blocks private IPs", async () => {
    const res = await safeFetch("https://www.legis.state.example.us/bill.pdf", {
      trustedByProvenance: true,
      lookup: staticLookup({}),
      transport: mockTransport({ "https://www.legis.state.example.us/bill.pdf": ok("%PDF-1.7") }),
    });
    expect(res.status).toBe(200);
    await res.body.cancel();

    await expectCode(
      safeFetch("https://intranet.example.us/x", {
        trustedByProvenance: true,
        lookup: staticLookup({ "intranet.example.us": ["10.1.2.3"] }),
        transport: mockTransport({}),
      }),
      "PRIVATE_IP_BLOCKED"
    );
    await expectCode(
      safeFetch("http://legis.example.us/x", {
        trustedByProvenance: true,
        lookup: staticLookup({}),
        transport: mockTransport({}),
      }),
      "INVALID_URL"
    );
    await expectCode(
      safeFetch("https://127.0.0.1/x", {
        trustedByProvenance: true,
        lookup: staticLookup({}),
        transport: mockTransport({}),
      }),
      "INVALID_URL"
    );
  });

  it("allowPrivateHosts opt-in lets a private answer through", async () => {
    const res = await safeFetch("https://www.congress.gov/a", {
      allowPrivateHosts: true,
      lookup: staticLookup({ "www.congress.gov": ["10.0.0.5"] }),
      transport: mockTransport({ "https://www.congress.gov/a": ok("x") }),
    });
    expect(res.remoteAddress).toBe("10.0.0.5");
    await res.body.cancel();
  });
});

describe("safeFetch redirects", () => {
  it("follows allowed redirects, re-resolving and re-pinning each hop", async () => {
    const lookup = staticLookup({
      "www.congress.gov": [PUBLIC_V4],
      "api.congress.gov": ["8.8.8.8"],
    });
    const transport = mockTransport({
      "https://www.congress.gov/a": redirect("https://api.congress.gov/b"),
      "https://api.congress.gov/b": redirect("/c", 301),
      "https://api.congress.gov/c": ok("done"),
    });
    const res = await safeFetch("https://www.congress.gov/a", {
      lookup,
      transport,
      headers: { authorization: "Bearer secret" },
    });
    expect(await readSafeFetchText(res)).toBe("done");
    expect(res.redirectCount).toBe(2);
    expect(res.finalUrl).toBe("https://api.congress.gov/c");
    expect(res.requestUrl).toBe("https://www.congress.gov/a");
    expect(lookup.calls).toEqual(["www.congress.gov", "api.congress.gov", "api.congress.gov"]);
    expect(transport.requests.map((r) => r.address)).toEqual([PUBLIC_V4, "8.8.8.8", "8.8.8.8"]);
    // Credentials are dropped once the origin changes.
    expect(transport.requests[0].headers.authorization).toBe("Bearer secret");
    expect(transport.requests[1].headers.authorization).toBeUndefined();
  });

  it("re-validates protocol-relative, relative, and 307/308 redirects", async () => {
    await expectCode(
      safeFetch("https://www.congress.gov/a", {
        lookup: staticLookup({}),
        transport: mockTransport({
          "https://www.congress.gov/a": redirect("//evil.example/x", 307),
        }),
      }),
      "HOST_NOT_ALLOWED"
    );

    const transport = mockTransport({
      "https://www.congress.gov/a": redirect("/b", 308),
      "https://www.congress.gov/b": ok("ok308"),
    });
    const res = await safeFetch("https://www.congress.gov/a", {
      lookup: staticLookup({}),
      transport,
    });
    expect(await readSafeFetchText(res)).toBe("ok308");
    expect(res.redirectCount).toBe(1);
  });

  it("strips Cookie/Proxy-Authorization on cross-origin redirects and ignores caller Host", async () => {
    const transport = mockTransport({
      "https://www.congress.gov/a": redirect("https://api.congress.gov/b"),
      "https://api.congress.gov/b": ok("n"),
    });
    const res = await safeFetch("https://www.congress.gov/a", {
      lookup: staticLookup({}),
      transport,
      headers: {
        Cookie: "sid=1",
        "Proxy-Authorization": "Basic abc",
        Host: "evil.example",
        Authorization: "Bearer x",
      },
    });
    expect(await readSafeFetchText(res)).toBe("n");
    expect(transport.requests[0].headers.host).toBeUndefined();
    expect(transport.requests[0].headers.cookie).toBe("sid=1");
    expect(transport.requests[1].headers.cookie).toBeUndefined();
    expect(transport.requests[1].headers["proxy-authorization"]).toBeUndefined();
    expect(transport.requests[1].headers.authorization).toBeUndefined();
  });

  it("rejects a redirect whose target resolves to a private IP", async () => {
    const transport = mockTransport({
      "https://www.congress.gov/a": redirect("https://evil.arcgis.com/x"),
    });
    await expectCode(
      safeFetch("https://www.congress.gov/a", {
        lookup: staticLookup({ "evil.arcgis.com": ["169.254.169.254"] }),
        transport,
      }),
      "PRIVATE_IP_BLOCKED"
    );
    expect(transport.requests).toHaveLength(1);
  });

  it("rejects redirects to disallowed hosts, http, IP literals and other ports", async () => {
    const cases: Array<[string, string]> = [
      ["https://attacker.example/x", "HOST_NOT_ALLOWED"],
      ["http://api.congress.gov/x", "INVALID_URL"],
      ["https://127.0.0.1/x", "INVALID_URL"],
      ["https://[::ffff:7f00:1]/x", "INVALID_URL"],
      ["https://api.congress.gov:8080/x", "INVALID_URL"],
      ["https://localhost/x", "INVALID_URL"],
    ];
    for (const [location, code] of cases) {
      await expectCode(
        safeFetch("https://www.congress.gov/a", {
          lookup: staticLookup({}),
          transport: mockTransport({ "https://www.congress.gov/a": redirect(location) }),
        }),
        code
      );
    }
  });

  it("enforces maxRedirects", async () => {
    const transport = mockTransport({
      "https://www.congress.gov/1": redirect("/2"),
      "https://www.congress.gov/2": redirect("/3"),
      "https://www.congress.gov/3": redirect("/4"),
      "https://www.congress.gov/4": redirect("/5"),
      "https://www.congress.gov/5": ok("never"),
    });
    await expectCode(
      safeFetch("https://www.congress.gov/1", { lookup: staticLookup({}), transport }),
      "TOO_MANY_REDIRECTS"
    );
    expect(transport.requests).toHaveLength(4);

    await expectCode(
      safeFetch("https://www.congress.gov/1", {
        lookup: staticLookup({}),
        transport: mockTransport({ "https://www.congress.gov/1": redirect("/2") }),
        maxRedirects: 0,
      }),
      "TOO_MANY_REDIRECTS"
    );
  });
});

describe("safeFetch size limits and timeouts", () => {
  it("rejects an oversized Content-Length before reading the body", async () => {
    const body = new PassThrough();
    const destroy = vi.spyOn(body, "destroy");
    await expectCode(
      safeFetch("https://www.congress.gov/big", {
        maxBytes: 100,
        lookup: staticLookup({}),
        transport: async () => ({ status: 200, headers: { "content-length": "101" }, body }),
      }),
      "RESPONSE_TOO_LARGE"
    );
    expect(destroy).toHaveBeenCalled();
  });

  it("rejects spoofed Content-Length (negative, NaN, mixed duplicates) before reading", async () => {
    for (const cl of ["-1", "NaN", "10, 999999", ["5", "50000000"]]) {
      const body = new PassThrough();
      const destroy = vi.spyOn(body, "destroy");
      await expectCode(
        safeFetch("https://www.congress.gov/spoof", {
          maxBytes: 100,
          lookup: staticLookup({}),
          transport: async () => ({
          status: 200,
          headers: { "content-length": cl } as IncomingHttpHeaders,
          body,
        }),
        }),
        "RESPONSE_TOO_LARGE"
      );
      expect(destroy).toHaveBeenCalled();
    }
  });

  it("aborts mid-stream when actual bytes exceed maxBytes (lying/missing Content-Length)", async () => {
    let produced = 0;
    const source = new Readable({
      read() {
        produced += 1;
        if (produced > 1000) this.push(null);
        else this.push(Buffer.alloc(40, 0x61));
      },
    });
    const res = await safeFetch("https://www.congress.gov/stream", {
      maxBytes: 100,
      lookup: staticLookup({}),
      transport: async () => ({ status: 200, headers: { "content-length": "10" }, body: source }),
    });
    await expectCode(readSafeFetchBuffer(res), "RESPONSE_TOO_LARGE");
    await expectCode(res.bytesReadPromise, "RESPONSE_TOO_LARGE");
    expect(source.destroyed).toBe(true);
    expect(produced).toBeLessThan(10);
  });

  it("returns the body when exactly at the limit", async () => {
    const res = await safeFetch("https://www.congress.gov/ok", {
      maxBytes: 6,
      lookup: staticLookup({}),
      transport: mockTransport({
        "https://www.congress.gov/ok": ok([Buffer.from("abc"), Buffer.from("def")]),
      }),
    });
    expect((await readSafeFetchBuffer(res)).toString()).toBe("abcdef");
    expect(await res.bytesReadPromise).toBe(6);
  });

  it("readSafeFetchBuffer applies its own tighter cap", async () => {
    const res = await safeFetch("https://www.congress.gov/ok", {
      lookup: staticLookup({}),
      transport: mockTransport({ "https://www.congress.gov/ok": ok("0123456789") }),
    });
    await expectCode(readSafeFetchBuffer(res, 5), "RESPONSE_TOO_LARGE");
  });

  it("times out a transport that never responds", async () => {
    const transport: SafeTransport = (req) =>
      new Promise((_resolve, reject) => {
        req.signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    await expectCode(
      safeFetch("https://www.congress.gov/slow", {
        timeoutMs: 30,
        lookup: staticLookup({}),
        transport,
      }),
      "TIMEOUT"
    );
  });

  it("times out a hung DNS lookup", async () => {
    await expectCode(
      safeFetch("https://www.congress.gov/slow", {
        timeoutMs: 30,
        lookup: () => new Promise<LookupAddress[]>(() => undefined),
        transport: mockTransport({}),
      }),
      "TIMEOUT"
    );
  });

  it("times out a body that stalls mid-stream", async () => {
    const body = new PassThrough();
    body.write(Buffer.from("partial"));
    const res = await safeFetch("https://www.congress.gov/stall", {
      timeoutMs: 40,
      lookup: staticLookup({}),
      transport: async () => ({ status: 200, headers: {}, body }),
    });
    await expectCode(readSafeFetchBuffer(res), "TIMEOUT");
  });

  it("destroy()s the Node stream when the caller cancels the web body", async () => {
    const body = new PassThrough();
    const res = await safeFetch("https://www.congress.gov/cancel", {
      lookup: staticLookup({}),
      transport: async () => ({ status: 200, headers: {}, body }),
    });
    await res.body.cancel();
    expect(body.destroyed).toBe(true);
  });

  it("maps transport failures to NETWORK_ERROR", async () => {
    await expectCode(
      safeFetch("https://www.congress.gov/x", {
        lookup: staticLookup({}),
        transport: async () => {
          throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" });
        },
      }),
      "NETWORK_ERROR"
    );
  });
});

describe("sniffContentType", () => {
  const enc = (s: string) => new TextEncoder().encode(s);

  it("detects PDF by magic bytes", () => {
    expect(sniffContentType(enc("%PDF-1.7\n..."))).toBe("application/pdf");
  });

  it("detects ZIP and DOCX", () => {
    const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("....data.csv")]);
    expect(sniffContentType(zip)).toBe("application/zip");
    const name = Buffer.from("word/document.xml");
    const header = Buffer.alloc(30);
    header[0] = 0x50;
    header[1] = 0x4b;
    header[2] = 0x03;
    header[3] = 0x04;
    header.writeUInt16LE(name.length, 26);
    const docx = Buffer.concat([header, name]);
    expect(sniffContentType(docx, "application/zip")).toBe(DOCX_MIME);
    const polyglot = Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      Buffer.alloc(26),
      Buffer.from("not-a-name....word/document.xml"),
    ]);
    expect(sniffContentType(polyglot)).toBe("application/zip");
  });

  it("detects DOCX via a central-directory header and survives truncated headers", () => {
    // A real archive starts with a local header; the central directory that
    // names word/ parts can follow within the first 64 KiB.
    const localName = Buffer.from("mimetype");
    const local = Buffer.alloc(30);
    local[0] = 0x50;
    local[1] = 0x4b;
    local[2] = 0x03;
    local[3] = 0x04;
    local.writeUInt16LE(localName.length, 26);
    const centralName = Buffer.from("word/media/image1.png");
    const central = Buffer.alloc(46);
    central[0] = 0x50;
    central[1] = 0x4b;
    central[2] = 0x01;
    central[3] = 0x02;
    central.writeUInt16LE(centralName.length, 28);
    const docxCentral = Buffer.concat([local, localName, central, centralName]);
    expect(sniffContentType(docxCentral)).toBe(DOCX_MIME);

    // Central header truncated below the 46-byte minimum must not crash
    // and must not claim DOCX.
    expect(sniffContentType(docxCentral.subarray(0, 44))).toBe("application/zip");

    // Local header ending exactly at the buffer boundary (name past the end).
    const bareLocal = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
    const bare = Buffer.concat([bareLocal, Buffer.alloc(26)]);
    expect(sniffContentType(bare)).toBe("application/zip");

    // A name shorter than "word/" must not count.
    const shortName = Buffer.from("word");
    const shortHeader = Buffer.alloc(30);
    shortHeader[0] = 0x50;
    shortHeader[1] = 0x4b;
    shortHeader[2] = 0x03;
    shortHeader[3] = 0x04;
    shortHeader.writeUInt16LE(shortName.length, 26);
    expect(sniffContentType(Buffer.concat([shortHeader, shortName]))).toBe("application/zip");
  });

  it("detects XML, JSON and HTML", () => {
    expect(sniffContentType(enc('<?xml version="1.0"?><feed/>'))).toBe("application/xml");
    expect(sniffContentType(enc('﻿  {"a": [1, 2]}'))).toBe("application/json");
    expect(sniffContentType(enc("[1,2,3]"))).toBe("application/json");
    expect(sniffContentType(enc("<!DOCTYPE html><html></html>"))).toBe("text/html");
    expect(sniffContentType(enc("\n  <script>alert(1)</script>"))).toBe("text/html");
  });

  it("strips a UTF-8 BOM before XML, HTML and CSV classification", () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
    const withBom = (s: string) => Buffer.concat([Buffer.from(bom), Buffer.from(s)]);
    expect(sniffContentType(withBom('<?xml version="1.0"?><x/>'))).toBe("application/xml");
    expect(sniffContentType(withBom("<html><body>x</body></html>"))).toBe("text/html");
    expect(sniffContentType(withBom("<!DOCTYPE html><html></html>"))).toBe("text/html");
    expect(sniffContentType(withBom("a,b\n1,2\n"))).toBe("text/csv");
  });

  it("classifies text, CSV and binary", () => {
    expect(sniffContentType(enc("# Title\n\nSome markdown."))).toBe("text/plain");
    expect(sniffContentType(enc("a,b,c\n1,2,3\n4,5,6\n"))).toBe("text/csv");
    expect(sniffContentType(enc("single"), "text/csv; charset=utf-8")).toBe("text/csv");
    expect(sniffContentType(enc("{not json"))).toBe("text/plain");
    expect(sniffContentType(new Uint8Array([0xff, 0xfe, 0x00, 0x01]))).toBe(
      "application/octet-stream"
    );
    expect(sniffContentType(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x01, 0x01]))).toBe(
      "application/octet-stream"
    );
    expect(sniffContentType(enc("MZ\0\0this is a pe header"))).toBe("application/octet-stream");
    expect(sniffContentType(new Uint8Array([0x01, 0x02, 0x41, 0x42]))).toBe(
      "application/octet-stream"
    );
  });

  it("never trusts a spoofed Content-Type", () => {
    expect(sniffContentType(enc("<html><script>x</script></html>"), "application/pdf")).toBe(
      "text/html"
    );
    expect(sniffContentType(enc("%PDF-1.4"), "text/html")).toBe("application/pdf");
    expect(sniffContentType(enc("<svg onload=alert(1)>"), "image/png")).toBe("text/html");
    expect(sniffContentType(enc("hello"), "application/json")).toBe("text/plain");
  });
});
