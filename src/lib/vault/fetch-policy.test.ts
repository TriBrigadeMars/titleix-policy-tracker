import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { findUnique, findMany } = vi.hoisted(() => ({
  findUnique: vi.fn(),
  findMany: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: { fetchHostPolicy: { findUnique, findMany } },
}));

import { SafeFetchError, type SafeTransport } from "@/lib/net/safe-fetch";
import {
  isHostAllowedByPolicy,
  normalizePolicyHost,
  safeFetchWithPolicy,
  validatePolicyHostname,
} from "./fetch-policy";

type Row = { host: string; allowed: boolean };
let rows: Row[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  rows = [
    { host: "www.ed.gov", allowed: true },
    { host: "files.ed.gov", allowed: true },
    { host: "blocked.example.gov", allowed: false },
    { host: "lan-trap.example.gov", allowed: true },
  ];
  findUnique.mockImplementation(async ({ where }: { where: { host: string } }) => {
    const r = rows.find((x) => x.host === where.host);
    return r ? { allowed: r.allowed } : null;
  });
  findMany.mockImplementation(async () => rows.filter((r) => r.allowed).map((r) => ({ host: r.host })));
});

const okTransport: SafeTransport = async () => ({
  status: 200,
  headers: { "content-type": "text/plain" },
  body: Readable.from([Buffer.from("hello")]),
});

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

describe("normalizePolicyHost / validatePolicyHostname", () => {
  it("lower-cases and strips trailing dots", () => {
    expect(normalizePolicyHost("  WWW.Ed.GOV.. ")).toBe("www.ed.gov");
  });

  it("accepts public DNS names", () => {
    expect(validatePolicyHostname("Example.GOV.")).toBe("example.gov");
  });

  it.each([
    "127.0.0.1",
    "10.0.0.1",
    "[::1]",
    "localhost",
    "printer.local",
    "svc.internal",
    "*.ed.gov",
    "ed.gov:8443",
    "https://ed.gov",
    "intranet",
    "-bad.example.com",
    "printer.home.arpa",
    "foo.localhost",
  ])("rejects %s", (h) => {
    expect(validatePolicyHostname(h)).toBeNull();
  });
});

describe("isHostAllowedByPolicy", () => {
  it("matches exact hosts case-insensitively, ignoring trailing dots", async () => {
    await expect(isHostAllowedByPolicy("WWW.ED.GOV.")).resolves.toBe(true);
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { host: "www.ed.gov" } })
    );
  });

  it("does not treat subdomains or parents as matches", async () => {
    await expect(isHostAllowedByPolicy("ed.gov")).resolves.toBe(false);
    await expect(isHostAllowedByPolicy("evil.www.ed.gov")).resolves.toBe(false);
  });

  it("returns false for explicitly denied hosts", async () => {
    await expect(isHostAllowedByPolicy("blocked.example.gov")).resolves.toBe(false);
  });
});

describe("safeFetchWithPolicy", () => {
  it("fetches an allowed host", async () => {
    const res = await safeFetchWithPolicy("https://www.ed.gov/letter.txt", {
      lookup: publicLookup,
      transport: okTransport,
    });
    expect(res.status).toBe(200);
  });

  it("refuses unlisted hosts before any network I/O", async () => {
    const transport = vi.fn(okTransport);
    await expect(
      safeFetchWithPolicy("https://not-listed.example.com/x", { lookup: publicLookup, transport })
    ).rejects.toMatchObject({ code: "HOST_NOT_ALLOWED" });
    expect(transport).not.toHaveBeenCalled();
  });

  it("refuses denied hosts even when trusted by provenance", async () => {
    await expect(
      safeFetchWithPolicy("https://blocked.example.gov/x", {
        trustedByProvenance: true,
        lookup: publicLookup,
        transport: okTransport,
      })
    ).rejects.toMatchObject({ code: "HOST_NOT_ALLOWED" });
  });

  it("allows unlisted hosts only when trusted by provenance", async () => {
    const res = await safeFetchWithPolicy("https://legislature.example.us/bill.pdf", {
      trustedByProvenance: true,
      lookup: publicLookup,
      transport: okTransport,
    });
    expect(res.status).toBe(200);
  });

  it("blocks an allowed host whose DNS answer is a private IP (SSRF)", async () => {
    const transport = vi.fn(okTransport);
    const err = await safeFetchWithPolicy("https://lan-trap.example.gov/", {
      lookup: async () => [{ address: "192.168.1.10", family: 4 }],
      transport,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(SafeFetchError);
    expect(err.code).toBe("PRIVATE_IP_BLOCKED");
    expect(transport).not.toHaveBeenCalled();
  });

  it("ignores a caller-supplied allowPrivateHosts (private ranges stay blocked)", async () => {
    const err = await safeFetchWithPolicy("https://lan-trap.example.gov/", {
      // @ts-expect-error -- not part of the public options; must be stripped
      allowPrivateHosts: true,
      lookup: async () => [{ address: "169.254.169.254", family: 4 }],
      transport: okTransport,
    }).catch((e) => e);
    expect(err.code).toBe("PRIVATE_IP_BLOCKED");
  });

  it("rejects IP-literal URLs", async () => {
    rows.push({ host: "10.0.0.5", allowed: true });
    await expect(
      safeFetchWithPolicy("https://10.0.0.5/", { lookup: publicLookup, transport: okTransport })
    ).rejects.toBeInstanceOf(SafeFetchError);
  });

  it("blocks loopback IPv6 answers even for an allowed host", async () => {
    const transport = vi.fn(okTransport);
    const err = await safeFetchWithPolicy("https://lan-trap.example.gov/", {
      lookup: async () => [{ address: "::1", family: 6 }],
      transport,
    }).catch((e) => e);
    expect(err.code).toBe("PRIVATE_IP_BLOCKED");
    expect(transport).not.toHaveBeenCalled();
  });

  it("follows a redirect to another policy-allowed host", async () => {
    const hops: string[] = [];
    const transport: SafeTransport = async ({ url }) => {
      hops.push(url.href);
      if (url.hostname === "www.ed.gov") {
        return {
          status: 302,
          headers: { location: "https://files.ed.gov/letter.pdf" },
          body: Readable.from([]),
        };
      }
      return {
        status: 200,
        headers: { "content-type": "text/plain" },
        body: Readable.from([Buffer.from("ok")]),
      };
    };
    const res = await safeFetchWithPolicy("https://www.ed.gov/a", {
      lookup: publicLookup,
      transport,
    });
    expect(res.status).toBe(200);
    expect(res.finalUrl).toBe("https://files.ed.gov/letter.pdf");
    expect(hops).toEqual(["https://www.ed.gov/a", "https://files.ed.gov/letter.pdf"]);
  });

  it("re-checks FetchHostPolicy on every redirect hop (denied host)", async () => {
    const hops: string[] = [];
    const transport: SafeTransport = async ({ url }) => {
      hops.push(url.href);
      if (url.hostname === "www.ed.gov") {
        return {
          status: 302,
          headers: { location: "https://blocked.example.gov/secret" },
          body: Readable.from([]),
        };
      }
      return {
        status: 200,
        headers: {},
        body: Readable.from([Buffer.from("should not fetch")]),
      };
    };
    const err = await safeFetchWithPolicy("https://www.ed.gov/a", {
      lookup: publicLookup,
      transport,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(SafeFetchError);
    expect(err.code).toBe("HOST_NOT_ALLOWED");
    expect(hops).toEqual(["https://www.ed.gov/a"]);
  });

  it("re-checks FetchHostPolicy on every redirect hop (unlisted host)", async () => {
    const hops: string[] = [];
    const transport: SafeTransport = async ({ url }) => {
      hops.push(url.href);
      if (url.hostname === "www.ed.gov") {
        return {
          status: 302,
          headers: { location: "https://evil.example.com/x" },
          body: Readable.from([]),
        };
      }
      return {
        status: 200,
        headers: {},
        body: Readable.from([Buffer.from("nope")]),
      };
    };
    await expect(
      safeFetchWithPolicy("https://www.ed.gov/a", { lookup: publicLookup, transport })
    ).rejects.toMatchObject({ code: "HOST_NOT_ALLOWED" });
    expect(hops).toEqual(["https://www.ed.gov/a"]);
  });

  it("does not let trustedByProvenance skip redirect-hop policy checks", async () => {
    const hops: string[] = [];
    const transport: SafeTransport = async ({ url }) => {
      hops.push(url.href);
      if (url.hostname === "legislature.example.us") {
        return {
          status: 302,
          headers: { location: "https://blocked.example.gov/pacer" },
          body: Readable.from([]),
        };
      }
      return {
        status: 200,
        headers: {},
        body: Readable.from([Buffer.from("paid")]),
      };
    };
    const err = await safeFetchWithPolicy("https://legislature.example.us/bill.pdf", {
      trustedByProvenance: true,
      lookup: publicLookup,
      transport,
    }).catch((e) => e);
    expect(err.code).toBe("HOST_NOT_ALLOWED");
    expect(hops).toEqual(["https://legislature.example.us/bill.pdf"]);
  });

  it("allows same-host redirects of a provenance-trusted unlisted URL", async () => {
    const transport: SafeTransport = async ({ url }) => {
      if (url.pathname === "/bill.pdf") {
        return {
          status: 302,
          headers: { location: "/cdn/bill.pdf" },
          body: Readable.from([]),
        };
      }
      return {
        status: 200,
        headers: { "content-type": "application/pdf" },
        body: Readable.from([Buffer.from("%PDF")]),
      };
    };
    const res = await safeFetchWithPolicy("https://legislature.example.us/bill.pdf", {
      trustedByProvenance: true,
      lookup: publicLookup,
      transport,
    });
    expect(res.status).toBe(200);
    expect(res.finalUrl).toBe("https://legislature.example.us/cdn/bill.pdf");
  });
});
