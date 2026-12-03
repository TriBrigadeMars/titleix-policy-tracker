import * as fs from "node:fs";
import * as path from "node:path";
import {
  ISSUE_TAGS_CATALOG,
  JURISDICTIONS_CATALOG,
} from "../src/lib/seed-catalog";

/**
 * PGlite runtime assets Next's standalone output never traces. The server
 * only `require`s the JS entry points of serverExternalPackages, so
 * `.next/standalone/node_modules/@electric-sql/pglite` can exist while
 * missing the WASM/data files and the contrib `.tar.gz` bundles that
 * PGlite itself and `CREATE EXTENSION pg_trgm`/`unaccent` need at runtime.
 * The package directory existing is therefore not proof the bundle works;
 * every asset below must be present in the staged copy.
 */
const PGLITE_REQUIRED_ASSETS = [
  "dist/index.cjs",
  "dist/index.js",
  "dist/contrib/pg_trgm.js",
  "dist/contrib/pg_trgm.cjs",
  "dist/contrib/unaccent.js",
  "dist/contrib/unaccent.cjs",
  "dist/pg_trgm.tar.gz",
  "dist/unaccent.tar.gz",
  "dist/pglite.wasm",
  "dist/initdb.wasm",
  "dist/pglite.data",
] as const;

function missingFiles(
  pkgDir: string,
  relativePaths: readonly string[]
): string[] {
  return relativePaths.filter((rel) => !fs.existsSync(path.join(pkgDir, rel)));
}

function copyDirRecursive(src: string, dest: string): void {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isSymbolicLink()) {
      const real = fs.realpathSync(srcPath);
      if (fs.statSync(real).isDirectory()) {
        copyDirRecursive(real, destPath);
      } else {
        fs.copyFileSync(real, destPath);
      }
    } else if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function stageLocalBundle(): void {
  const root = process.cwd();
  const standaloneDir = path.join(root, ".next", "standalone");
  if (!fs.existsSync(standaloneDir)) {
    throw new Error(
      "Missing .next/standalone — run `npm run build` before staging the local bundle."
    );
  }

  const outDir = path.join(root, "local-bundle");
  fs.rmSync(outDir, { recursive: true, force: true });
  copyDirRecursive(standaloneDir, outDir);

  copyDirRecursive(
    path.join(root, ".next", "static"),
    path.join(outDir, ".next", "static")
  );
  copyDirRecursive(path.join(root, "public"), path.join(outDir, "public"));
  copyDirRecursive(
    path.join(root, "prisma", "migrations"),
    path.join(outDir, "prisma", "migrations")
  );
  copyDirRecursive(
    path.join(root, "prisma", "fixtures"),
    path.join(outDir, "prisma", "fixtures")
  );
  // Static .pmtiles layers served by /api/geo/tiles. Optional: absent in a
  // fresh checkout until the geo build step has produced tiles.
  copyDirRecursive(
    path.join(root, "data", "geo"),
    path.join(outDir, "data", "geo")
  );

  // Ensure @electric-sql/pglite and pglite-prisma-adapter are present in
  // standalone node_modules. For pglite, a copy inside `.next/standalone` may
  // be PARTIAL (traced JS without the tar.gz/WASM/contrib assets), so mere
  // directory presence must not skip the copy: re-copy the full package
  // whenever any required asset is missing, then fail staging if anything
  // is still absent.
  for (const pkg of [
    "@electric-sql/pglite",
    "pglite-prisma-adapter",
    "@prisma/driver-adapter-utils",
    "@prisma/debug",
    "postgres-array",
  ]) {
    const srcPkg = path.join(root, "node_modules", pkg);
    const destPkg = path.join(outDir, "node_modules", pkg);
    if (pkg === "@electric-sql/pglite") {
      if (!fs.existsSync(srcPkg)) {
        throw new Error(
          `Missing ${srcPkg} — install dependencies before staging the local bundle.`
        );
      }
      const incomplete =
        !fs.existsSync(destPkg) ||
        missingFiles(destPkg, PGLITE_REQUIRED_ASSETS).length > 0;
      if (incomplete) {
        // copyDirRecursive merges, overwriting the partial traced copy.
        copyDirRecursive(srcPkg, destPkg);
      }
      const stillMissing = missingFiles(destPkg, PGLITE_REQUIRED_ASSETS);
      if (stillMissing.length > 0) {
        throw new Error(
          `Staged @electric-sql/pglite is missing required runtime assets ` +
            `(${stillMissing.join(", ")}) under ${destPkg}.`
        );
      }
    } else if (fs.existsSync(srcPkg) && !fs.existsSync(destPkg)) {
      copyDirRecursive(srcPkg, destPkg);
    }
  }

  // Seed catalog as a JSON asset read by local-server-entry.cjs at runtime.
  fs.writeFileSync(
    path.join(outDir, "seed-catalog.json"),
    JSON.stringify(
      { jurisdictions: JURISDICTIONS_CATALOG, issueTags: ISSUE_TAGS_CATALOG },
      null,
      2
    ),
    "utf8"
  );

  // Standalone server entry (plain CommonJS; no TypeScript at runtime).
  fs.copyFileSync(
    path.join(root, "scripts", "local-server-entry.cjs"),
    path.join(outDir, "local-server-entry.cjs")
  );

  for (const entry of fs.readdirSync(outDir)) {
    if (entry.startsWith(".env")) {
      fs.rmSync(path.join(outDir, entry), { force: true });
    }
  }

  console.log(`Staged standalone local bundle at ${outDir}`);
}

stageLocalBundle();
