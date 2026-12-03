import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { getFeatureConfig } from "@/lib/feature-config";
import { isValidLayerName, parseTileCoord, readTile } from "@/lib/geo/pmtiles-fs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const IMMUTABLE = "public, max-age=31536000, immutable";

interface Params {
  layer: string;
  z: string;
  x: string;
  y: string;
}

function badRequest(message: string): NextResponse {
  return NextResponse.json({ error: message }, { status: 400 });
}

/** Strong validator for one tile's exact bytes (quoted, per RFC 9110). */
function etagFor(data: Uint8Array): string {
  return `"${createHash("sha256").update(data).digest("hex")}"`;
}

/** RFC 9110 §13.1.2 weak comparison: `*`, exact, or W/-prefixed match. */
function ifNoneMatchSatisfied(header: string | null, etag: string): boolean {
  if (!header) return false;
  return header.split(",").some((raw) => {
    const tag = raw.trim();
    return tag === "*" || tag === etag || tag === `W/${etag}`;
  });
}

/**
 * GET /api/geo/tiles/<layer>/<z>/<x>/<y>[.mvt|.pbf]
 *
 * Same-origin XYZ tiles read from `data/geo/<layer>.pmtiles` (override the
 * directory with `GEO_TILES_DIR`). Tiles are served as stored, with the
 * archive's tile compression as `Content-Encoding`.
 *
 *   200 tile bytes, immutable cache headers
 *   204 tile absent from the archive (outside its zoom range or no data)
 *   400 invalid layer name or z/x/y
 *   404 no archive for the layer
 */
export async function GET(request: Request, context: { params: Promise<Params> }) {
  const featureConfig = await getFeatureConfig();
  if (!featureConfig.geoEnabled) {
    return NextResponse.json({ error: "Geo overlays are disabled" }, { status: 404 });
  }

  const { layer, z, x, y } = await context.params;
  if (typeof layer !== "string" || !isValidLayerName(layer)) {
    return badRequest("invalid layer");
  }
  const yNum = typeof y === "string" ? y.replace(/\.(mvt|pbf)$/, "") : "";
  const coord = parseTileCoord(String(z), String(x), yNum);
  if (!coord) return badRequest("invalid tile coordinate");

  let result;
  try {
    result = await readTile(layer, coord);
  } catch (err) {
    console.error(`[geo/tiles] ${layer}/${coord.z}/${coord.x}/${coord.y}:`, err);
    return NextResponse.json({ error: "tile archive unreadable" }, { status: 500 });
  }

  if (result.kind === "missing-archive") {
    return NextResponse.json({ error: "unknown layer" }, { status: 404 });
  }
  if (result.kind === "no-tile") {
    return new Response(null, { status: 204, headers: { "Cache-Control": IMMUTABLE } });
  }
  const etag = etagFor(result.data);
  if (ifNoneMatchSatisfied(request.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers: { ETag: etag, "Cache-Control": IMMUTABLE } });
  }
  const headers: Record<string, string> = {
    "Content-Type": result.contentType,
    "Cache-Control": IMMUTABLE,
    "Content-Length": String(result.data.byteLength),
    ETag: etag,
    "X-Content-Type-Options": "nosniff",
  };
  if (result.contentEncoding) headers["Content-Encoding"] = result.contentEncoding;
  return new Response(result.data as unknown as BodyInit, { status: 200, headers });
}
