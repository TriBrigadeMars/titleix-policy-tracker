import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { unaccent } from "@electric-sql/pglite/contrib/unaccent";
import { PrismaPGlite } from "pglite-prisma-adapter";
import { Prisma, PrismaClient } from "@prisma/client";
import demoCorpusJson from "../../../prisma/fixtures/demo-corpus.json";
import { seedCatalogAndCorpus, type DemoCorpus } from "../seed-catalog";
import {
  SchemaDowngradeError,
  evaluateSchemaCompatibility,
} from "../../../electron/update-policy";
import { ensurePrivateDir, resolveDataDir } from "./paths";

export const LOCAL_ADMIN_EMAIL = "local@titleix.local";
export const LOCAL_ADMIN_NAME = "Local Researcher";
const TEN_YEARS_MS = 1000 * 60 * 60 * 24 * 365 * 10;

export interface LocalDatabaseHandle {
  readonly pg: PGlite;
  readonly prisma: PrismaClient;
  close(): Promise<void>;
}

export interface BootstrapOptions {
  readonly inMemory?: boolean;
  readonly dataDir?: string;
  readonly migrationsDir?: string;
  readonly sessionToken?: string;
  readonly seedOnFirstRun?: boolean;
}

/**
 * Contrib extensions bundled into every local PGlite instance so checked-in
 * migrations can `CREATE EXTENSION IF NOT EXISTS pg_trgm/unaccent` (trigram
 * bill-number matching, accent-insensitive full-text search) on desktop and
 * in-memory runtimes. PGlite only loads extensions registered here.
 */
export const LOCAL_PGLITE_EXTENSIONS = { pg_trgm, unaccent } as const;

export const LOCAL_PGLITE_CONTRIB_BUNDLES = ["pg_trgm", "unaccent"] as const;

/**
 * Resolve PGlite's `dist/` directory (parent of the resolved entry point).
 * Resolution starts from `process.cwd()` — the repository root in dev/Vitest,
 * and the staged `local-bundle/` dir in packaged desktop builds, where
 * `local-server-entry.cjs` chdirs to the app dir before touching PGlite —
 * so this still works when Next externalizes the package in standalone
 * output. The `require` condition resolves `dist/index.cjs`, so its parent
 * directory is exactly where the contrib tarballs and WASM assets live.
 */
function resolvePgliteDistDir(): string {
  let pgliteEntry: string;
  try {
    const requireFromApp = createRequire(
      pathToFileURL(path.join(process.cwd(), "package.json")).href
    );
    pgliteEntry = requireFromApp.resolve("@electric-sql/pglite");
  } catch {
    throw new Error(
      `Cannot resolve @electric-sql/pglite from ${process.cwd()}. The local ` +
        `runtime requires the working directory to be an app root: the ` +
        `repository root for dev/Vitest, or the staged local-bundle dir for ` +
        `packaged desktop builds (scripts/stage-local-bundle.ts copies the ` +
        `full package into local-bundle/node_modules).`
    );
  }
  return path.dirname(pgliteEntry);
}

/**
 * Resolve `dist/<name>.tar.gz` the same way PGlite's contrib loaders do
 * (`new URL("../<name>.tar.gz", import.meta.url)` from `dist/contrib/`).
 */
export function resolvePgliteContribBundlePath(
  name: (typeof LOCAL_PGLITE_CONTRIB_BUNDLES)[number]
): string {
  return path.join(resolvePgliteDistDir(), `${name}.tar.gz`);
}

/** Core runtime assets PGlite itself loads; never traced by Next. */
const LOCAL_PGLITE_CORE_ASSETS = [
  "index.cjs",
  "index.js",
  "pglite.wasm",
  "initdb.wasm",
  "pglite.data",
] as const;

/**
 * Fail fast when PGlite runtime assets are missing. Next standalone traces
 * only the JS entry points of serverExternalPackages, so a partial
 * `node_modules/@electric-sql/pglite` (JS without the WASM/data files or the
 * contrib `.tar.gz` bundles) would otherwise break PGlite startup or
 * `CREATE EXTENSION` in the packaged desktop app.
 */
export function assertLocalPgliteExtensionAssets(): void {
  const distDir = resolvePgliteDistDir();
  const required: string[] = [...LOCAL_PGLITE_CORE_ASSETS];
  for (const name of LOCAL_PGLITE_CONTRIB_BUNDLES) {
    required.push(
      `${name}.tar.gz`,
      path.join("contrib", `${name}.js`),
      path.join("contrib", `${name}.cjs`)
    );
  }
  const missing = required.filter(
    (rel) => !fs.existsSync(path.join(distDir, rel))
  );
  if (missing.length > 0) {
    throw new Error(
      `PGlite install at ${path.dirname(distDir)} is missing runtime assets: ` +
        `${missing.join(", ")}. Dev and Vitest need a complete ` +
        `node_modules/@electric-sql/pglite (extension tarballs in dist/, ` +
        `contrib loaders in dist/contrib/). Packaged desktop bundles copy the ` +
        `full package via scripts/stage-local-bundle.ts, which verifies every ` +
        `required asset under local-bundle/node_modules/@electric-sql/pglite ` +
        `at staging time.`
    );
  }
}

function resolveDefaultMigrationsDir(): string {
  const fromEnv = process.env.TITLEIX_MIGRATIONS_DIR?.trim();
  if (fromEnv) return fromEnv;
  return path.resolve(process.cwd(), "prisma", "migrations");
}

/**
 * Apply checked-in `prisma/migrations/<timestamp_name>/migration.sql` files in
 * lexical order against PGlite. Tracks applied migrations in
 * `_local_migrations` so restarts only apply newly shipped migrations.
 *
 * Refuses (with {@link SchemaDowngradeError}, before applying anything) a
 * database that records a migration this build does not ship: it was opened
 * by a newer build, and this build's Prisma client may reference columns that
 * newer migrations dropped. See `evaluateSchemaCompatibility`.
 */
export async function applyCheckedInMigrations(
  pg: PGlite,
  migrationsDir: string = resolveDefaultMigrationsDir()
): Promise<string[]> {
  await pg.exec(`
    CREATE TABLE IF NOT EXISTS _local_migrations (
      name TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  const appliedResult = await pg.query<{ name: string }>(
    "SELECT name FROM _local_migrations;"
  );
  const applied = new Set(appliedResult.rows.map((r) => r.name));

  const entries = fs
    .readdirSync(migrationsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  const compatibility = evaluateSchemaCompatibility(applied, entries);
  if (compatibility.kind === "DATABASE_NEWER") {
    throw new SchemaDowngradeError(
      compatibility.unknownMigrations,
      compatibility.newestKnownMigration
    );
  }

  const newlyApplied: string[] = [];

  for (const dirName of entries) {
    if (applied.has(dirName)) continue;
    const sqlPath = path.join(migrationsDir, dirName, "migration.sql");
    if (!fs.existsSync(sqlPath)) continue;

    const sql = fs.readFileSync(sqlPath, "utf8");
    await pg.exec("BEGIN;");
    try {
      await pg.exec(sql);
      await pg.query("INSERT INTO _local_migrations (name) VALUES ($1);", [
        dirName,
      ]);
      await pg.exec("COMMIT;");
      newlyApplied.push(dirName);
    } catch (err) {
      await pg.exec("ROLLBACK;");
      throw err;
    }
  }

  return newlyApplied;
}

/**
 * Provision the single local user (`ADMIN`) and bind `sessionToken` in the
 * Auth.js `sessions` table so unmodified pages and API routes authenticate
 * every request forwarded by the desktop shell.
 */
export async function ensureLocalSession(
  prisma: PrismaClient,
  sessionToken: string
): Promise<void> {
  const trimmed = sessionToken.trim();
  if (!trimmed) {
    throw new Error("Local session token must be non-empty");
  }

  const user = await prisma.user.upsert({
    where: { email: LOCAL_ADMIN_EMAIL },
    update: { role: "ADMIN" },
    create: {
      email: LOCAL_ADMIN_EMAIL,
      name: LOCAL_ADMIN_NAME,
      role: "ADMIN",
    },
  });

  // Each launch generates a fresh random token, so drop any stale sessions
  // for the local admin before binding the new one (prevents row leaks).
  await prisma.session.deleteMany({
    where: { userId: user.id, sessionToken: { not: trimmed } },
  });

  const expires = new Date(Date.now() + TEN_YEARS_MS);
  await prisma.session.upsert({
    where: { sessionToken: trimmed },
    update: { userId: user.id, expires },
    create: {
      sessionToken: trimmed,
      userId: user.id,
      expires,
    },
  });
}

/**
 * Initialize PGlite (on disk in `$XDG_DATA_HOME/titleix-policy-tracker/pgdata`
 * or in-memory), apply checked-in Prisma migrations, seed on first run, and
 * register the local desktop session when `sessionToken` is supplied.
 */
export async function bootstrapLocalPGlite(
  options: BootstrapOptions = {}
): Promise<LocalDatabaseHandle> {
  assertLocalPgliteExtensionAssets();

  let pg: PGlite;
  if (options.inMemory) {
    pg = new PGlite({ extensions: LOCAL_PGLITE_EXTENSIONS });
  } else {
    const baseDir = options.dataDir ?? resolveDataDir();
    ensurePrivateDir(baseDir);
    const pgDataDir = path.join(baseDir, "pgdata");
    ensurePrivateDir(pgDataDir);
    pg = new PGlite(pgDataDir, { extensions: LOCAL_PGLITE_EXTENSIONS });
  }

  await applyCheckedInMigrations(pg, options.migrationsDir);

  const adapter =
    new PrismaPGlite(pg) as unknown as Prisma.PrismaClientOptions["adapter"];
  const prisma = new PrismaClient({ adapter });

  if (options.seedOnFirstRun !== false) {
    const existingCount = await prisma.jurisdiction.count();
    if (existingCount === 0) {
      await seedCatalogAndCorpus(prisma, demoCorpusJson as DemoCorpus);
    }
  }

  const token =
    options.sessionToken ?? process.env.TITLEIX_SESSION_TOKEN?.trim();
  if (token) {
    await ensureLocalSession(prisma, token);
  }

  let closed = false;
  return {
    pg,
    prisma,
    async close() {
      if (closed) return;
      closed = true;
      await prisma.$disconnect();
      await pg.close();
    },
  };
}
