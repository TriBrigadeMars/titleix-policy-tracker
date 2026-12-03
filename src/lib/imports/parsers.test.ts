// All fixture values are SYNTHETIC test data.
import { describe, expect, it } from "vitest";
import { publicLookup, routeTransport } from "@/lib/geo-ingest/__fixtures__/test-transport";
import {
  MAX_IMPORT_COLUMNS,
  MAX_IMPORT_ROWS,
  ParseError,
  parseArcgisTable,
  parseDelimitedText,
  parseStructuredPayload,
} from "./parsers";

describe("parseDelimitedText", () => {
  it("keeps leading zeros in FIPS / ZCTA / UNITID cells", () => {
    const table = parseDelimitedText(
      ["GEOID,COUNTY,RATE", "06037,Los Angeles,0.5", "01001,Autauga,0.25", "02134,Boston,0"].join("\n")
    );
    expect(table.headers).toEqual(["GEOID", "COUNTY", "RATE"]);
    expect(table.rows).toHaveLength(3);
    expect(table.rows[0].GEOID).toBe("06037");
    expect(table.rows[1].GEOID).toBe("01001");
    expect(table.rows[2].GEOID).toBe("02134");
    expect(table.rows[2].RATE).toBe("0");
    expect(table.sourceKind).toBe("FILE");
  });

  it("handles quoted cells with embedded commas, quotes and newlines", () => {
    const table = parseDelimitedText(
      'name,note\n"Denver, CO","He said ""hi""\nsecond line"\n'
    );
    expect(table.rows).toHaveLength(1);
    expect(table.rows[0].name).toBe("Denver, CO");
    expect(table.rows[0].note).toBe('He said "hi"\nsecond line');
  });

  it("auto-detects tabs and honours an explicit delimiter", () => {
    const tsv = "GEOID\tNAME\n06037\tLos Angeles\n";
    expect(parseDelimitedText(tsv).rows[0].NAME).toBe("Los Angeles");
    expect(parseDelimitedText("a|b\n1|2", ",").headers).toEqual(["a|b"]);

    const explicit = parseDelimitedText("a,b\n1,2", ",");
    expect(explicit.rows[0]).toEqual({ a: "1", b: "2" });
  });

  it("strips a UTF-8 BOM and drops blank lines", () => {
    const table = parseDelimitedText("\uFEFFGEOID,NAME\n\n06037,LA\n\n");
    expect(table.headers).toEqual(["GEOID", "NAME"]);
    expect(table.rows).toEqual([{ GEOID: "06037", NAME: "LA" }]);
  });

  it("rejects duplicate headers and names blank ones", () => {
    expect(() => parseDelimitedText("a,a\n1,2\n")).toThrow(ParseError);
    const table = parseDelimitedText("a,,c\n1,2,3\n");
    expect(table.headers).toEqual(["a", "column_2", "c"]);
    expect(table.warnings.join(" ")).toMatch(/blank column header/);
  });

  it("renames __proto__/constructor/prototype headers so they cannot pollute objects", () => {
    const proto = Object.prototype as unknown as Record<string, unknown>;
    expect(proto.polluted).toBeUndefined();
    const table = parseDelimitedText("__proto__,constructor,prototype,geoid\n{\"polluted\":true},fn,p,06037\n");
    expect(proto.polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(table.rows[0], "__proto__")).toBe(false);
    expect(table.headers).toEqual(["column___proto__", "column_constructor", "column_prototype", "geoid"]);
    expect(table.rows[0].geoid).toBe("06037");
    expect(Object.getPrototypeOf(table.rows[0])).toBeNull();
  });

  it("reports an empty payload and a header-only file distinctly", () => {
    expect(parseDelimitedText("")).toEqual({
      headers: [],
      rows: [],
      sourceKind: "FILE",
      warnings: ["The payload is empty"],
    });
    const headerOnly = parseDelimitedText("a,b\n");
    expect(headerOnly.headers).toEqual(["a", "b"]);
    expect(headerOnly.rows).toEqual([]);
    expect(headerOnly.warnings.join(" ")).toMatch(/Parsed 0 rows/);
  });

  it("reports an unterminated quote instead of hanging", () => {
    expect(() => parseDelimitedText('a,b\n"oops,2\n')).toThrow(/Unterminated quoted field/);
  });

  it("pads short rows and drops extra cells with one warning", () => {
    const table = parseDelimitedText("a,b\n1\n2,3,4\n");
    expect(table.rows[0]).toEqual({ a: "1", b: "" });
    expect(table.rows[1]).toEqual({ a: "2", b: "3" });
    expect(table.warnings.filter((w) => /extra cells/.test(w))).toHaveLength(1);
  });

  it("caps rows and columns", () => {
    const tooManyRows = ["h", ...Array.from({ length: MAX_IMPORT_ROWS + 5 }, (_, i) => String(i))].join("\n");
    const capped = parseDelimitedText(tooManyRows);
    expect(capped.rows).toHaveLength(MAX_IMPORT_ROWS);
    expect(capped.warnings.join(" ")).toMatch(/Kept the first 50,000 rows/);

    const wide = `${Array.from({ length: MAX_IMPORT_COLUMNS + 5 }, (_, i) => `c${i}`).join(",")}\n${Array.from(
      { length: MAX_IMPORT_COLUMNS + 5 },
      (_, i) => `v${i}`
    ).join(",")}\n`;
    const cappedWide = parseDelimitedText(wide);
    expect(cappedWide.headers).toHaveLength(MAX_IMPORT_COLUMNS);
    expect(cappedWide.warnings.join(" ")).toMatch(/Kept the first 200 columns/);
  });
});

describe("parseStructuredPayload — JSON", () => {
  it("reads an array of objects, stringifying numbers without losing them to numbers-as-ids", () => {
    const table = parseStructuredPayload(
      JSON.stringify([{ geoid: "06037", rate: 0.5, ok: true, extra: null }]),
      "rows.json"
    );
    expect(table.rows[0]).toEqual({ geoid: "06037", rate: "0.5", ok: "true", extra: "" });
  });

  it("unions keys across records and keeps JSON for nested values", () => {
    const table = parseStructuredPayload(
      JSON.stringify([{ a: "1" }, { b: "2" }, { a: "3", nested: { x: 1 } }]),
      "rows.json"
    );
    expect(table.headers).toEqual(["a", "b", "nested"]);
    expect(table.rows[1]).toEqual({ a: "", b: "2", nested: "" });
    expect(table.rows[2].nested).toBe('{"x":1}');
  });

  it("rejects an array of arrays and unrelated JSON", () => {
    expect(() => parseStructuredPayload("[[1,2]]", "rows.json")).toThrow(/no column names/);
    expect(() => parseStructuredPayload('{"foo":1}', "rows.json")).toThrow(/Unrecognised JSON/);
    expect(() => parseStructuredPayload("{not json", "rows.json")).toThrow(/Could not parse/);
  });

  it("dispatches CSV by extension even when it starts with a quote", () => {
    const table = parseStructuredPayload('"GEOID","NAME"\n"06037","LA"\n', "rows.csv");
    expect(table.rows[0]).toEqual({ GEOID: "06037", NAME: "LA" });
  });

  it("caps the width of a very wide object table", () => {
    const wide = Object.fromEntries(
      Array.from({ length: MAX_IMPORT_COLUMNS + 3 }, (_, i) => [`c${i}`, String(i)])
    );
    const table = parseStructuredPayload(JSON.stringify([wide]), "rows.json");
    expect(table.headers).toHaveLength(MAX_IMPORT_COLUMNS);
    expect(table.rows[0]).not.toHaveProperty(`c${MAX_IMPORT_COLUMNS}`);
    expect(table.warnings.join(" ")).toMatch(/Kept the first 200 columns/);
    // The drop is the column cap, already reported — not ragged rows.
    expect(table.warnings.join(" ")).not.toMatch(/extra cells/);
  });

  it("reads a record lacking an earlier record's unsafe key as empty, not Object.prototype", () => {
    const proto = Object.prototype as unknown as Record<string, unknown>;
    const table = parseStructuredPayload(
      '[{"__proto__":"OWN","constructor":"FN","a":"x"},{"a":"y"}]',
      "rows.json"
    );
    expect(proto.polluted).toBeUndefined();
    expect(table.headers).toEqual(["column___proto__", "column_constructor", "a"]);
    expect(table.rows[0].column___proto__).toBe("OWN");
    expect(table.rows[0].column_constructor).toBe("FN");
    // Without the own-property guard these two cells read `Object.prototype`
    // (stringifying as "{}") and the inherited `Object` constructor.
    expect(table.rows[1].column___proto__).toBe("");
    expect(table.rows[1].column_constructor).toBe("");
  });

  it("keeps leading-zero FIPS/ZCTA strings (06037, 02138, 01001) as strings", () => {
    const table = parseStructuredPayload(
      JSON.stringify([
        { geoid: "06037", zcta: "02138" },
        { geoid: "01001", zcta: "02138" },
      ]),
      "rows.json"
    );
    expect(table.rows.map((row) => row.geoid)).toEqual(["06037", "01001"]);
    expect(table.rows[0].zcta).toBe("02138");
  });

  it("caps JSON object rows at MAX_IMPORT_ROWS", () => {
    const payload = `[${Array.from({ length: MAX_IMPORT_ROWS + 3 }, (_, i) => `{"n":"${i}"}`).join(",")}]`;
    const table = parseStructuredPayload(payload, "rows.json");
    expect(table.rows).toHaveLength(MAX_IMPORT_ROWS);
    expect(table.warnings.join(" ")).toMatch(/Kept the first 50,000 rows/);
  });

  it("strips a UTF-8 BOM before JSON parsing", () => {
    const table = parseStructuredPayload('\uFEFF[{"geoid":"06037"}]', "rows.json");
    expect(table.rows[0].geoid).toBe("06037");
  });

  it("treats an empty JSON array and an empty FeatureCollection as empty payloads", () => {
    expect(parseStructuredPayload("[]", "rows.json")).toEqual({
      headers: [],
      rows: [],
      sourceKind: "FILE",
      warnings: ["The payload is empty"],
    });
    expect(
      parseStructuredPayload('{"type":"FeatureCollection","features":[]}', "x.geojson")
    ).toEqual({
      headers: [],
      rows: [],
      sourceKind: "FILE",
      warnings: ["The payload is empty"],
    });
  });

  it("renames prototype-pollution keys instead of writing them onto records", () => {
    const proto = Object.prototype as unknown as Record<string, unknown>;
    expect(proto.polluted).toBeUndefined();
    const table = parseStructuredPayload(
      '[{"__proto__":{"polluted":true},"constructor":"fn","prototype":"p","geoid":"06037"}]',
      "rows.json"
    );
    expect(proto.polluted).toBeUndefined();
    expect(table.headers).not.toContain("__proto__");
    expect(table.headers).not.toContain("constructor");
    expect(table.headers).not.toContain("prototype");
    expect(table.headers).toContain("geoid");
    expect(table.rows[0].geoid).toBe("06037");
    expect(Object.getPrototypeOf(table.rows[0])).toBeNull();
  });
});

describe("parseStructuredPayload — GeoJSON", () => {
  it("flattens properties, feature id and point coordinates", () => {
    const table = parseStructuredPayload(
      JSON.stringify({
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            id: "campus-1",
            properties: { name: "Example U", rate: 0.4 },
            geometry: { type: "Point", coordinates: [-104.9903, 39.7392] },
          },
        ],
      }),
      "campuses.geojson"
    );
    expect(table.headers).toEqual(["name", "rate", "id", "lon", "lat"]);
    expect(table.rows[0]).toEqual({ name: "Example U", rate: "0.4", id: "campus-1", lon: "-104.9903", lat: "39.7392" });
  });

  it("uses the bounding-box centre for polygons and avoids id/lon collisions", () => {
    const table = parseStructuredPayload(
      JSON.stringify({
        type: "FeatureCollection",
        features: [
          {
            id: "feature-1",
            properties: { id: "already-taken", lon: -1 },
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [0, 0],
                  [10, 0],
                  [10, 10],
                  [0, 10],
                  [0, 0],
                ],
              ],
            },
          },
        ],
      }),
      "counties.geojson"
    );
    expect(table.headers).toContain("feature_id");
    expect(table.rows[0].id).toBe("already-taken");
    expect(table.rows[0].feature_id).toBe("feature-1");
    expect(table.rows[0].lon).toBe("-1");
    expect(table.rows[0].lat).toBe("5");
  });

  it("caps the width of a wide GeoJSON property table without a ragged-row warning", () => {
    const props = Object.fromEntries(
      Array.from({ length: MAX_IMPORT_COLUMNS + 3 }, (_, i) => [`p${i}`, String(i)])
    );
    const table = parseStructuredPayload(
      JSON.stringify({
        type: "FeatureCollection",
        features: [{ type: "Feature", properties: props, geometry: null }],
      }),
      "wide.geojson"
    );
    expect(table.headers).toHaveLength(MAX_IMPORT_COLUMNS);
    expect(table.warnings.join(" ")).toMatch(/Kept the first 200 columns/);
    expect(table.warnings.join(" ")).not.toMatch(/extra cells/);
  });

  it("rejects a FeatureCollection without features", () => {
    expect(() =>
      parseStructuredPayload('{"type":"FeatureCollection","features":null}', "x.geojson")
    ).toThrow(/no features array/);
  });

  it("keeps leading-zero property strings and caps feature rows", () => {
    const features = Array.from({ length: MAX_IMPORT_ROWS + 2 }, (_, i) => ({
      type: "Feature",
      properties: { geoid: i === 0 ? "06037" : i === 1 ? "02138" : i === 2 ? "01001" : String(i) },
      geometry: null,
    }));
    const table = parseStructuredPayload(
      JSON.stringify({ type: "FeatureCollection", features }),
      "counties.geojson"
    );
    expect(table.rows).toHaveLength(MAX_IMPORT_ROWS);
    expect(table.rows[0].geoid).toBe("06037");
    expect(table.rows[1].geoid).toBe("02138");
    expect(table.rows[2].geoid).toBe("01001");
    expect(table.warnings.join(" ")).toMatch(/Kept the first 50,000 rows/);
  });
});

describe("parseStructuredPayload — TopoJSON", () => {
  it("extracts geometry properties and ids from every object", () => {
    const table = parseStructuredPayload(
      JSON.stringify({
        type: "Topology",
        transform: { scale: [1, 1], translate: [0, 0] },
        arcs: [],
        objects: {
          counties: {
            type: "GeometryCollection",
            geometries: [
              { type: "Polygon", id: "06037", properties: { name: "Los Angeles" }, arcs: [] },
              { type: "Polygon", id: "06059", properties: { name: "Orange" }, arcs: [] },
            ],
          },
        },
      }),
      "counties.topojson"
    );
    expect(table.headers).toEqual(["name", "id"]);
    expect(table.rows).toHaveLength(2);
    expect(table.rows[1]).toEqual({ name: "Orange", id: "06059" });
    expect(table.warnings.join(" ")).toMatch(/arcs are not decoded/);
  });

  it("rejects a Topology with no geometries", () => {
    expect(() =>
      parseStructuredPayload('{"type":"Topology","objects":{}}', "x.topojson")
    ).toThrow(/no geometries/);
  });

  it("keeps leading-zero geometry ids and caps geometries", () => {
    const geometries = Array.from({ length: MAX_IMPORT_ROWS + 2 }, (_, i) => ({
      type: "Polygon",
      id: i === 0 ? "06037" : i === 1 ? "02138" : i === 2 ? "01001" : String(i),
      properties: { name: "x" },
      arcs: [],
    }));
    const table = parseStructuredPayload(
      JSON.stringify({
        type: "Topology",
        objects: { counties: { type: "GeometryCollection", geometries } },
      }),
      "counties.topojson"
    );
    expect(table.rows).toHaveLength(MAX_IMPORT_ROWS);
    expect(table.rows[0].id).toBe("06037");
    expect(table.rows[1].id).toBe("02138");
    expect(table.rows[2].id).toBe("01001");
    expect(table.warnings.join(" ")).toMatch(/Kept the first 50,000 rows/);
  });
});

describe("parseStructuredPayload — Frictionless datapackage", () => {
  const datapackage = (resource: Record<string, unknown>) =>
    JSON.stringify({ profile: "tabular-data-package", resources: [{ name: "rates", ...resource }] });

  it("reads inline object rows and validates the resource schema", () => {
    const table = parseStructuredPayload(
      datapackage({
        schema: { fields: [{ name: "geoid", type: "string" }, { name: "rate", type: "number" }] },
        data: [
          { geoid: "06037", rate: 0.5 },
          { geoid: "01001", rate: 0.25 },
        ],
      }),
      "datapackage.json"
    );
    expect(table.sourceKind).toBe("DATAPACKAGE");
    expect(table.headers).toEqual(["geoid", "rate"]);
    expect(table.rows[1].geoid).toBe("01001");
  });

  it("reads inline array rows using the declared field names", () => {
    const table = parseStructuredPayload(
      datapackage({
        schema: { fields: [{ name: "geoid" }, { name: "rate" }] },
        data: [
          ["06037", 0.5],
          ["01001", 0.25],
        ],
      }),
      "datapackage.json"
    );
    expect(table.headers).toEqual(["geoid", "rate"]);
    expect(table.rows[0]).toEqual({ geoid: "06037", rate: "0.5" });
  });

  it("never fetches an external resource — it fails with a usable message", () => {
    expect(() =>
      parseStructuredPayload(datapackage({ path: "https://example.test/rates.csv" }), "datapackage.json")
    ).toThrow(ParseError);
    try {
      parseStructuredPayload(datapackage({ path: "https://example.test/rates.csv" }), "datapackage.json");
    } catch (error) {
      expect((error as ParseError).code).toBe("EXTERNAL_RESOURCE");
      expect((error as ParseError).message).toContain("https://example.test/rates.csv");
    }
  });

  it("never fetches a resource `url` either (SSRF)", () => {
    try {
      parseStructuredPayload(datapackage({ url: "http://127.0.0.1/secret.csv" }), "datapackage.json");
      throw new Error("expected EXTERNAL_RESOURCE");
    } catch (error) {
      expect((error as ParseError).code).toBe("EXTERNAL_RESOURCE");
      expect((error as ParseError).message).toContain("http://127.0.0.1/secret.csv");
    }
  });

  it("keeps leading zeros in inline rows and caps Frictionless object data", () => {
    const table = parseStructuredPayload(
      datapackage({
        data: Array.from({ length: MAX_IMPORT_ROWS + 2 }, (_, i) => ({
          geoid: i === 0 ? "06037" : i === 1 ? "02138" : i === 2 ? "01001" : String(i),
        })),
      }),
      "datapackage.json"
    );
    expect(table.rows).toHaveLength(MAX_IMPORT_ROWS);
    expect(table.rows[0].geoid).toBe("06037");
    expect(table.rows[1].geoid).toBe("02138");
    expect(table.rows[2].geoid).toBe("01001");
    expect(table.warnings.join(" ")).toMatch(/Kept the first 50,000 rows/);
  });

  it("caps the width of Frictionless object rows without a ragged-row warning", () => {
    const wide = Object.fromEntries(
      Array.from({ length: MAX_IMPORT_COLUMNS + 3 }, (_, i) => [`f${i}`, String(i)])
    );
    const table = parseStructuredPayload(datapackage({ data: [wide] }), "datapackage.json");
    expect(table.headers).toHaveLength(MAX_IMPORT_COLUMNS);
    expect(table.warnings.join(" ")).toMatch(/Kept the first 200 columns/);
    expect(table.warnings.join(" ")).not.toMatch(/extra cells/);
  });

  it("rejects a resource list that is not a datapackage", () => {
    expect(() =>
      parseStructuredPayload('{"profile":"tabular-data-package","resources":[]}', "datapackage.json")
    ).toThrow(/datapackage.json is invalid/);
  });
});

describe("parseArcgisTable", () => {
  const LAYER = "https://services.arcgis.com/abc/arcgis/rest/services/RATES/FeatureServer/0";

  function q(params: Record<string, string>): string {
    const url = new URL(`${LAYER}/query`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return url.href;
  }

  it("pages the layer and stringifies attributes", async () => {
    const transport = routeTransport({
      [`${LAYER}?f=json`]: {
        body: JSON.stringify({
          name: "RATES",
          maxRecordCount: 2,
          objectIdField: "OBJECTID",
          advancedQueryCapabilities: { supportsPagination: true },
        }),
      },
      [q({
        where: "1=1",
        outFields: "OBJECTID,GEOID,RATE",
        returnGeometry: "false",
        orderByFields: "OBJECTID",
        resultOffset: "0",
        resultRecordCount: "2",
        f: "json",
      })]: {
        body: JSON.stringify({
          features: [
            { attributes: { OBJECTID: 1, GEOID: "06037", RATE: 0.5 } },
            { attributes: { OBJECTID: 2, GEOID: "01001", RATE: 0.25 } },
          ],
        }),
      },
      [q({
        where: "1=1",
        outFields: "OBJECTID,GEOID,RATE",
        returnGeometry: "false",
        orderByFields: "OBJECTID",
        resultOffset: "2",
        resultRecordCount: "2",
        f: "json",
      })]: { body: JSON.stringify({ features: [{ attributes: { OBJECTID: 3, GEOID: "02134", RATE: 0 } }] }) },
    });

    const table = await parseArcgisTable(LAYER, {
      allowedHosts: ["services.arcgis.com"],
      outFields: ["OBJECTID", "GEOID", "RATE"],
      fetchOptions: { lookup: publicLookup, transport },
    });

    expect(table.sourceKind).toBe("ARCGIS");
    expect(table.headers).toEqual(["OBJECTID", "GEOID", "RATE"]);
    expect(table.rows.map((row) => row.GEOID)).toEqual(["06037", "01001", "02134"]);
    expect(table.rows[2].RATE).toBe("0");
    expect(transport.requests).toHaveLength(3);
  });

  it("reads a feature lacking an earlier feature's unsafe attribute as an empty cell", async () => {
    const transport = routeTransport({
      [`${LAYER}?f=json`]: {
        body: JSON.stringify({
          name: "RATES",
          maxRecordCount: 2,
          objectIdField: "OBJECTID",
          advancedQueryCapabilities: { supportsPagination: true },
        }),
      },
      [q({
        where: "1=1",
        outFields: "*",
        returnGeometry: "false",
        orderByFields: "OBJECTID",
        resultOffset: "0",
        resultRecordCount: "2",
        f: "json",
      })]: {
        // zod's record schema drops `__proto__`; `constructor` survives as an
        // own key and must not leak the inherited `Object` constructor into
        // records that lack the attribute.
        body: JSON.stringify({
          features: [
            { attributes: { OBJECTID: 1, GEOID: "06037", constructor: "FN" } },
            { attributes: { OBJECTID: 2, GEOID: "01001" } },
          ],
        }),
      },
      [q({
        where: "1=1",
        outFields: "*",
        returnGeometry: "false",
        orderByFields: "OBJECTID",
        resultOffset: "2",
        resultRecordCount: "2",
        f: "json",
      })]: { body: JSON.stringify({ features: [] }) },
    });

    const table = await parseArcgisTable(LAYER, {
      allowedHosts: ["services.arcgis.com"],
      fetchOptions: { lookup: publicLookup, transport },
    });

    expect(table.headers).toEqual(["OBJECTID", "GEOID", "column_constructor"]);
    expect(table.rows[0].column_constructor).toBe("FN");
    expect(table.rows[1].column_constructor).toBe("");
  });

  it("refuses a non-layer URL before any request", async () => {
    const transport = routeTransport({});
    await expect(
      parseArcgisTable("https://services.arcgis.com/abc/arcgis/rest/services/RATES", {
        fetchOptions: { lookup: publicLookup, transport },
      })
    ).rejects.toThrow(/FeatureServer/);
    expect(transport.requests).toHaveLength(0);
  });
});
