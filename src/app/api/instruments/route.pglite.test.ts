import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";

/**
 * County / municipal `ORDINANCE` support end to end against in-memory PGlite
 * with the real migrations: manual creation through POST, filtering through
 * GET `?it=ordinance&p=vii`, and the legacy federal / state comparison left
 * unchanged. Jurisdiction codes and ordinance identifiers are synthetic.
 */
const { holder, auth, featureConfig } = vi.hoisted(() => ({
  holder: { prisma: null as unknown as PrismaClient },
  auth: vi.fn(),
  featureConfig: {
    enabledPillars: ["title_ix", "title_vi", "title_vii", "ada_504"],
    enabledPillarTokens: ["ix", "vi", "vii", "ada"],
  },
}));

vi.mock("@/lib/auth", () => ({ auth }));
vi.mock("@/lib/feature-config", () => ({ getFeatureConfig: vi.fn(async () => featureConfig) }));
vi.mock("@/lib/db", () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, key) {
        const client = holder.prisma as unknown as Record<string | symbol, unknown>;
        const value = client[key];
        return typeof value === "function" ? value.bind(client) : value;
      },
    }
  ),
}));

import {
  bootstrapLocalPGlite,
  type LocalDatabaseHandle,
} from "@/lib/local-runtime/pglite-bootstrap";
import { getDefaultComparisonCodes, getJurisdictions } from "@/lib/queries";
import type { Instrument } from "@/types";
import { GET, POST } from "./route";

const EDITOR = { id: "ed", role: "EDITOR", name: "Ed", email: "ed@example.com", image: null };
const READER = { id: "rd", role: "READER", name: "Rd", email: "rd@example.com", image: null };

const US = "j-ord-us";
const NY = "j-ord-ny";
const COUNTY = "j-ord-county";
const CITY = "j-ord-city";
const CITY2 = "j-ord-city2";

let handle: LocalDatabaseHandle;
let db: PrismaClient;

function signIn(user: unknown) {
  auth.mockResolvedValue(user === null ? null : { user });
}

function post(body: unknown) {
  return POST(
    new Request("http://localhost/api/instruments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

async function list(query: string): Promise<{ status: number; body: unknown }> {
  const res = await GET(new Request(`http://localhost/api/instruments?${query}`));
  return { status: res.status, body: await res.json() };
}

const identifiers = (body: unknown) => (body as Instrument[]).map((i) => i.identifier).sort();

beforeAll(async () => {
  handle = await bootstrapLocalPGlite({ inMemory: true, seedOnFirstRun: false });
  db = handle.prisma;
  holder.prisma = db;

  await db.jurisdiction.createMany({
    data: [
      { id: US, code: "US", name: "United States", level: "FEDERAL" },
      { id: NY, code: "NY", name: "New York", level: "STATE" },
      { id: COUNTY, code: "TEST-COUNTY-NY", name: "Test County, NY", level: "COUNTY" },
      { id: CITY, code: "TEST-CITY-NY", name: "Test City, NY", level: "MUNICIPAL" },
      { id: CITY2, code: "TEST-CITY-NJ", name: "Test City, NJ", level: "MUNICIPAL" },
    ],
  });

  const make = (jurisdictionId: string, identifier: string, type: "BILL" | "REGULATION" | "ORDINANCE", pillarId: string) =>
    db.instrument.create({
      data: {
        jurisdictionId,
        type,
        identifier,
        title: identifier,
        status: "EFFECTIVE",
        source: "manual",
        pillars: { create: [{ pillarId, triageStatus: "RELEVANT" }] },
      },
    });
  await make(US, "FED-REG-VII", "REGULATION", "title_vii");
  await make(US, "FED-REG-IX", "REGULATION", "title_ix");
  await make(NY, "NY-BILL-VII", "BILL", "title_vii");
  await make(NY, "NY-BILL-IX", "BILL", "title_ix");
  await make(CITY, "CITY-IX-ORD", "ORDINANCE", "title_ix");
}, 60_000);

afterAll(async () => {
  await handle?.close();
});

beforeEach(() => {
  auth.mockReset();
  featureConfig.enabledPillars = ["title_ix", "title_vi", "title_vii", "ada_504"];
  featureConfig.enabledPillarTokens = ["ix", "vi", "vii", "ada"];
});

describe("county / municipal ORDINANCE instruments", () => {
  it("lets an editor create a Title VII pay-transparency ordinance for county and municipal jurisdictions", async () => {
    signIn(EDITOR);
    for (const [jurisdictionId, identifier] of [
      [COUNTY, "TEST-COUNTY-LL-1"],
      [CITY, "TEST-CITY-LL-32"],
      [CITY2, "TEST-CITY2-ORD-7"],
    ] as const) {
      const res = await post({
        jurisdictionId,
        type: "ORDINANCE",
        identifier,
        title: `Salary range disclosure (${identifier})`,
        status: "EFFECTIVE",
        settings: ["employment"],
        pillarIds: ["title_vii"],
        triageStatus: "RELEVANT",
      });
      expect(res.status, identifier).toBe(201);
      const created = (await res.json()) as Instrument;
      expect(created.type).toBe("ORDINANCE");
      expect(created.jurisdiction.id).toBe(jurisdictionId);
      expect(["COUNTY", "MUNICIPAL"]).toContain(created.jurisdiction.level);
    }
    const stored = await db.instrumentPillar.findMany({
      where: { instrument: { type: "ORDINANCE", jurisdictionId: { in: [COUNTY, CITY, CITY2] } } },
      select: { pillarId: true },
    });
    expect(stored.filter((p) => p.pillarId === "title_vii")).toHaveLength(3);
  });

  it("filters ordinances with ?it=ordinance&p=vii across federal, state, county and municipal columns", async () => {
    signIn(READER);
    const all = [US, NY, COUNTY, CITY, CITY2].join(",");
    const res = await list(`jurisdictionIds=${all}&it=ordinance&p=vii`);
    expect(res.status).toBe(200);
    expect(identifiers(res.body)).toEqual(["TEST-CITY-LL-32", "TEST-CITY2-ORD-7", "TEST-COUNTY-LL-1"]);
    const levels = new Set((res.body as Instrument[]).map((i) => i.jurisdiction.level));
    expect([...levels].sort()).toEqual(["COUNTY", "MUNICIPAL"]);

    // Default pillar (Title IX) still applies when `p` is omitted.
    expect(identifiers((await list(`jurisdictionIds=${all}&it=ordinance`)).body)).toEqual(["CITY-IX-ORD"]);
    // Multiple types and pillars, comma-separated or repeated.
    expect(identifiers((await list(`jurisdictionIds=${all}&it=ordinance,regulation&p=vii`)).body)).toEqual([
      "FED-REG-VII",
      "TEST-CITY-LL-32",
      "TEST-CITY2-ORD-7",
      "TEST-COUNTY-LL-1",
    ]);
    expect(identifiers((await list(`jurisdictionIds=${CITY}&it=ordinance&p=ix&p=vii`)).body)).toEqual([
      "CITY-IX-ORD",
      "TEST-CITY-LL-32",
    ]);
    expect(identifiers((await list(`jurisdictionIds=${all}&it=ordinance&st=proposed&p=vii`)).body)).toEqual([]);
  });

  it("keeps the legacy federal / state comparison unchanged without filters", async () => {
    signIn(READER);
    const res = await list(`jurisdictionIds=${US},${NY},${CITY}`);
    expect(res.status).toBe(200);
    expect(identifiers(res.body)).toEqual(["CITY-IX-ORD", "FED-REG-IX", "NY-BILL-IX"]);
  });

  it("rejects unknown filter values and unauthenticated requests", async () => {
    signIn(READER);
    const bad = await list(`jurisdictionIds=${CITY}&it=ordnance`);
    expect(bad.status).toBe(400);
    expect((bad.body as { error: string }).error).toMatch(/Unknown it value "ordnance"/);
    expect((await list(`jurisdictionIds=${CITY}&p=title_vii`)).status).toBe(400);
    expect((await list(`jurisdictionIds=${CITY}&st=enacted`)).status).toBe(400);
    expect((await list("it=ordinance")).status).toBe(400); // jurisdictionIds still required
    signIn(null);
    expect((await list(`jurisdictionIds=${CITY}&it=ordinance`)).status).toBe(401);
  });

  it("does not let an omitted p parameter bypass a disabled default pillar", async () => {
    featureConfig.enabledPillars = ["title_vii"];
    featureConfig.enabledPillarTokens = ["vii"];
    signIn(READER);

    const implicit = await list(`jurisdictionIds=${CITY}&it=ordinance`);
    expect(implicit.status).toBe(400);
    expect((implicit.body as { error: string }).error).toMatch(/not enabled/);

    const explicit = await list(`jurisdictionIds=${CITY}&it=ordinance&p=vii`);
    expect(explicit.status).toBe(200);
    expect(identifiers(explicit.body)).toEqual(["TEST-CITY-LL-32"]);
  });

  it("does not let rv=all bypass the verified / RELEVANT clamp", async () => {
    signIn(EDITOR);
    const created = await post({
      jurisdictionId: CITY,
      type: "ORDINANCE",
      identifier: "UNREVIEWED-CITY-ORD",
      title: "Draft ordinance",
      status: "PROPOSED",
      pillarIds: ["title_vii"],
      triageStatus: "UNREVIEWED",
    });
    expect(created.status).toBe(201);
    signIn(READER);
    const all = [US, NY, COUNTY, CITY, CITY2].join(",");
    const leaked = await list(`jurisdictionIds=${all}&it=ordinance&p=vii&rv=all`);
    expect(leaked.status).toBe(200);
    expect(identifiers(leaked.body)).not.toContain("UNREVIEWED-CITY-ORD");
    expect(identifiers(leaked.body)).toEqual(["TEST-CITY-LL-32", "TEST-CITY2-ORD-7", "TEST-COUNTY-LL-1"]);
  });

  it("returns local jurisdictions after federal and state, and never picks them as default columns", async () => {
    const jurisdictions = await getJurisdictions();
    expect(jurisdictions.map((j) => j.level)).toEqual(["FEDERAL", "STATE", "COUNTY", "MUNICIPAL", "MUNICIPAL"]);
    const codes = await getDefaultComparisonCodes(jurisdictions);
    expect(codes[0]).toBe("US");
    expect(codes).toContain("NY");
    expect(codes.some((c) => c.startsWith("TEST-"))).toBe(false);
  });
});
