/**
 * Monthly upstream API call budget (`ApiQuotaLedger`), keyed by source and
 * UTC month (`YYYY-MM`).
 */
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";

export class QuotaExceededError extends Error {
  readonly source: string;
  readonly periodKey: string;
  readonly usedCount: number;
  readonly limitCount: number;

  constructor(source: string, periodKey: string, usedCount: number, limitCount: number) {
    super(
      `Monthly API quota for ${source} exhausted for ${periodKey} (${usedCount}/${limitCount})`
    );
    this.name = "QuotaExceededError";
    this.source = source;
    this.periodKey = periodKey;
    this.usedCount = usedCount;
    this.limitCount = limitCount;
  }
}

export function isQuotaExceededError(value: unknown): value is QuotaExceededError {
  return value instanceof QuotaExceededError;
}

/** `YYYY-MM` in UTC. */
export function currentPeriodKey(now: Date = new Date()): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

export interface QuotaConsumption {
  source: string;
  periodKey: string;
  usedCount: number;
  limitCount: number;
  remaining: number;
}

/** Prisma unique-constraint violation (`P2002`). */
function isUniqueConstraintRace(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

/**
 * Atomically reserve `cost` calls against this month's budget for `source`.
 *
 * Inside one interactive transaction: the ledger row is upserted (and its
 * limit refreshed to `limitCount`), then incremented with a conditional
 * `updateMany` (`usedCount <= limit - cost`), which Postgres applies under a
 * row lock, so concurrent callers can never push the count past the limit.
 *
 * @throws QuotaExceededError when the reservation would exceed the limit.
 */
export async function consumeApiQuota(
  source: string,
  limitCount: number,
  cost = 1,
  options: { now?: Date } = {}
): Promise<QuotaConsumption> {
  if (!source.trim()) throw new Error("consumeApiQuota: source is required");
  if (!Number.isInteger(limitCount) || limitCount < 0) {
    throw new Error("consumeApiQuota: limitCount must be a non-negative integer");
  }
  if (!Number.isInteger(cost) || cost < 1) {
    throw new Error("consumeApiQuota: cost must be a positive integer");
  }
  const periodKey = currentPeriodKey(options.now);

  // Two concurrent requests can race to initialize a brand-new month's
  // ledger row; the upsert's create path then fails for the loser with a
  // unique-constraint violation (`P2002`). Retry the whole transaction once:
  // by then the winner's row is committed and the upsert takes its update
  // path. (When the driver already uses an atomic INSERT ... ON CONFLICT the
  // first attempt never throws and the retry never runs.)
  let attempt = 0;
  for (;;) {
    try {
      return await prisma.$transaction(async (tx) => {
        const row = await tx.apiQuotaLedger.upsert({
          where: { source_periodKey: { source, periodKey } },
          create: { source, periodKey, usedCount: 0, limitCount },
          update: { limitCount },
          select: { usedCount: true },
        });

        const updated = await tx.apiQuotaLedger.updateMany({
          where: { source, periodKey, usedCount: { lte: limitCount - cost } },
          data: { usedCount: { increment: cost } },
        });
        if (updated.count === 0) {
          throw new QuotaExceededError(source, periodKey, row.usedCount, limitCount);
        }

        const after = await tx.apiQuotaLedger.findUnique({
          where: { source_periodKey: { source, periodKey } },
          select: { usedCount: true },
        });
        const usedCount = after?.usedCount ?? row.usedCount + cost;
        return {
          source,
          periodKey,
          usedCount,
          limitCount,
          remaining: Math.max(0, limitCount - usedCount),
        };
      });
    } catch (error) {
      if (attempt === 0 && isUniqueConstraintRace(error)) {
        attempt = 1;
        continue;
      }
      throw error;
    }
  }
}
