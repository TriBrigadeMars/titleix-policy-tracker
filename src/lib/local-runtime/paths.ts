import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const APP_RUNTIME_SLUG = "titleix-policy-tracker";

export type PathEnv = Readonly<Record<string, string | undefined>>;

/**
 * Path helpers for the *logical* platform argument, not the host. Host
 * `path.join` on Windows would emit `\` even when tests pass `platform:
 * "linux"`, and relative `$XDG_*` values must be judged with posix
 * `isAbsolute` per the XDG Base Directory spec.
 */
function platformPath(platform: NodeJS.Platform): path.PlatformPath {
  return platform === "win32" ? path.win32 : path.posix;
}

function joinPlatform(
  platform: NodeJS.Platform,
  ...parts: string[]
): string {
  return platformPath(platform).join(...parts);
}

/**
 * Non-empty, absolute directory from an env var. Whitespace-only values are
 * treated as unset. Relative `$XDG_*` (and Windows known-folder) values are
 * ignored — XDG requires absolute paths, and a relative `%LOCALAPPDATA%`
 * would otherwise land under the process cwd.
 */
function absoluteEnvDir(
  value: string | undefined,
  platform: NodeJS.Platform
): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (!platformPath(platform).isAbsolute(trimmed)) return undefined;
  return trimmed;
}

/**
 * Resolve the per-user runtime directory (must be mode 0700 on POSIX).
 * Uses `$XDG_RUNTIME_DIR/titleix-policy-tracker` on Linux when set (systemd
 * sessions on Arch, Ubuntu, Fedora), falling back to a per-UID private
 * directory under `os.tmpdir()` when `XDG_RUNTIME_DIR` is absent. The
 * fallback tmpdir is joined with the *logical* platform's separators and is
 * injectable so tests can simulate the Linux `/tmp` fallback on any host.
 */
export function resolveRuntimeDir(
  env: PathEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  uid: number = typeof process.getuid === "function" ? process.getuid() : 1000,
  tmpdir: string = os.tmpdir()
): string {
  const xdgRuntime = absoluteEnvDir(env.XDG_RUNTIME_DIR, platform);
  if (platform !== "win32" && xdgRuntime) {
    return joinPlatform(platform, xdgRuntime, APP_RUNTIME_SLUG);
  }
  return joinPlatform(platform, tmpdir, `${APP_RUNTIME_SLUG}-${uid}`);
}

/**
 * Resolve the IPC endpoint for the standalone local server.
 * Never returns a TCP host:port — always a Unix domain socket path on
 * Linux/macOS or a named pipe on Windows.
 */
export function resolveSocketPath(
  env: PathEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  uid: number = typeof process.getuid === "function" ? process.getuid() : 1000,
  tmpdir: string = os.tmpdir()
): string {
  if (env.TITLEIX_SOCKET_PATH?.trim()) {
    return env.TITLEIX_SOCKET_PATH.trim();
  }
  if (platform === "win32") {
    const user = (env.USERNAME || "local").replace(/[^a-zA-Z0-9_-]/g, "_");
    return `\\\\.\\pipe\\${APP_RUNTIME_SLUG}-${user}`;
  }
  return joinPlatform(
    platform,
    resolveRuntimeDir(env, platform, uid, tmpdir),
    "app.sock"
  );
}

/**
 * Resolve the persistent local data directory (`$XDG_DATA_HOME/titleix-policy-tracker`
 * on Linux, defaulting to `~/.local/share/titleix-policy-tracker`).
 */
export function resolveDataDir(
  env: PathEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homedir: string = os.homedir()
): string {
  if (env.TITLEIX_DATA_DIR?.trim()) {
    return env.TITLEIX_DATA_DIR.trim();
  }
  if (platform === "win32") {
    const base =
      absoluteEnvDir(env.APPDATA, platform) ||
      joinPlatform(platform, homedir, "AppData", "Roaming");
    return joinPlatform(platform, base, APP_RUNTIME_SLUG);
  }
  if (platform === "darwin") {
    return joinPlatform(
      platform,
      homedir,
      "Library",
      "Application Support",
      APP_RUNTIME_SLUG
    );
  }
  const xdgData =
    absoluteEnvDir(env.XDG_DATA_HOME, platform) ||
    joinPlatform(platform, homedir, ".local", "share");
  return joinPlatform(platform, xdgData, APP_RUNTIME_SLUG);
}

/**
 * Resolve the research-vault directory (bulk source documents, potentially
 * multi-GB). `TITLEIX_VAULT_DIR` overrides. On Windows this deliberately uses
 * the non-roaming `%LOCALAPPDATA%` rather than `%APPDATA%` so large vaults are
 * never synced at logon by roaming profiles.
 */
export function resolveVaultDir(
  env: PathEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homedir: string = os.homedir()
): string {
  const override = env.TITLEIX_VAULT_DIR?.trim();
  if (override) {
    return path.resolve(override);
  }
  if (platform === "win32") {
    const base =
      absoluteEnvDir(env.LOCALAPPDATA, platform) ||
      joinPlatform(platform, homedir, "AppData", "Local");
    return joinPlatform(platform, base, APP_RUNTIME_SLUG, "vault");
  }
  if (platform === "darwin") {
    return joinPlatform(
      platform,
      homedir,
      "Library",
      "Application Support",
      APP_RUNTIME_SLUG,
      "vault"
    );
  }
  return joinPlatform(
    platform,
    resolveDataDir(env, platform, homedir),
    "vault"
  );
}

/**
 * Resolve the per-user configuration directory (`$XDG_CONFIG_HOME/titleix-policy-tracker`
 * on Linux, defaulting to `~/.config/titleix-policy-tracker`).
 */
export function resolveConfigDir(
  env: PathEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homedir: string = os.homedir()
): string {
  if (platform === "win32") {
    const base =
      absoluteEnvDir(env.APPDATA, platform) ||
      joinPlatform(platform, homedir, "AppData", "Roaming");
    return joinPlatform(platform, base, APP_RUNTIME_SLUG);
  }
  if (platform === "darwin") {
    return joinPlatform(
      platform,
      homedir,
      "Library",
      "Application Support",
      APP_RUNTIME_SLUG
    );
  }
  const xdgConfig =
    absoluteEnvDir(env.XDG_CONFIG_HOME, platform) ||
    joinPlatform(platform, homedir, ".config");
  return joinPlatform(platform, xdgConfig, APP_RUNTIME_SLUG);
}

/**
 * Create `dirPath` if missing and enforce `0o700` permissions on POSIX so
 * neither the Unix domain socket nor PGlite files are accessible to other
 * local accounts.
 */
export function ensurePrivateDir(
  dirPath: string,
  platform: NodeJS.Platform = process.platform
): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (platform !== "win32") {
    fs.chmodSync(dirPath, 0o700);
    const mode = fs.statSync(dirPath).mode & 0o777;
    if (mode !== 0o700) {
      throw new Error(
        `Refusing to use directory ${dirPath}: expected mode 0700, got 0${mode.toString(8)}`
      );
    }
  }
}
