import { beforeEach, expect, it, vi } from "vitest";
const { findMany } = vi.hoisted(() => ({ findMany: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { instrument: { findMany } } }));
import { findSourceConflicts, LEGISCAN_ONLY_STATES } from "./source-policy";
beforeEach(() => { findMany.mockReset(); findMany.mockResolvedValue([]); });

it("queries the other source's bills in the normalized jurisdictions", async () => {
  findMany.mockResolvedValue([{ jurisdiction: { code: "CA" } }]);
  expect(await findSourceConflicts("legiscan", [" ca ", "CA"])).toEqual(["CA"]);
  expect(findMany).toHaveBeenCalledWith({
    where: { type: "BILL", source: "openstates", jurisdiction: { code: { in: ["CA"] } } },
    distinct: ["jurisdictionId"],
    select: { jurisdiction: { select: { code: true } } },
  });
});

it("reserves all six 10th Circuit states for LegiScan even on an empty database", async () => {
  expect(await findSourceConflicts("openstates", [...LEGISCAN_ONLY_STATES])).toEqual([...LEGISCAN_ONLY_STATES].sort());
  expect(await findSourceConflicts("legiscan", [...LEGISCAN_ONLY_STATES])).toEqual([]);
});

it("fails closed on database errors", async () => {
  findMany.mockRejectedValue(new Error("database unavailable"));
  await expect(findSourceConflicts("openstates", ["CA"])).rejects.toThrow("database unavailable");
});


it("recognizes OpenStates jurisdiction aliases so names cannot bypass ownership", async () => {
  expect(await findSourceConflicts("openstates", ["Colorado", "ocd-jurisdiction/country:us/state:wy/government"])).toEqual(["CO", "WY"]);
});

it("registers federalregister as a supported key-free federal source", async () => {
  const { INGEST_SOURCE_POLICIES, isSupportedSource, sourceRequiresApiKey, isSourceConfigured } = await import("./source-policy");
  expect(isSupportedSource("federalregister")).toBe(true);
  expect(isSupportedSource("regulations")).toBe(false);
  expect(isSupportedSource("toString")).toBe(false);
  expect(INGEST_SOURCE_POLICIES.federalregister).toEqual({
    id: "federalregister",
    scope: "federal",
    apiKeyEnv: null,
    allowedHosts: ["www.federalregister.gov"],
  });
  expect(sourceRequiresApiKey("federalregister")).toBe(false);
  expect(isSourceConfigured("federalregister", {})).toBe(true);
});

it("still requires keys for keyed sources", async () => {
  const { sourceRequiresApiKey, isSourceConfigured, INGEST_SOURCE_POLICIES } = await import("./source-policy");
  expect(sourceRequiresApiKey("congress")).toBe(true);
  expect(isSourceConfigured("congress", {})).toBe(false);
  expect(isSourceConfigured("congress", { CONGRESS_GOV_API_KEY: "  " })).toBe(false);
  expect(isSourceConfigured("congress", { CONGRESS_GOV_API_KEY: "k" })).toBe(true);
  expect(isSourceConfigured("openstates", { OPEN_STATES_API_KEY: "k" })).toBe(true);
  expect(isSourceConfigured("legiscan", {})).toBe(false);
  expect(INGEST_SOURCE_POLICIES.congress.allowedHosts).toEqual(["api.congress.gov"]);
  expect(INGEST_SOURCE_POLICIES.legiscan).toMatchObject({ scope: "state", apiKeyEnv: "LEGISCAN_API_KEY" });
  expect(INGEST_SOURCE_POLICIES.openstates).toMatchObject({ scope: "state", apiKeyEnv: "OPEN_STATES_API_KEY" });
  expect(isSourceConfigured("federalregister", { CONGRESS_GOV_API_KEY: undefined })).toBe(true);
});
