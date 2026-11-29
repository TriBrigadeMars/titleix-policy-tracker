import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { APP_ID } from "./constants";

export const INGEST_KEYRING_KEYS = [
  "CONGRESS_GOV_API_KEY",
  "OPEN_STATES_API_KEY",
  "LEGISCAN_API_KEY",
  "LEGISCAN_SESSION_ID",
] as const;

export type IngestKeyName = (typeof INGEST_KEYRING_KEYS)[number];

export type SecretLookupFn = (
  service: string,
  keyName: IngestKeyName
) => Promise<string | null>;

function execSecretCommand(
  cmd: string,
  args: string[],
  timeoutMs = 2000
): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs }, (err, stdout) => {
      if (err) {
        resolve(null);
        return;
      }
      const trimmed = stdout.trim();
      resolve(trimmed.length > 0 ? trimmed : null);
    });
  });
}

/**
 * Default OS keyring lookup compatible with both the Electron shell and the
 * Rust/Tauri shell (`keyring` crate uses the same service + key attributes on
 * Freedesktop Secret Service / GNOME Keyring / KWallet and macOS Keychain).
 */
export async function lookupSystemKeyringSecret(
  service: string,
  keyName: IngestKeyName,
  platform: NodeJS.Platform = process.platform
): Promise<string | null> {
  if (platform === "linux") {
    // Standard Freedesktop Secret Service CLI (`libsecret` on Arch, Ubuntu, Fedora).
    // Check both `username` (Rust `keyring` crate convention) and `key` attributes.
    const byUsername = await execSecretCommand("secret-tool", [
      "lookup",
      "service",
      service,
      "username",
      keyName,
    ]);
    if (byUsername) return byUsername;

    return execSecretCommand("secret-tool", [
      "lookup",
      "service",
      service,
      "key",
      keyName,
    ]);
  }

  if (platform === "darwin") {
    return execSecretCommand("security", [
      "find-generic-password",
      "-s",
      service,
      "-a",
      keyName,
      "-w",
    ]);
  }

  return null;
}

/**
 * Optional fallback reading a `0600` safeStorage-encrypted blob at
 * `$XDG_CONFIG_HOME/titleix-policy-tracker/keyring.enc` when available.
 */
export function readEncryptedKeyringFallback(
  configDir: string,
  decrypt: ((encrypted: Buffer) => string) | null
): Partial<Record<IngestKeyName, string>> {
  if (!decrypt) return {};
  const encPath = path.join(configDir, "keyring.enc");
  if (!fs.existsSync(encPath)) return {};
  try {
    const raw = fs.readFileSync(encPath);
    const json = JSON.parse(decrypt(raw)) as Record<string, unknown>;
    const out: Partial<Record<IngestKeyName, string>> = {};
    for (const k of INGEST_KEYRING_KEYS) {
      const val = json[k];
      if (typeof val === "string" && val.trim().length > 0) {
        out[k] = val.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Write an optional safeStorage-encrypted keyring blob to
 * `<configDir>/keyring.enc`. Only known ingest keys with non-empty values are
 * written; the file is created with mode 0600 on POSIX (ignored on Windows).
 * Never logs secret values.
 */
export function writeEncryptedKeyringFallback(
  configDir: string,
  keys: Partial<Record<IngestKeyName, string>>,
  encrypt: ((plain: string) => Buffer) | null
): boolean {
  if (!encrypt) return false;

  const filtered: Record<string, string> = {};
  for (const k of INGEST_KEYRING_KEYS) {
    const val = keys[k];
    if (typeof val === "string" && val.trim().length > 0) {
      filtered[k] = val.trim();
    }
  }

  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, "keyring.enc"),
    encrypt(JSON.stringify(filtered)),
    // Mode is only applied when the file is created and ignored on Windows.
    { encoding: "utf8", mode: 0o600 }
  );
  return true;
}

/**
 * Import installer-provided DPAPI-encrypted keys from
 * `%APPDATA%\titleix-policy-tracker\pending-keys.dpapi` (written by the Windows
 * NSIS installer) into the safeStorage keyring fallback. Pending installer keys
 * take precedence over existing values for non-empty entries; unknown keys are
 * ignored. The handoff file is always deleted in a `finally` block so it is
 * never left behind. Never logs secret values.
 */
export async function importPendingDpapiKeys(
  configDir: string,
  options: {
    decryptDpapi: (base64: string) => Promise<string | null>;
    encryptSafeStorage: ((plain: string) => Buffer) | null;
    decryptSafeStorage: ((buf: Buffer) => string) | null;
  }
): Promise<boolean> {
  const pendingPath = path.join(configDir, "pending-keys.dpapi");
  if (!fs.existsSync(pendingPath)) return false;

  try {
    const base64 = fs.readFileSync(pendingPath, "utf8").trim();
    const plain = await options.decryptDpapi(base64);

    const merged: Partial<Record<IngestKeyName, string>> = {};
    if (plain) {
      const parsed = JSON.parse(plain);
      if (parsed && typeof parsed === "object") {
        for (const k of INGEST_KEYRING_KEYS) {
          const val = (parsed as Record<string, unknown>)[k];
          if (typeof val === "string" && val.trim().length > 0) {
            merged[k] = val.trim();
          }
        }
      }
    }

    // Merge with existing fallback keys; pending installer keys take precedence.
    const existing = readEncryptedKeyringFallback(
      configDir,
      options.decryptSafeStorage
    );
    for (const k of INGEST_KEYRING_KEYS) {
      if (!merged[k] && existing[k]) merged[k] = existing[k];
    }

    return writeEncryptedKeyringFallback(configDir, merged, options.encryptSafeStorage);
  } catch {
    // Malformed JSON or decryption failure: skip the import without logging secrets.
    return false;
  } finally {
    try {
      fs.unlinkSync(pendingPath);
    } catch {
      // Already deleted or inaccessible; do not crash on cleanup.
    }
  }
}

/**
 * Decrypt a DPAPI-protected blob (`CurrentUser` scope) written by the Windows
 * NSIS installer. The base64 payload is passed via child process env, never on
 * the command line, so it does not appear in process lists. Returns `null`
 * on non-win32 or on error.
 */
export async function decryptWindowsDpapiBase64(
  base64: string
): Promise<string | null> {
  if (process.platform !== "win32") return null;

  const command = [
    "[System.Text.Encoding]::UTF8.GetString(",
    "  [System.Security.Cryptography.ProtectedData]::Unprotect(",
    "    [Convert]::FromBase64String($env:TITLEIX_DPAPI_BLOB),",
    "    $null,",
    "    [System.Security.Cryptography.DataProtectionScope]::CurrentUser",
    "  )",
    ")",
  ].join("\n");

  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", command],
      {
        timeout: 10000,
        env: { ...process.env, TITLEIX_DPAPI_BLOB: base64 },
      },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        const trimmed = stdout.trim();
        resolve(trimmed.length > 0 ? trimmed : null);
      }
    );
  });
}

/**
 * Read user-supplied ingest API keys from the OS keyring (plus optional
 * safeStorage fallback) to pass via child environment when spawning the local
 * server. Never logs secret values.
 */
export async function readIngestKeysFromKeyring(options?: {
  lookup?: SecretLookupFn;
  fallback?: Partial<Record<IngestKeyName, string>>;
  service?: string;
}): Promise<Record<string, string>> {
  const lookup = options?.lookup ?? lookupSystemKeyringSecret;
  const service = options?.service ?? APP_ID;
  const fallback = options?.fallback ?? {};
  const out: Record<string, string> = {};

  for (const keyName of INGEST_KEYRING_KEYS) {
    const fromKeyring = await lookup(service, keyName);
    const resolved = fromKeyring?.trim() || fallback[keyName]?.trim();
    if (resolved) {
      out[keyName] = resolved;
    }
  }

  return out;
}
