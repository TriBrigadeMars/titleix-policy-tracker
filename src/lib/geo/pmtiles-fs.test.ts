import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Compression } from "pmtiles";
import {
  buildPmtilesArchive,
  closeAllArchives,
  getArchive,
  isValidLayerName,
  MAX_OPEN_ARCHIVES,
  openArchiveCount,
  parseTileCoord,
  readTile,
  releaseArchive,
  resolveArchivePath,
} from "./pmtiles-fs";

let dir: string;
const raw = Buffer.from("fake-mvt-payload");

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "pmtiles-fs-"));
  writeFileSync(
    path.join(dir, "states.pmtiles"),
    buildPmtilesArchive({
      tiles: [
        { z: 0, x: 0, y: 0, data: gzipSync(raw) },
        { z: 1, x: 1, y: 0, data: gzipSync(Buffer.from("z1")) },
      ],
    })
  );
  writeFileSync(
    path.join(dir, "plain.pmtiles"),
    buildPmtilesArchive({ tiles: [{ z: 2, x: 3, y: 1, data: raw }], tileCompression: Compression.None })
  );
});

afterEach(async () => {
  await closeAllArchives();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("layer / coordinate validation", () => {
  it("accepts simple layer names and rejects traversal", () => {
    for (const ok of ["states", "counties", "tracts_2020", "hpsas-pc"]) expect(isValidLayerName(ok)).toBe(true);
    for (const bad of ["..", "../x", "a/b", "a\\b", "a\u0000", "", ".hidden", "-x", "a.b"]) {
      expect(isValidLayerName(bad)).toBe(false);
    }
    expect(() => resolveArchivePath("../etc", dir)).toThrow();
    expect(resolveArchivePath("states", dir)).toBe(path.join(dir, "states.pmtiles"));
  });

  it("range-checks z/x/y", () => {
    expect(parseTileCoord("0", "0", "0")).toEqual({ z: 0, x: 0, y: 0 });
    expect(parseTileCoord("18", "262143", "262143")).toEqual({ z: 18, x: 262143, y: 262143 });
    expect(parseTileCoord("19", "0", "0")).toBeNull();
    expect(parseTileCoord("1", "2", "0")).toBeNull();
    expect(parseTileCoord("1", "0", "-1")).toBeNull();
    expect(parseTileCoord("01", "0", "0")).toBeNull();
    expect(parseTileCoord("1.5", "0", "0")).toBeNull();
    expect(parseTileCoord("1e3", "0", "0")).toBeNull();
    expect(parseTileCoord("0", "1e3", "0")).toBeNull();
    expect(parseTileCoord("NaN", "0", "0")).toBeNull();
    expect(parseTileCoord("a", "0", "0")).toBeNull();
  });
});

describe("readTile", () => {
  it("returns stored gzip bytes with gzip encoding", async () => {
    const r = await readTile("states", { z: 0, x: 0, y: 0 }, dir);
    expect(r.kind).toBe("tile");
    if (r.kind !== "tile") return;
    expect(r.contentType).toBe("application/x-protobuf");
    expect(r.contentEncoding).toBe("gzip");
    expect(Buffer.from(r.data).equals(gzipSync(raw))).toBe(true);
    const r1 = await readTile("states", { z: 1, x: 1, y: 0 }, dir);
    expect(r1.kind).toBe("tile");
  });

  it("returns identity encoding for uncompressed archives", async () => {
    const r = await readTile("plain", { z: 2, x: 3, y: 1 }, dir);
    expect(r.kind === "tile" && r.contentEncoding).toBeNull();
    expect(r.kind === "tile" && Buffer.from(r.data).equals(raw)).toBe(true);
  });

  it("reports absent tiles and missing archives", async () => {
    expect((await readTile("states", { z: 1, x: 0, y: 0 }, dir)).kind).toBe("no-tile");
    expect((await readTile("states", { z: 5, x: 0, y: 0 }, dir)).kind).toBe("no-tile");
    expect((await readTile("nope", { z: 0, x: 0, y: 0 }, dir)).kind).toBe("missing-archive");
    expect(openArchiveCount()).toBe(1);
  });

  it("bounds the number of open archives and closes evicted handles", async () => {
    for (let i = 0; i < MAX_OPEN_ARCHIVES + 4; i++) {
      writeFileSync(
        path.join(dir, `l${i}.pmtiles`),
        buildPmtilesArchive({ tiles: [{ z: 0, x: 0, y: 0, data: raw }], tileCompression: Compression.None })
      );
      expect((await readTile(`l${i}`, { z: 0, x: 0, y: 0 }, dir)).kind).toBe("tile");
    }
    expect(openArchiveCount()).toBe(MAX_OPEN_ARCHIVES);
    await closeAllArchives();
    expect(openArchiveCount()).toBe(0);
  });

  it("reopens an archive that was replaced on disk", async () => {
    const file = path.join(dir, "swap.pmtiles");
    writeFileSync(file, buildPmtilesArchive({ tiles: [{ z: 0, x: 0, y: 0, data: raw }], tileCompression: Compression.None }));
    const a = await getArchive(file);
    writeFileSync(
      file,
      buildPmtilesArchive({ tiles: [{ z: 0, x: 0, y: 0, data: Buffer.from("v2-longer") }], tileCompression: Compression.None })
    );
    const b = await getArchive(file);
    expect(b).not.toBe(a);
    const r = await readTile("swap", { z: 0, x: 0, y: 0 }, dir);
    expect(r.kind === "tile" && Buffer.from(r.data).toString()).toBe("v2-longer");
  });

  it("rejects a file that is not a PMTiles archive", async () => {
    writeFileSync(path.join(dir, "junk.pmtiles"), Buffer.alloc(200));
    await expect(readTile("junk", { z: 0, x: 0, y: 0 }, dir)).rejects.toThrow(/magic/i);
  });

  it("does not close a handle while a tile read is in flight", async () => {
    const created = path.join(dir, "hold.pmtiles");
    writeFileSync(
      created,
      buildPmtilesArchive({ tiles: [{ z: 0, x: 0, y: 0, data: raw }], tileCompression: Compression.None })
    );
    const file = realpathSync(created);
    const archive = await getArchive(file);
    expect(archive).not.toBeNull();
    if (!archive) return;
    const realRead = archive.handle.read.bind(archive.handle);
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((r) => {
      entered = r;
    });
    const gate = new Promise<void>((r) => {
      release = r;
    });
    archive.handle.read = (async (...args: Parameters<typeof realRead>) => {
      entered();
      await gate;
      return realRead(...args);
    }) as typeof archive.handle.read;
    const tileP = readTile("hold", { z: 0, x: 0, y: 0 }, dir);
    await started;
    for (let i = 0; i < MAX_OPEN_ARCHIVES + 2; i++) {
      writeFileSync(
        path.join(dir, `evict${i}.pmtiles`),
        buildPmtilesArchive({ tiles: [{ z: 0, x: 0, y: 0, data: raw }], tileCompression: Compression.None })
      );
      expect((await readTile(`evict${i}`, { z: 0, x: 0, y: 0 }, dir)).kind).toBe("tile");
    }
    release();
    expect((await tileP).kind).toBe("tile");
    releaseArchive(archive);
  });

  it("serves a symlink whose real path is inside a `..`-named subdirectory of the tiles dir", async () => {
    const subdir = path.join(dir, "..keep");
    const target = path.join(subdir, "inner.pmtiles");
    mkdirSync(subdir, { recursive: true });
    writeFileSync(
      target,
      buildPmtilesArchive({ tiles: [{ z: 0, x: 0, y: 0, data: raw }], tileCompression: Compression.None })
    );
    const link = path.join(dir, "inside.pmtiles");
    try {
      symlinkSync(target, link);
    } catch {
      rmSync(subdir, { recursive: true, force: true });
      return;
    }
    try {
      expect((await readTile("inside", { z: 0, x: 0, y: 0 }, dir)).kind).toBe("tile");
    } finally {
      rmSync(link, { force: true });
      rmSync(subdir, { recursive: true, force: true });
    }
  });

  it("treats a symlink that escapes the tiles dir as a missing archive", async () => {
    const outside = path.join(tmpdir(), `pmtiles-escape-${Date.now()}.pmtiles`);
    writeFileSync(
      outside,
      buildPmtilesArchive({ tiles: [{ z: 0, x: 0, y: 0, data: raw }], tileCompression: Compression.None })
    );
    const link = path.join(dir, "escape.pmtiles");
    try {
      symlinkSync(outside, link);
    } catch {
      rmSync(outside, { force: true });
      return;
    }
    try {
      expect((await readTile("escape", { z: 0, x: 0, y: 0 }, dir)).kind).toBe("missing-archive");
    } finally {
      rmSync(link, { force: true });
      rmSync(outside, { force: true });
    }
  });
});
