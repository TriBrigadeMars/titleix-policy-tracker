/**
 * Local-disk PMTiles access for the same-origin XYZ tile route.
 *
 * `.pmtiles` archives live in `data/geo/` (override with `GEO_TILES_DIR`).
 * A `FileHandleSource` implements the `pmtiles` `Source` interface on top of
 * `fs.promises.FileHandle.read`, so no HTTP Range serving is involved and the
 * route behaves identically in hosted Next.js and the Electron local runtime.
 *
 * Tile payloads are returned *still compressed* (directories are decompressed
 * internally), so the route can stream them with the archive's own
 * `Content-Encoding` instead of inflating and re-deflating every tile.
 *
 * Open archives are kept in a small LRU; evicted or stale entries close
 * their file handle.
 */
import { promises as fsp } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import * as path from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import {
  Compression,
  PMTiles,
  SharedPromiseCache,
  TileType,
  zxyToTileId,
  type Header,
  type RangeResponse,
  type Source,
} from "pmtiles";

export const DEFAULT_GEO_TILES_DIR = path.resolve(process.cwd(), "data", "geo");

/** Directory holding `<layer>.pmtiles` archives. Read per call so tests can override. */
export function geoTilesDir(): string {
  const fromEnv = process.env.GEO_TILES_DIR?.trim();
  return fromEnv ? path.resolve(fromEnv) : DEFAULT_GEO_TILES_DIR;
}

/** Layer names: 1–64 chars of `[A-Za-z0-9_-]`, starting with an alphanumeric. */
export const LAYER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function isValidLayerName(layer: string): boolean {
  return LAYER_NAME_RE.test(layer);
}

/** Highest zoom the route serves. */
export const MAX_TILE_ZOOM = 18;

export interface TileCoord {
  z: number;
  x: number;
  y: number;
}

const INT_RE = /^(0|[1-9]\d{0,9})$/;

/** Parse and range-check z/x/y path segments; null when invalid. */
export function parseTileCoord(z: string, x: string, y: string): TileCoord | null {
  if (!INT_RE.test(z) || !INT_RE.test(x) || !INT_RE.test(y)) return null;
  const zi = Number(z);
  const xi = Number(x);
  const yi = Number(y);
  if (zi > MAX_TILE_ZOOM) return null;
  const n = 2 ** zi;
  if (xi >= n || yi >= n) return null;
  return { z: zi, x: xi, y: yi };
}

/** Resolve `<dir>/<layer>.pmtiles`, refusing anything that escapes `dir`. */
export function resolveArchivePath(layer: string, dir: string = geoTilesDir()): string {
  if (!isValidLayerName(layer)) throw new Error(`Invalid tile layer name "${layer}"`);
  const root = path.resolve(dir);
  const file = path.resolve(root, `${layer}.pmtiles`);
  if (path.dirname(file) !== root) throw new Error(`Tile layer "${layer}" escapes ${root}`);
  return file;
}

// ---------------------------------------------------------------------------
// Source
// ---------------------------------------------------------------------------

/** `pmtiles` Source backed by an open file handle. */
export class FileHandleSource implements Source {
  constructor(
    private readonly handle: FileHandle,
    private readonly key: string,
    private readonly size: number
  ) {}

  getKey(): string {
    return this.key;
  }

  async getBytes(offset: number, length: number): Promise<RangeResponse> {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0) {
      throw new RangeError(`Invalid PMTiles byte range ${offset}+${length}`);
    }
    // The header probe asks for 16 KiB; small archives are shorter than that.
    const want = Math.max(0, Math.min(length, this.size - offset));
    const buf = Buffer.alloc(want);
    let read = 0;
    while (read < want) {
      const { bytesRead } = await this.handle.read(buf, read, want - read, offset + read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    const data = buf.buffer.slice(buf.byteOffset, buf.byteOffset + read) as ArrayBuffer;
    return { data };
  }
}

function toArrayBuffer(b: Uint8Array): ArrayBuffer {
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}

/** Node decompression for PMTiles *internal* data (directories, metadata). */
export async function nodeDecompress(buf: ArrayBuffer, compression: Compression): Promise<ArrayBuffer> {
  switch (compression) {
    case Compression.None:
    case Compression.Unknown:
      return buf;
    case Compression.Gzip:
      return toArrayBuffer(gunzipSync(new Uint8Array(buf)));
    case Compression.Brotli:
      return toArrayBuffer(brotliDecompressSync(new Uint8Array(buf)));
    default:
      throw new Error(`Unsupported PMTiles internal compression ${compression}`);
  }
}

/** Leaves tile bytes as stored; the route forwards the archive's encoding. */
const passThrough = async (buf: ArrayBuffer): Promise<ArrayBuffer> => buf;

/** HTTP `Content-Encoding` for a tile compression, or null for identity. */
export function contentEncodingFor(c: Compression): string | null {
  switch (c) {
    case Compression.Gzip:
      return "gzip";
    case Compression.Brotli:
      return "br";
    case Compression.Zstd:
      return "zstd";
    default:
      return null;
  }
}

export function contentTypeFor(t: TileType): string {
  switch (t) {
    case TileType.Mvt:
      return "application/x-protobuf";
    case TileType.Png:
      return "image/png";
    case TileType.Jpeg:
      return "image/jpeg";
    case TileType.Webp:
      return "image/webp";
    case TileType.Avif:
      return "image/avif";
    default:
      return "application/octet-stream";
  }
}

// ---------------------------------------------------------------------------
// Open-archive cache
// ---------------------------------------------------------------------------

export interface OpenArchive {
  file: string;
  handle: FileHandle;
  pmtiles: PMTiles;
  /** mtime+size fingerprint; a replaced file reopens. */
  stamp: string;
  /**
   * Cache slot (1) plus each `getArchive` caller. Handles close only when this
   * drops to 0 after the slot is evicted or the file is replaced, so an
   * in-flight `read` cannot use a closed fd.
   */
  refs: number;
  evicted: boolean;
  closed: boolean;
}

export const MAX_OPEN_ARCHIVES = 16;

const open = new Map<string, Promise<OpenArchive | null>>();

async function closeIfIdle(archive: OpenArchive): Promise<void> {
  if (!archive.evicted || archive.refs > 0 || archive.closed) return;
  archive.closed = true;
  await archive.handle.close().catch(() => undefined);
}

function dropCacheRef(archive: OpenArchive): void {
  archive.evicted = true;
  if (archive.refs > 0) archive.refs -= 1;
  void closeIfIdle(archive);
}

/** Drop a `getArchive` caller ref; tests and `readTile` use this. */
export function releaseArchive(archive: OpenArchive): void {
  if (archive.refs > 0) archive.refs -= 1;
  void closeIfIdle(archive);
}

async function closeSlot(p: Promise<OpenArchive | null>): Promise<void> {
  const a = await p.catch(() => null);
  if (a) dropCacheRef(a);
}

/**
 * `layer.pmtiles` may be a symlink; only serve files whose real path stays
 * under the tiles directory.
 */
async function realPathInsideRoot(file: string, dir: string): Promise<string | null> {
  const root = await fsp.realpath(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return path.resolve(dir);
    throw err;
  });
  let real: string;
  try {
    real = await fsp.realpath(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return file;
    throw err;
  }
  const rel = path.relative(root, real);
  // Segment-exact escape check: `path.relative` on Windows compares
  // case-insensitively (drive-letter casing included), so a sibling directory
  // literally named `..foo` is inside the root, not an escape.
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return real;
}

async function openArchive(file: string): Promise<OpenArchive | null> {
  let handle: FileHandle;
  try {
    handle = await fsp.open(file, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      await handle.close();
      return null;
    }
    const stamp = `${st.mtimeMs}:${st.size}`;
    const source = new FileHandleSource(handle, `${file}|${stamp}`, st.size);
    const pmtiles = new PMTiles(source, new SharedPromiseCache(64, false, nodeDecompress), passThrough);
    return { file, handle, pmtiles, stamp, refs: 1, evicted: false, closed: false };
  } catch (err) {
    await handle.close().catch(() => undefined);
    throw err;
  }
}

async function currentStamp(file: string): Promise<string | null> {
  try {
    const st = await fsp.stat(file);
    return st.isFile() ? `${st.mtimeMs}:${st.size}` : null;
  } catch {
    return null;
  }
}

/** Get (or open) the archive for `file`; null when it does not exist. */
export async function getArchive(file: string): Promise<OpenArchive | null> {
  const cached = open.get(file);
  if (cached) {
    const archive = await cached.catch(() => null);
    const stamp = await currentStamp(file);
    if (archive && !archive.evicted && !archive.closed && stamp === archive.stamp) {
      open.delete(file);
      open.set(file, cached);
      archive.refs += 1;
      return archive;
    }
    if (open.get(file) === cached) open.delete(file);
    if (archive) dropCacheRef(archive);
    else await closeSlot(cached);
    if (stamp === null) return null;
  }
  const pending = openArchive(file);
  const raced = open.get(file);
  if (raced) {
    const stray = await pending.catch(() => null);
    if (stray) {
      stray.evicted = true;
      stray.refs = 0;
      await closeIfIdle(stray);
    }
    return getArchive(file);
  }
  open.set(file, pending);
  let archive: OpenArchive | null;
  try {
    archive = await pending;
  } catch (err) {
    if (open.get(file) === pending) open.delete(file);
    throw err;
  }
  if (!archive) {
    if (open.get(file) === pending) open.delete(file);
    return null;
  }
  archive.refs += 1;
  while (open.size > MAX_OPEN_ARCHIVES) {
    const oldest = open.keys().next().value as string;
    if (oldest === file) break;
    const entry = open.get(oldest)!;
    open.delete(oldest);
    await closeSlot(entry);
  }
  return archive;
}

/** Close every cached file handle (tests, shutdown). */
export async function closeAllArchives(): Promise<void> {
  const entries = [...open.values()];
  open.clear();
  await Promise.all(
    entries.map(async (p) => {
      const a = await p.catch(() => null);
      if (!a || a.closed) return;
      a.evicted = true;
      a.refs = 0;
      a.closed = true;
      await a.handle.close().catch(() => undefined);
    })
  );
}

export function openArchiveCount(): number {
  return open.size;
}

export type TileLookup =
  | { kind: "missing-archive" }
  | { kind: "no-tile"; header: Header }
  | {
      kind: "tile";
      data: Uint8Array;
      contentType: string;
      contentEncoding: string | null;
      header: Header;
    };

/** Read one tile from `<dir>/<layer>.pmtiles`. */
export async function readTile(
  layer: string,
  coord: TileCoord,
  dir: string = geoTilesDir()
): Promise<TileLookup> {
  const file = resolveArchivePath(layer, dir);
  const real = await realPathInsideRoot(file, path.resolve(dir));
  if (real === null) return { kind: "missing-archive" };
  const archive = await getArchive(real === file ? file : real);
  if (!archive) return { kind: "missing-archive" };
  try {
    const header = await archive.pmtiles.getHeader();
    const res = await archive.pmtiles.getZxy(coord.z, coord.x, coord.y);
    if (!res || res.data.byteLength === 0) return { kind: "no-tile", header };
    return {
      kind: "tile",
      data: new Uint8Array(res.data),
      contentType: contentTypeFor(header.tileType),
      contentEncoding: contentEncodingFor(header.tileCompression),
      header,
    };
  } finally {
    releaseArchive(archive);
  }
}

// ---------------------------------------------------------------------------
// Minimal archive writer (fixtures and dev seeding)
// ---------------------------------------------------------------------------

function writeVarint(out: number[], n: number): void {
  let v = n;
  while (v >= 0x80) {
    out.push((v % 0x80) | 0x80);
    v = Math.floor(v / 0x80);
  }
  out.push(v);
}

export interface PmtilesFixtureTile extends TileCoord {
  /** Bytes as stored (already compressed with `tileCompression`). */
  data: Uint8Array;
}

/**
 * Build a single-directory PMTiles v3 archive (no leaf directories, no
 * internal compression). Intended for tests and small dev fixtures only.
 */
export function buildPmtilesArchive(options: {
  tiles: PmtilesFixtureTile[];
  tileCompression?: Compression;
  tileType?: TileType;
  metadata?: Record<string, unknown>;
}): Buffer {
  const tiles = options.tiles
    .map((t) => ({ id: zxyToTileId(t.z, t.x, t.y), t }))
    .sort((a, b) => a.id - b.id);
  const ids = new Set<number>();
  for (const { id } of tiles) {
    if (ids.has(id)) throw new Error(`duplicate tile id ${id}`);
    ids.add(id);
  }
  const dir: number[] = [];
  writeVarint(dir, tiles.length);
  let last = 0;
  for (const { id } of tiles) {
    writeVarint(dir, id - last);
    last = id;
  }
  for (let i = 0; i < tiles.length; i++) writeVarint(dir, 1);
  for (const { t } of tiles) writeVarint(dir, t.data.byteLength);
  // Offsets: 0 means "contiguous with the previous entry", otherwise offset+1.
  tiles.forEach((_, i) => writeVarint(dir, i === 0 ? 1 : 0));

  const rootDir = Buffer.from(dir);
  const meta = Buffer.from(JSON.stringify(options.metadata ?? {}), "utf8");
  const tileData = Buffer.concat(tiles.map(({ t }) => Buffer.from(t.data)));
  const zooms = tiles.map(({ t }) => t.z);

  const header = Buffer.alloc(127);
  header.write("PMTiles", 0, "ascii");
  header.writeUInt8(3, 7);
  const u64 = (off: number, v: number) => header.writeBigUInt64LE(BigInt(v), off);
  const rootOff = 127;
  const metaOff = rootOff + rootDir.length;
  const dataOff = metaOff + meta.length;
  u64(8, rootOff);
  u64(16, rootDir.length);
  u64(24, metaOff);
  u64(32, meta.length);
  u64(40, dataOff + tileData.length); // leaf dirs (none)
  u64(48, 0);
  u64(56, dataOff);
  u64(64, tileData.length);
  u64(72, tiles.length);
  u64(80, tiles.length);
  u64(88, tiles.length);
  header.writeUInt8(1, 96); // clustered
  header.writeUInt8(Compression.None, 97);
  header.writeUInt8(options.tileCompression ?? Compression.Gzip, 98);
  header.writeUInt8(options.tileType ?? TileType.Mvt, 99);
  header.writeUInt8(zooms.length ? Math.min(...zooms) : 0, 100);
  header.writeUInt8(zooms.length ? Math.max(...zooms) : 0, 101);
  header.writeInt32LE(-180 * 1e7, 102);
  header.writeInt32LE(-85 * 1e7, 106);
  header.writeInt32LE(180 * 1e7, 110);
  header.writeInt32LE(85 * 1e7, 114);
  header.writeUInt8(0, 118);
  header.writeInt32LE(0, 119);
  header.writeInt32LE(0, 123);
  return Buffer.concat([header, rootDir, meta, tileData]);
}
