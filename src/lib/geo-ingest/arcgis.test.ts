// All fixture values are SYNTHETIC test data.
import { describe, expect, it } from "vitest";
import { publicLookup, routeTransport } from "./__fixtures__/test-transport";
import {
  ARCGIS_FALLBACK_PAGE_SIZE,
  ArcgisError,
  fetchArcgisAttributes,
  normalizeLayerUrl,
  probeArcgisLayer,
} from "./arcgis";

const LAYER = "https://services.arcgis.com/abc/arcgis/rest/services/EJI/FeatureServer/0";
const HOSTS = ["services.arcgis.com"];

function q(params: Record<string, string>): string {
  const u = new URL(`${LAYER}/query`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.href;
}

const page = (ids: number[], more = false) =>
  JSON.stringify({
    features: ids.map((id) => ({ attributes: { OBJECTID: id, GEOID: `0800100${String(id).padStart(4, "0")}` } })),
    ...(more ? { exceededTransferLimit: true } : {}),
  });

const opts = (transport: ReturnType<typeof routeTransport>, extra: object = {}) => ({
  allowedHosts: HOSTS,
  fetchOptions: { lookup: publicLookup, transport },
  ...extra,
});

describe("normalizeLayerUrl", () => {
  it("requires https and a layer path", () => {
    expect(normalizeLayerUrl(`${LAYER}/?f=json#x`).href).toBe(LAYER);
    expect(() => normalizeLayerUrl("http://services.arcgis.com/x/FeatureServer/0")).toThrow(ArcgisError);
    expect(() => normalizeLayerUrl("https://services.arcgis.com/x/FeatureServer")).toThrow(ArcgisError);
  });
});

describe("probeArcgisLayer", () => {
  it("reads maxRecordCount, pagination and the OID field from fields[]", async () => {
    const t = routeTransport({
      [`${LAYER}?f=json`]: {
        body: JSON.stringify({
          name: "EJI",
          maxRecordCount: 2000,
          advancedQueryCapabilities: { supportsPagination: true },
          fields: [{ name: "FID", type: "esriFieldTypeOID" }, { name: "GEOID", type: "esriFieldTypeString" }],
        }),
      },
    });
    expect(await probeArcgisLayer(LAYER, opts(t))).toEqual({
      name: "EJI", maxRecordCount: 2000, supportsPagination: true, objectIdField: "FID",
    });
  });

  it("requires an explicit host allowlist", async () => {
    const t = routeTransport({});
    await expect(probeArcgisLayer(LAYER, { allowedHosts: [], fetchOptions: { lookup: publicLookup, transport: t } }))
      .rejects.toThrow(/allowedHosts/);
    await expect(probeArcgisLayer(LAYER, opts(t, { allowedHosts: ["data.cdc.gov"] })))
      .rejects.toMatchObject({ code: "HOST_NOT_ALLOWED" });
    expect(t.requests).toHaveLength(0);
  });

  it("surfaces ArcGIS 200-with-error envelopes", async () => {
    const t = routeTransport({ [`${LAYER}?f=json`]: { body: JSON.stringify({ error: { code: 499, message: "Token Required" } }) } });
    await expect(probeArcgisLayer(LAYER, opts(t))).rejects.toMatchObject({ code: "SERVICE_ERROR" });
  });

  it("falls back to the fields[] OID when objectIdField is blank, and fails closed without any", async () => {
    const t = routeTransport({
      [`${LAYER}?f=json`]: {
        body: JSON.stringify({
          maxRecordCount: 1000,
          objectIdField: "   ",
          fields: [{ name: "OID_", type: "esriFieldTypeOID" }],
        }),
      },
    });
    expect(await probeArcgisLayer(LAYER, opts(t))).toMatchObject({ objectIdField: "OID_" });

    const t2 = routeTransport({ [`${LAYER}?f=json`]: { body: JSON.stringify({ maxRecordCount: 1000, fields: [] }) } });
    await expect(probeArcgisLayer(LAYER, opts(t2))).rejects.toMatchObject({ code: "NO_OBJECT_ID_FIELD" });
  });
});

describe("fetchArcgisAttributes — resultOffset pagination", () => {
  const info = JSON.stringify({ maxRecordCount: 2, objectIdField: "OBJECTID", advancedQueryCapabilities: { supportsPagination: true } });
  const common = { where: "1=1", outFields: "OBJECTID,GEOID", returnGeometry: "false", orderByFields: "OBJECTID" };
  const routes = {
    [`${LAYER}?f=json`]: { body: info },
    [q({ ...common, resultOffset: "0", resultRecordCount: "2", f: "json" })]: { body: page([1, 2], true) },
    [q({ ...common, resultOffset: "2", resultRecordCount: "2", f: "json" })]: { body: page([3, 4], true) },
    [q({ ...common, resultOffset: "4", resultRecordCount: "2", f: "json" })]: { body: page([5]) },
  };

  it("pages until a short page without exceededTransferLimit", async () => {
    const t = routeTransport(routes);
    const r = await fetchArcgisAttributes(LAYER, opts(t, { outFields: ["OBJECTID", "GEOID"] }));
    expect(r.strategy).toBe("offset");
    expect(r.records.map((x) => x.OBJECTID)).toEqual([1, 2, 3, 4, 5]);
    expect(r.requests).toBe(4);
    for (const req of t.requests.slice(1)) expect(req.url.searchParams.get("returnGeometry")).toBe("false");
  });

  it("uses the fallback page size and starts at resultOffset 0 when maxRecordCount is absent", async () => {
    const info = JSON.stringify({ objectIdField: "OBJECTID", advancedQueryCapabilities: { supportsPagination: true } });
    const first = q({
      where: "1=1", outFields: "*", returnGeometry: "false", orderByFields: "OBJECTID",
      resultOffset: "0", resultRecordCount: String(ARCGIS_FALLBACK_PAGE_SIZE), f: "json",
    });
    const t = routeTransport({
      [`${LAYER}?f=json`]: { body: info },
      [first]: { body: page([7]) },
    });
    const r = await fetchArcgisAttributes(LAYER, opts(t));
    expect(r.info.maxRecordCount).toBe(ARCGIS_FALLBACK_PAGE_SIZE);
    expect(r.records.map((x) => x.OBJECTID)).toEqual([7]);
    expect(r.requests).toBe(2);
  });

  it("enforces maxPages and maxRecords", async () => {
    await expect(
      fetchArcgisAttributes(LAYER, opts(routeTransport(routes), { outFields: ["OBJECTID", "GEOID"], maxPages: 2 }))
    ).rejects.toMatchObject({ code: "MAX_PAGES_EXCEEDED" });
    await expect(
      fetchArcgisAttributes(LAYER, opts(routeTransport(routes), { outFields: ["OBJECTID", "GEOID"], maxRecords: 3 }))
    ).rejects.toMatchObject({ code: "MAX_RECORDS_EXCEEDED" });
  });

  it("stops when exceededTransferLimit is set on an empty page", async () => {
    const t = routeTransport({
      [`${LAYER}?f=json`]: { body: info },
      [q({ ...common, resultOffset: "0", resultRecordCount: "2", f: "json" })]: {
        body: JSON.stringify({ features: [], exceededTransferLimit: true }),
      },
    });
    const r = await fetchArcgisAttributes(LAYER, opts(t, { outFields: ["OBJECTID", "GEOID"] }));
    expect(r.records).toEqual([]);
    expect(r.requests).toBe(2);
  });

  it("fails closed when the server repeats the same page", async () => {
    const t = routeTransport({
      [`${LAYER}?f=json`]: { body: info },
      [q({ ...common, resultOffset: "0", resultRecordCount: "2", f: "json" })]: { body: page([1, 2], true) },
      [q({ ...common, resultOffset: "2", resultRecordCount: "2", f: "json" })]: { body: page([1, 2], true) },
    });
    await expect(fetchArcgisAttributes(LAYER, opts(t, { outFields: ["OBJECTID", "GEOID"] }))).rejects.toMatchObject({
      code: "BAD_RESPONSE",
    });
  });

  it("rejects malformed feature envelopes", async () => {
    const t = routeTransport({
      [`${LAYER}?f=json`]: { body: info },
      [q({ ...common, resultOffset: "0", resultRecordCount: "2", f: "json" })]: { body: JSON.stringify({ features: [{ attributes: { a: { nested: 1 } } }] }) },
    });
    await expect(fetchArcgisAttributes(LAYER, opts(t, { outFields: ["OBJECTID", "GEOID"] }))).rejects.toMatchObject({
      code: "BAD_RESPONSE",
    });
  });
});

describe("fetchArcgisAttributes — objectIds fallback", () => {
  it("batches objectIds by min(maxRecordCount, 500) when pagination is unsupported", async () => {
    const info = JSON.stringify({ maxRecordCount: 2, objectIdField: "OBJECTID", advancedQueryCapabilities: { supportsPagination: false } });
    const common = { outFields: "*", returnGeometry: "false", orderByFields: "OBJECTID", f: "json" };
    const t = routeTransport({
      [`${LAYER}?f=json`]: { body: info },
      [q({ where: "1=1", returnIdsOnly: "true", f: "json" })]: {
        body: JSON.stringify({ objectIdFieldName: "OBJECTID", objectIds: [5, 3, 1, 2, 4, 3] }),
      },
      [q({ objectIds: "1,2", ...common })]: { body: page([1, 2]) },
      [q({ objectIds: "3,4", ...common })]: { body: page([3, 4]) },
      [q({ objectIds: "5", ...common })]: { body: page([5]) },
    });
    const r = await fetchArcgisAttributes(LAYER, opts(t));
    expect(r.strategy).toBe("objectIds");
    expect(r.records.map((x) => x.OBJECTID)).toEqual([1, 2, 3, 4, 5]);
    expect(r.requests).toBe(5);
  });

  it("caps the batch at 500 ids and enforces maxRecords before fetching", async () => {
    const ids = Array.from({ length: 1200 }, (_, i) => i + 1);
    const info = JSON.stringify({ maxRecordCount: 5000, objectIdField: "OBJECTID" });
    const routes: Record<string, { body: string }> = {
      [`${LAYER}?f=json`]: { body: info },
      [q({ where: "1=1", returnIdsOnly: "true", f: "json" })]: { body: JSON.stringify({ objectIds: ids }) },
    };
    const common = { outFields: "*", returnGeometry: "false", orderByFields: "OBJECTID", f: "json" };
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      routes[q({ objectIds: chunk.join(","), ...common })] = { body: page(chunk) };
    }
    const r = await fetchArcgisAttributes(LAYER, opts(routeTransport(routes)));
    expect(r.records).toHaveLength(1200);
    expect(r.requests).toBe(2 + 3);

    const t2 = routeTransport(routes);
    await expect(fetchArcgisAttributes(LAYER, opts(t2, { maxRecords: 1000 }))).rejects.toMatchObject({
      code: "MAX_RECORDS_EXCEEDED",
    });
    expect(t2.requests).toHaveLength(2);
  });

  it("returns no records for an empty objectIds list", async () => {
    const info = JSON.stringify({ maxRecordCount: 2, objectIdField: "OBJECTID" });
    const t = routeTransport({
      [`${LAYER}?f=json`]: { body: info },
      [q({ where: "1=1", returnIdsOnly: "true", f: "json" })]: {
        body: JSON.stringify({ objectIdFieldName: "OBJECTID", objectIds: [] }),
      },
    });
    const r = await fetchArcgisAttributes(LAYER, opts(t));
    expect(r.strategy).toBe("objectIds");
    expect(r.records).toEqual([]);
    expect(t.requests).toHaveLength(2);
  });

  it("rejects non-numeric object ids", async () => {
    const info = JSON.stringify({ maxRecordCount: 2, objectIdField: "OBJECTID" });
    const t = routeTransport({
      [`${LAYER}?f=json`]: { body: info },
      [q({ where: "1=1", returnIdsOnly: "true", f: "json" })]: {
        body: JSON.stringify({ objectIds: ["abc", "1"] }),
      },
    });
    await expect(fetchArcgisAttributes(LAYER, opts(t))).rejects.toMatchObject({ code: "BAD_RESPONSE" });
  });
});
