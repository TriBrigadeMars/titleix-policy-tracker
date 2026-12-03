import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { getFeatureConfig } = vi.hoisted(() => ({ getFeatureConfig: vi.fn() }));
vi.mock("@/lib/feature-config", () => ({ getFeatureConfig }));

import { buildPmtilesArchive, closeAllArchives } from "@/lib/geo/pmtiles-fs";
import { GET } from "./route";

const FEATURE_CONFIG = { geoEnabled: true };

let dir: string;
const prevDir = process.env.GEO_TILES_DIR;
const tile = gzipSync(Buffer.from("mvt-bytes"));

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "geo-tiles-route-"));
  process.env.GEO_TILES_DIR = dir;
  writeFileSync(
    path.join(dir, "counties.pmtiles"),
    buildPmtilesArchive({ tiles: [{ z: 3, x: 1, y: 2, data: tile }] })
  );
});

beforeEach(() => {
  getFeatureConfig.mockResolvedValue(FEATURE_CONFIG);
});

afterEach(async () => {
  await closeAllArchives();
});

afterAll(() => {
  if (prevDir === undefined) delete process.env.GEO_TILES_DIR;
  else process.env.GEO_TILES_DIR = prevDir;
  rmSync(dir, { recursive: true, force: true });
});

function call(layer: string, z: string, x: string, y: string, headers?: Record<string, string>) {
  return GET(new Request("http://localhost/api/geo/tiles", { headers }), {
    params: Promise.resolve({ layer, z, x, y }),
  });
}

const expectedEtag = () => `"${createHash("sha256").update(tile).digest("hex")}"`;

describe("GET /api/geo/tiles/[layer]/[z]/[x]/[y]", () => {
  it("serves a stored tile with protobuf + gzip + immutable caching", async () => {
    const res = await call("counties", "3", "1", "2");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/x-protobuf");
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(res.headers.get("content-length")).toBe(String(tile.byteLength));
    expect(res.headers.get("etag")).toBe(expectedEtag());
    expect(Buffer.from(await res.arrayBuffer()).equals(tile)).toBe(true);
  });

  it("answers a matching If-None-Match with 304 and no body", async () => {
    for (const header of [expectedEtag(), `W/${expectedEtag()}`, "*"]) {
      const res = await call("counties", "3", "1", "2", { "if-none-match": header });
      expect(res.status).toBe(304);
      expect(res.headers.get("etag")).toBe(expectedEtag());
      expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(res.headers.get("content-type")).toBeNull();
      expect(res.body).toBeNull();
    }
  });

  it("serves 200 when If-None-Match does not match the tile bytes", async () => {
    const res = await call("counties", "3", "1", "2", { "if-none-match": `"${'f'.repeat(64)}"` });
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(tile)).toBe(true);
  });

  it("accepts a .mvt / .pbf suffix on y", async () => {
    expect((await call("counties", "3", "1", "2.mvt")).status).toBe(200);
    expect((await call("counties", "3", "1", "2.pbf")).status).toBe(200);
  });

  it("returns 204 for a tile absent from the archive", async () => {
    const res = await call("counties", "3", "0", "0");
    expect(res.status).toBe(204);
    expect(res.headers.get("content-type")).toBeNull();
    expect(res.headers.get("content-length")).toBeNull();
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(await res.text()).toBe("");
  });

  it("returns 404 when the layer archive does not exist", async () => {
    expect((await call("tracts", "0", "0", "0")).status).toBe(404);
  });

  it("returns 400 for traversal and malformed layer names", async () => {
    for (const layer of ["..", "../counties", "a/b", "..%2Fcounties", "count\u0000ies", "a.b"]) {
      expect((await call(layer, "0", "0", "0")).status).toBe(400);
    }
  });

  it("returns 400 for out-of-range or non-integer z/x/y", async () => {
    expect((await call("counties", "19", "0", "0")).status).toBe(400);
    expect((await call("counties", "-1", "0", "0")).status).toBe(400);
    expect((await call("counties", "3", "8", "0")).status).toBe(400);
    expect((await call("counties", "3", "0", "8")).status).toBe(400);
    expect((await call("counties", "3", "1.5", "0")).status).toBe(400);
    expect((await call("counties", "x", "0", "0")).status).toBe(400);
    expect((await call("counties", "1e3", "0", "0")).status).toBe(400);
  });

  it("returns 404 when geo overlays are disabled", async () => {
    getFeatureConfig.mockResolvedValue({ geoEnabled: false });
    const res = await call("counties", "3", "1", "2");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Geo overlays are disabled" });
  });

  it("returns a sanitized 500 when the archive is unreadable", async () => {
    writeFileSync(path.join(dir, "junk.pmtiles"), Buffer.alloc(200));
    const res = await call("junk", "0", "0", "0");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "tile archive unreadable" });
  });
});
