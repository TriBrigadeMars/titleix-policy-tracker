import * as fs from "node:fs";
import * as path from "node:path";
import {
  ISSUE_TAGS_CATALOG,
  JURISDICTIONS_CATALOG,
} from "../src/lib/seed-catalog";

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

  // Ensure @electric-sql/pglite and pglite-prisma-adapter are present in standalone node_modules
  for (const pkg of [
    "@electric-sql/pglite",
    "pglite-prisma-adapter",
    "@prisma/driver-adapter-utils",
    "@prisma/debug",
    "postgres-array",
  ]) {
    const srcPkg = path.join(root, "node_modules", pkg);
    const destPkg = path.join(outDir, "node_modules", pkg);
    if (fs.existsSync(srcPkg) && !fs.existsSync(destPkg)) {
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
