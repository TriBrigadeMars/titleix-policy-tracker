import { contextBridge } from "electron";
import { safeStorage } from "electron";

import {
  INGEST_KEYRING_KEYS,
  readEncryptedKeyringFallback,
  writeEncryptedKeyringFallback,
  type IngestKeyName,
} from "./keyring";
import { resolveShellConfigDir } from "./local-runtime";

const CONFIG_DIR = resolveShellConfigDir();

function getFallback(): Partial<Record<IngestKeyName, string>> {
  const decrypt = safeStorage.isEncryptionAvailable()
    ? (buf: Buffer) => safeStorage.decryptString(buf)
    : null;
  return readEncryptedKeyringFallback(CONFIG_DIR, decrypt);
}

interface ApiKeysBridge {
  getStatus(): Promise<Record<IngestKeyName, boolean>>;
  saveKeys(
    updates: Partial<Record<IngestKeyName, string>>
  ): Promise<{ ok: boolean; error?: string }>;
  close(): void;
}

const apiKeysBridge: ApiKeysBridge = {
  async getStatus(): Promise<Record<IngestKeyName, boolean>> {
    const fallback = getFallback();
    const status = {} as Record<IngestKeyName, boolean>;
    for (const key of INGEST_KEYRING_KEYS) {
      status[key] = !!fallback[key];
    }
    return status;
  },

  async saveKeys(
    updates: Partial<Record<IngestKeyName, string>>
  ): Promise<{ ok: boolean; error?: string }> {
    try {
      const encrypt = safeStorage.isEncryptionAvailable()
        ? (plain: string) => safeStorage.encryptString(plain)
        : null;
      if (!encrypt) {
        return { ok: false, error: "Encryption not available" };
      }
      const existing = getFallback();
      const merged: Partial<Record<IngestKeyName, string>> = { ...existing, ...updates };
      const success = writeEncryptedKeyringFallback(CONFIG_DIR, merged, encrypt);
      return { ok: !!success };
    } catch (err) {
      console.error("Failed to save API keys:", err);
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },

  close(): void {
    // Modal is closed by the renderer via UI; no-op here.
  },
};

contextBridge.exposeInMainWorld("apiKeysBridge", apiKeysBridge);
