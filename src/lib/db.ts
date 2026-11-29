import { PrismaClient } from "@prisma/client";
import {
  bootstrapLocalPGlite,
  type LocalDatabaseHandle,
} from "./local-runtime/pglite-bootstrap";

export type DatabaseMode =
  | "embedded-disk"
  | "embedded-memory"
  | "postgres"
  | "unconfigured";

export interface DatabaseModeOptions {
  localMode?: string | boolean | undefined;
  databaseUrl?: string | null | undefined;
  nodeEnv?: string | undefined;
}

export function resolveDatabaseMode(options: DatabaseModeOptions): DatabaseMode {
  const isLocal =
    typeof options.localMode === "boolean"
      ? options.localMode
      : options.localMode === "1" || options.localMode === "true";

  if (isLocal) {
    return "embedded-disk";
  }

  const hasDatabaseUrl = Boolean(options.databaseUrl?.trim());
  if (hasDatabaseUrl) {
    return "postgres";
  }

  if (options.nodeEnv === "production") {
    return "unconfigured";
  }

  return "embedded-memory";
}

export const getDatabaseMode = resolveDatabaseMode;

function rejectBatchTransaction(arg: unknown): void {
  if (Array.isArray(arg)) {
    throw new Error(
      "Batch $transaction([...]) is not supported; use the interactive form"
    );
  }
}

function getEmbeddedPrisma(inMemory: boolean): Promise<PrismaClient> {
  if (!globalThis.__localDbHandlePromise) {
    globalThis.__localDbHandlePromise = bootstrapLocalPGlite({ inMemory });
  }
  return globalThis.__localDbHandlePromise.then((h: LocalDatabaseHandle) => h.prisma);
}

function createUnconfiguredPrisma(): PrismaClient {
  const errorMessage =
    "DATABASE_URL is not set. Refusing to start without a database in production.";
  const rejector = () => Promise.reject(new Error(errorMessage));

  return new Proxy({} as PrismaClient, {
    get(_target, prop) {
      if (prop === "then") return undefined;

      if (typeof prop === "string" && prop.startsWith("$")) {
        return rejector;
      }

      return new Proxy(
        {},
        {
          get(_delTarget, methodProp) {
            if (methodProp === "then") return undefined;
            return rejector;
          },
        }
      );
    },
  });
}

/**
 * Build a lazy, guarded Prisma client proxy. Every property access is cached
 * in `delegateCache` so repeated `prisma.<model>.<method>` lookups allocate
 * zero new proxies or closures; the underlying client is resolved on every
 * call (no sticky state).
 */
function createGuardedPrisma(
  getClient: () => Promise<PrismaClient> | PrismaClient
): PrismaClient {
  const delegateCache = new Map<PropertyKey, unknown>();

  return new Proxy({} as PrismaClient, {
    get(_target, prop) {
      if (prop === "then") return undefined;

      if (delegateCache.has(prop)) {
        return delegateCache.get(prop);
      }

      let value: unknown;
      if (prop === "$transaction") {
        value = async (arg: unknown, options?: unknown) => {
          rejectBatchTransaction(arg);
          const client = await getClient();
          return (client.$transaction as unknown as (
            fn: unknown,
            opt?: unknown
          ) => Promise<unknown>)(arg, options);
        };
      } else if (
        prop === "$queryRaw" ||
        prop === "$executeRaw" ||
        prop === "$connect" ||
        prop === "$disconnect"
      ) {
        value = async (...args: unknown[]) => {
          const client = await getClient();
          const fn = Reflect.get(client, prop) as (
            ...a: unknown[]
          ) => Promise<unknown>;
          return await fn.apply(client, args);
        };
      } else {
        // Model delegate: cache the nested proxy and each method wrapper.
        const methodCache = new Map<PropertyKey, unknown>();
        value = new Proxy({}, {
          get(_delTarget, methodProp) {
            if (methodProp === "then") return undefined;

            if (methodCache.has(methodProp)) {
              return methodCache.get(methodProp);
            }

            const wrapper = async (...args: unknown[]) => {
              const client = await getClient();
              const del = Reflect.get(client, prop) as object;
              const fn = Reflect.get(del, methodProp) as (
                ...a: unknown[]
              ) => Promise<unknown>;
              return await fn.apply(del, args);
            };
            methodCache.set(methodProp, wrapper);
            return wrapper;
          },
        });
      }

      delegateCache.set(prop, value);
      return value;
    },
  });
}

export function createPrismaClient(options?: DatabaseModeOptions): PrismaClient {
  const mode = resolveDatabaseMode(
    options ?? {
      localMode: process.env.TITLEIX_LOCAL_MODE,
      databaseUrl: process.env.DATABASE_URL,
      nodeEnv: process.env.NODE_ENV,
    }
  );

  switch (mode) {
    case "embedded-disk":
      return createGuardedPrisma(() => getEmbeddedPrisma(false));
    case "embedded-memory":
      return createGuardedPrisma(() => getEmbeddedPrisma(true));
    case "postgres": {
      const realClient = new PrismaClient();
      return createGuardedPrisma(() => realClient);
    }
    case "unconfigured":
      return createUnconfiguredPrisma();
  }
}

export const prisma = globalThis.prisma ?? createPrismaClient();

if (process.env.NODE_ENV !== "production") globalThis.prisma = prisma;
