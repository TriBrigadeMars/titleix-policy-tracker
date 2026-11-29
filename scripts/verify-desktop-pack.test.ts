import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createPackage } from "@electron/asar";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Runs the real scripts/verify-desktop-pack.mjs against a fake unpacked app
// built in a temp dir, so the packaging contract is checked against its input
// rather than against a description of it.

const SCRIPT = path.resolve(__dirname, "verify-desktop-pack.mjs");

/** The updater closure, read from the same allowlist electron-builder uses. */
function updaterModules(): string[] {
  const yml = fs.readFileSync(
    path.resolve(__dirname, "..", "electron-builder.yml"),
    "utf8"
  );
  return [...yml.matchAll(/^\s*- node_modules\/([^/]+)\/\*\*\/\*\s*$/gm)].map(
    (m) => m[1]
  );
}

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "verify-desktop-pack-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function write(file: string, contents: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

async function buildUnpackedApp(options: {
  localBundle:
    | "complete"
    | "missing"
    | "no-required-server-files"
    | "no-node-modules";
  /** Extra files placed inside app.asar, keyed by path relative to its root. */
  asarFiles?: Record<string, string>;
}): Promise<string> {
  const appSrc = path.join(root, "app-src");
  write(
    path.join(appSrc, "package.json"),
    JSON.stringify({ name: "fixture", main: "electron-dist/main.js" })
  );
  write(path.join(appSrc, "electron-dist", "main.js"), "// shell\n");
  write(
    path.join(appSrc, "electron-dist", "api-keys-dialog.html"),
    "<html>api-keys-dialog</html>\n"
  );
  write(
    path.join(appSrc, "electron-dist", "api-keys-preload.js"),
    "// preload\n"
  );
  // The real shell names these variables; they are allowed in these files only.
  write(
    path.join(appSrc, "electron-dist", "keyring.js"),
    'const KEYS = ["CONGRESS_GOV_API_KEY", "OPEN_STATES_API_KEY", "LEGISCAN_API_KEY"];\n'
  );
  write(
    path.join(appSrc, "electron-dist", "local-runtime.js"),
    "env.AUTH_SECRET = random(); delete env.DATABASE_URL;\n"
  );
  for (const [rel, contents] of Object.entries(options.asarFiles ?? {})) {
    write(path.join(appSrc, rel), contents);
  }
  for (const name of updaterModules()) {
    write(
      path.join(appSrc, "node_modules", name, "package.json"),
      JSON.stringify({ name })
    );
  }

  const unpacked = path.join(root, "win-unpacked");
  const resources = path.join(unpacked, "resources");
  fs.mkdirSync(resources, { recursive: true });
  await createPackage(appSrc, path.join(resources, "app.asar"));

  if (options.localBundle !== "missing") {
    const bundle = path.join(resources, "local-bundle");
    write(path.join(bundle, "local-server-entry.cjs"), "// entry\n");
    write(
      path.join(bundle, "seed-catalog.json"),
      JSON.stringify({ jurisdictions: [], issueTags: [] })
    );
    // Server code and env-variable names are expected in the local bundle;
    // the asar-only rules must not flag them.
    write(
      path.join(bundle, "server.js"),
      "const url = process.env.DATABASE_URL;\n"
    );
    if (options.localBundle !== "no-required-server-files") {
      write(
        path.join(bundle, ".next", "required-server-files.json"),
        JSON.stringify({ config: {} })
      );
      write(path.join(bundle, ".next", "static", "css", "app.css"), "body{}\n");
      write(path.join(bundle, ".next", "static", "chunks", "main.js"), "// chunk\n");
    }
    if (options.localBundle !== "no-node-modules") {
      write(
        path.join(bundle, "node_modules", "next", "package.json"),
        JSON.stringify({ name: "next" })
      );
      write(
        path.join(bundle, "node_modules", "@prisma", "client", "package.json"),
        JSON.stringify({ name: "@prisma/client" })
      );
    }
  }

  return unpacked;
}

function verify(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, DESKTOP_UNPACKED_DIR: "", ...env },
  });
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
  };
}


describe("scripts/verify-desktop-pack.mjs", () => {
  it("reads the full updater closure from electron-builder.yml", () => {
    expect(updaterModules()).toContain("electron-updater");
    expect(updaterModules().length).toBeGreaterThanOrEqual(17);
  });

  it("passes for a complete package, ignoring server code in local-bundle", async () => {
    const unpacked = await buildUnpackedApp({ localBundle: "complete" });
    const { status, output } = verify([unpacked]);
    expect(output).toContain("local bundle present");
    expect(output).toContain("no Next.js/React/Prisma server code in asar");
    expect(output).toContain("no secret or env material in asar text files");
    expect(output).toContain("Desktop packaging contract satisfied.");
    expect(status).toBe(0);
  });

  it("fails when an allowed env name appears outside its one allowed file", async () => {
    const unpacked = await buildUnpackedApp({
      localBundle: "complete",
      asarFiles: { "electron-dist/main.js": "const k = process.env.LEGISCAN_API_KEY;\n" },
    });
    const { status, output } = verify([unpacked]);
    expect(output).toContain("LEGISCAN_API_KEY in /electron-dist/main.js");
    expect(status).not.toBe(0);
  });

  it("fails when a Postgres connection string with credentials is packaged", async () => {
    const unpacked = await buildUnpackedApp({
      localBundle: "complete",
      asarFiles: {
        "electron-dist/config.json": JSON.stringify({ url: "postgresql://admin:hunter2@db.example.com:5432/prod" }),
      },
    });
    const { status, output } = verify([unpacked]);
    expect(output).toContain("Postgres connection string with credentials in /electron-dist/config.json");
    expect(status).not.toBe(0);
  });

  it("fails when a compiled test file is packaged", async () => {
    const unpacked = await buildUnpackedApp({
      localBundle: "complete",
      asarFiles: { "electron-dist/keyring.test.js": "// test\n" },
    });
    const { status, output } = verify([unpacked]);
    expect(output).toContain("compiled test file (/electron-dist/keyring.test.js)");
    expect(status).not.toBe(0);
  });

  it("fails when resources/local-bundle is missing", async () => {
    const unpacked = await buildUnpackedApp({ localBundle: "missing" });
    const { status, output } = verify([unpacked]);
    expect(status).toBe(1);
    expect(output).toMatch(/missing resources[\\/]local-bundle[\\/]local-server-entry\.cjs/);
    expect(output).toMatch(
      /missing resources[\\/]local-bundle[\\/]\.next[\\/]required-server-files\.json/
    );
    expect(output).toContain("Desktop packaging contract FAILED.");
  });

  it("fails when required-server-files.json is missing", async () => {
    const unpacked = await buildUnpackedApp({
      localBundle: "no-required-server-files",
    });
    const { status, output } = verify([unpacked]);
    expect(status).toBe(1);
    expect(output).toContain("required-server-files.json");
    expect(output).not.toMatch(/missing .*local-server-entry\.cjs/);
  });

  it("fails when local-bundle/node_modules was dropped during packaging", async () => {
    const unpacked = await buildUnpackedApp({ localBundle: "no-node-modules" });
    const { status, output } = verify([unpacked]);
    expect(status).toBe(1);
    expect(output).toMatch(/missing .*node_modules[\\/]next[\\/]package\.json/);
    expect(output).toMatch(
      /missing .*node_modules[\\/]@prisma[\\/]client[\\/]package\.json/
    );
    expect(output).not.toMatch(/missing .*local-server-entry\.cjs/);
  });

  it("accepts the unpacked directory from DESKTOP_UNPACKED_DIR", async () => {
    const unpacked = await buildUnpackedApp({ localBundle: "missing" });
    const { status, output } = verify([], { DESKTOP_UNPACKED_DIR: unpacked });
    expect(status).toBe(1);
    expect(output).toContain(`Verifying packaged app in ${unpacked}`);
  });

  it("fails when the unpacked directory has no app.asar", () => {
    const { status, output } = verify([path.join(root, "nope")]);
    expect(status).toBe(1);
    expect(output).toContain("Packaged archive not found");
  });

  it("verifies api-keys-dialog.html and api-keys-preload.js are present in app.asar", async () => {
    const unpacked = await buildUnpackedApp({ localBundle: "complete" });
    const { status, output } = verify([unpacked]);
    expect(status).toBe(0);
    expect(output).toContain("electron-dist/api-keys-dialog.html present in app.asar");
    expect(output).toContain("electron-dist/api-keys-preload.js present in app.asar");
  });

  it("fails when seed-catalog.json is missing from resources/local-bundle", async () => {
    const unpacked = await buildUnpackedApp({ localBundle: "complete" });
    fs.rmSync(path.join(unpacked, "resources", "local-bundle", "seed-catalog.json"));
    const { status, output } = verify([unpacked]);
    expect(status).toBe(1);
    expect(output).toMatch(/missing resources[\\/]local-bundle[\\/]seed-catalog\.json/);
  });

  it("fails when .next/static/css is missing from resources/local-bundle", async () => {
    const unpacked = await buildUnpackedApp({ localBundle: "complete" });
    fs.rmSync(path.join(unpacked, "resources", "local-bundle", ".next", "static", "css"), {
      recursive: true,
      force: true,
    });
    const { status, output } = verify([unpacked]);
    expect(status).toBe(1);
    expect(output).toContain("missing compiled CSS assets");
  });

  it("fails when .env file is packaged", async () => {
    const unpacked = await buildUnpackedApp({
      localBundle: "complete",
      asarFiles: { ".env": "test" },
    });
    const { status, output } = verify([unpacked]);
    expect(status).toBe(1);
    expect(output).toContain(".env in /.env");
  });

  it("fails when keyring.enc or pending-keys.dpapi files exist", async () => {
    const unpacked = await buildUnpackedApp({
      localBundle: "complete",
      asarFiles: {
        "keyring.enc": "encrypted",
        "pending-keys.dpapi": "dpapi",
      },
    });
    const { status, output } = verify([unpacked]);
    expect(status).toBe(1);
    expect(output).toContain("keyring.enc in /keyring.enc");
    expect(output).toContain("pending-keys.dpapi in /pending-keys.dpapi");
  });
});
