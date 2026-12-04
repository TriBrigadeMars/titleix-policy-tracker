"use strict";
/**
 * Standalone local server entry for the packaged desktop bundle.
 *
 * Plain CommonJS so it can be run directly by `node` / `ELECTRON_RUN_AS_NODE=1`
 * without tsx or TypeScript at runtime. Boots the Next.js standalone build, an
 * embedded PGlite database (checked-in migrations + first-run seed), and
 * listens on the Unix domain socket / named pipe chosen by the desktop shell.
 *
 * This file is the source of truth for `local-bundle/local-server-entry.cjs`;
 * `scripts/stage-local-bundle.ts` copies it into the bundle. The
 * jurisdiction/issue-tag catalog is read from `seed-catalog.json` next to this
 * file, which `stageLocalBundle()` writes at staging time.
 */
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");

const LOCAL_ADMIN_EMAIL = "local@titleix.local";
const LOCAL_ADMIN_NAME = "Local Researcher";
const TEN_YEARS_MS = 1000 * 60 * 60 * 24 * 365 * 10;

const appDir = process.env.TITLEIX_APP_DIR || __dirname;

// Keep in sync with SCHEMA_DOWNGRADE_MARKER / SCHEMA_DOWNGRADE_EXIT_CODE in
// electron/update-policy.ts (electron/update-policy.test.ts checks this file).
const SCHEMA_DOWNGRADE_MARKER = "TITLEIX_SCHEMA_DOWNGRADE";
const SCHEMA_DOWNGRADE_EXIT_CODE = 78;

/** Raised when the database records migrations this build does not ship. */
class SchemaDowngradeError extends Error {
  constructor(unknownMigrations) {
    super(
      `${SCHEMA_DOWNGRADE_MARKER} ${JSON.stringify({ unknownMigrations })}\n` +
        "The local database was opened by a newer version of the app; " +
        "install the latest desktop app to open it."
    );
    this.name = "SchemaDowngradeError";
    this.unknownMigrations = unknownMigrations;
  }
}

/** Read the jurisdiction/issue-tag catalog written by stage-local-bundle. */
function loadSeedCatalog() {
  const catalogPath = path.join(appDir, "seed-catalog.json");
  if (!fs.existsSync(catalogPath)) {
    throw new Error(`Missing seed catalog: ${catalogPath}`);
  }
  return JSON.parse(fs.readFileSync(catalogPath, "utf8"));
}

function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    fs.chmodSync(dirPath, 0o700);
  }
}

/**
 * Apply checked-in `prisma/migrations/<timestamp_name>/migration.sql` files in
 * lexical order against PGlite. Tracks applied migrations in
 * `_local_migrations` so restarts only apply newly shipped migrations.
 */
async function applyMigrations(pg, migrationsDir) {
  await pg.exec(`
    CREATE TABLE IF NOT EXISTS _local_migrations (
      name TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  const res = await pg.query("SELECT name FROM _local_migrations;");
  const applied = new Set(res.rows.map((r) => r.name));
  const dirs = fs
    .readdirSync(migrationsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  // Mirrors evaluateSchemaCompatibility in electron/update-policy.ts: refuse,
  // before applying anything, a database last opened by a newer build. Known
  // names are de-duplicated the same way so a duplicate directory listing
  // cannot hide an unknown applied migration.
  const known = [...new Set(dirs)].sort();
  const knownSet = new Set(known);
  const unknownMigrations = [...applied].filter((name) => !knownSet.has(name)).sort();
  if (unknownMigrations.length > 0) {
    throw new SchemaDowngradeError(unknownMigrations);
  }

  for (const dirName of dirs) {
    if (applied.has(dirName)) continue;
    const sqlFile = path.join(migrationsDir, dirName, "migration.sql");
    if (!fs.existsSync(sqlFile)) continue;
    const sql = fs.readFileSync(sqlFile, "utf8");
    await pg.exec("BEGIN;");
    try {
      await pg.exec(sql);
      await pg.query("INSERT INTO _local_migrations (name) VALUES ($1);", [dirName]);
      await pg.exec("COMMIT;");
    } catch (err) {
      await pg.exec("ROLLBACK;");
      throw err;
    }
  }
}

/**
 * Seed the catalog and demo corpus on first run. Mirrors
 * `seedCatalogAndCorpus` in `src/lib/seed-catalog.ts`.
 */
async function seedFirstRun(prisma, appDir) {
  const existing = await prisma.jurisdiction.count();
  if (existing > 0) return;

  const catalog = loadSeedCatalog();
  for (const j of catalog.jurisdictions) {
    await prisma.jurisdiction.upsert({ where: { code: j.code }, update: {}, create: j });
  }
  for (const tag of catalog.issueTags) {
    await prisma.issueTag.upsert({ where: { slug: tag.slug }, update: {}, create: tag });
  }

  const corpusPath = path.join(appDir, "prisma", "fixtures", "demo-corpus.json");
  if (!fs.existsSync(corpusPath)) return;
  const corpus = JSON.parse(fs.readFileSync(corpusPath, "utf8"));
  const checkedAt = new Date(corpus.checkedAt);

  const jurisdictions = await prisma.jurisdiction.findMany({ select: { id: true, code: true } });
  const codeToId = new Map(jurisdictions.map((j) => [j.code, j.id]));
  const tags = await prisma.issueTag.findMany({ select: { id: true, slug: true } });
  const slugToId = new Map(tags.map((t) => [t.slug, t.id]));

  for (const row of corpus.instruments) {
    const jurisdictionId = codeToId.get(row.jurisdictionCode);
    if (!jurisdictionId) throw new Error(`Fixture jurisdiction missing: ${row.jurisdictionCode}`);

    const tagIds = row.issueTagSlugs.map((slug) => {
      const id = slugToId.get(slug);
      if (!id) throw new Error(`Fixture issue tag missing: ${slug}`);
      return id;
    });

    const inst = await prisma.instrument.upsert({
      where: {
        jurisdictionId_type_identifier: {
          jurisdictionId,
          type: row.type,
          identifier: row.identifier,
        },
      },
      create: {
        jurisdictionId,
        type: row.type,
        identifier: row.identifier,
        title: row.title,
        status: row.status,
        source: row.source,
        sourceId: row.sourceId,
        sourceUrl: row.sourceUrl,
        rawSummary: row.rawSummary,
        lastCheckedAt: checkedAt,
        pillars: {
          create: [
            {
              pillarId: "title_ix",
              triageStatus: row.triageStatus,
              relevanceConfidence: row.relevanceConfidence,
            },
          ],
        },
      },
      update: {},
    });

    if (tagIds.length > 0) {
      await prisma.instrumentIssueTag.createMany({
        data: tagIds.map((issueTagId) => ({ instrumentId: inst.id, issueTagId })),
        skipDuplicates: true,
      });
    }
  }

  for (const note of corpus.cellNotes || []) {
    const jurisdictionId = codeToId.get(note.jurisdictionCode);
    const issueTagId = slugToId.get(note.issueTagSlug);
    if (!jurisdictionId || !issueTagId) {
      throw new Error(
        `Fixture cell note missing keys: ${note.jurisdictionCode}/${note.issueTagSlug}`
      );
    }
    await prisma.cellNote.upsert({
      where: { jurisdictionId_issueTagId: { jurisdictionId, issueTagId } },
      create: { jurisdictionId, issueTagId, body: note.body },
      update: {},
    });
  }

  if (!(await prisma.ingestRun.findFirst({ where: { source: "fixture" } }))) {
    await prisma.ingestRun.create({
      data: {
        source: "fixture",
        status: "SUCCESS",
        startedAt: checkedAt,
        finishedAt: checkedAt,
        upserted: corpus.instruments.length,
        skipped: 0,
        dropped: 0,
      },
    });
  }
}

function probeSocket(socketPath) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ path: socketPath });
    sock.once("connect", () => {
      sock.destroy();
      resolve("LIVE");
    });
    sock.once("error", () => {
      sock.destroy();
      resolve("STALE");
    });
  });
}

async function main() {
  const dataDir = process.env.TITLEIX_DATA_DIR;
  const socketPath = process.env.TITLEIX_SOCKET_PATH;
  const sessionToken = (process.env.TITLEIX_SESSION_TOKEN || "").trim();

  if (!dataDir || !socketPath) {
    throw new Error("TITLEIX_DATA_DIR and TITLEIX_SOCKET_PATH are required");
  }

  process.chdir(appDir);
  process.env.NODE_ENV = "production";
  process.env.TITLEIX_LOCAL_MODE = "1";

  ensurePrivateDir(dataDir);
  const pgDataDir = path.join(dataDir, "pgdata");
  ensurePrivateDir(pgDataDir);

  const { PGlite } = await import("@electric-sql/pglite");
  const { PrismaPGlite } = await import("pglite-prisma-adapter");
  const { PrismaClient } = require("@prisma/client");
  // Keep in sync with LOCAL_PGLITE_EXTENSIONS in
  // src/lib/local-runtime/pglite-bootstrap.ts: PGlite only allows
  // CREATE EXTENSION for extensions registered at construction time.
  const { pg_trgm } = require("@electric-sql/pglite/contrib/pg_trgm");
  const { unaccent } = require("@electric-sql/pglite/contrib/unaccent");

  const pg = new PGlite(pgDataDir, { extensions: { pg_trgm, unaccent } });
  await applyMigrations(pg, path.join(appDir, "prisma", "migrations"));
  const adapter = new PrismaPGlite(pg);
  const prisma = new PrismaClient({ adapter });

  await seedFirstRun(prisma, appDir);

  if (sessionToken) {
    const user = await prisma.user.upsert({
      where: { email: LOCAL_ADMIN_EMAIL },
      update: { role: "ADMIN" },
      create: { email: LOCAL_ADMIN_EMAIL, name: LOCAL_ADMIN_NAME, role: "ADMIN" },
    });

    // Each launch generates a fresh random token, so drop any stale sessions
    // for the local admin before binding the new one (prevents row leaks).
    await prisma.session.deleteMany({
      where: { userId: user.id, sessionToken: { not: sessionToken } },
    });

    const expires = new Date(Date.now() + TEN_YEARS_MS);
    await prisma.session.upsert({
      where: { sessionToken },
      update: { userId: user.id, expires },
      create: { sessionToken, userId: user.id, expires },
    });
  }

  const handle = {
    pg,
    prisma,
    close: async () => {
      await prisma.$disconnect();
      await pg.close();
    },
  };
  globalThis.prisma = prisma;
  globalThis.__localDbHandlePromise = Promise.resolve(handle);

  const requiredFiles = JSON.parse(
    fs.readFileSync(path.join(appDir, ".next", "required-server-files.json"), "utf8")
  );
  const NextNodeServer = require("next/dist/server/next-server").default;
  const nextServer = new NextNodeServer({
    conf: requiredFiles.config,
    dir: appDir,
    minimalMode: false,
    customServer: true,
  });
  const requestHandler = nextServer.getRequestHandler();

  if (process.platform !== "win32") {
    ensurePrivateDir(path.dirname(socketPath));
    if (fs.existsSync(socketPath)) {
      const status = await probeSocket(socketPath);
      if (status === "LIVE") {
        throw new Error("Socket already in use: " + socketPath);
      }
      fs.unlinkSync(socketPath);
    }
  }

  const server = http.createServer((req, res) => {
    requestHandler(req, res).catch((err) => {
      console.error("[local-server] error:", err);
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end("Internal Server Error");
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      if (process.platform !== "win32") {
        fs.chmodSync(socketPath, 0o600);
      }
      resolve();
    });
  });

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await new Promise((r) => server.close(() => r()));
    if (process.platform !== "win32" && fs.existsSync(socketPath)) {
      try {
        fs.unlinkSync(socketPath);
      } catch {}
    }
    await handle.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  process.stdout.write("READY " + socketPath + "\n");
}

main().catch((err) => {
  if (err instanceof SchemaDowngradeError) {
    // A single marker line the desktop shell parses (parseSchemaDowngradeReport)
    // to tell the user to upgrade instead of showing a generic startup error.
    process.stderr.write(
      `${SCHEMA_DOWNGRADE_MARKER} ${JSON.stringify({ unknownMigrations: err.unknownMigrations })}\n`,
      () => {
        process.exit(SCHEMA_DOWNGRADE_EXIT_CODE);
      }
    );
    return;
  }
  console.error("[local-server] fatal:", err);
  process.exit(1);
});
