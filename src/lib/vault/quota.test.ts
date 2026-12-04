import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { ledger, transaction } = vi.hoisted(() => ({
  ledger: new Map<string, { usedCount: number; limitCount: number }>(),
  transaction: vi.fn(),
}));

vi.mock("@/lib/db", () => {
  const key = (s: string, p: string) => `${s}|${p}`;
  const tx = {
    apiQuotaLedger: {
      upsert: vi.fn(async ({ where, create, update }) => {
        const k = key(where.source_periodKey.source, where.source_periodKey.periodKey);
        const row = ledger.get(k);
        if (!row) {
          ledger.set(k, { usedCount: create.usedCount, limitCount: create.limitCount });
        } else {
          row.limitCount = update.limitCount;
        }
        return { usedCount: ledger.get(k)!.usedCount };
      }),
      updateMany: vi.fn(async ({ where, data }) => {
        const row = ledger.get(key(where.source, where.periodKey));
        if (!row || row.usedCount > where.usedCount.lte) return { count: 0 };
        row.usedCount += data.usedCount.increment;
        return { count: 1 };
      }),
      findUnique: vi.fn(async ({ where }) => {
        const row = ledger.get(key(where.source_periodKey.source, where.source_periodKey.periodKey));
        return row ? { usedCount: row.usedCount } : null;
      }),
    },
  };
  return {
    prisma: { $transaction: transaction.mockImplementation(async (fn: (t: typeof tx) => unknown) => fn(tx)) },
  };
});

import { QuotaExceededError, consumeApiQuota, currentPeriodKey } from "./quota";

beforeEach(() => ledger.clear());

const NOW = new Date("2026-12-31T23:59:59Z");

describe("currentPeriodKey", () => {
  it("uses the UTC month", () => {
    expect(currentPeriodKey(new Date("2026-03-01T00:30:00+05:00"))).toBe("2026-02");
    expect(currentPeriodKey(NOW)).toBe("2026-12");
  });
});

describe("consumeApiQuota", () => {
  it("increments the current month's ledger", async () => {
    const r1 = await consumeApiQuota("legiscan", 3, 1, { now: NOW });
    const r2 = await consumeApiQuota("legiscan", 3, 1, { now: NOW });
    expect(r1).toMatchObject({ periodKey: "2026-12", usedCount: 1, remaining: 2 });
    expect(r2).toMatchObject({ usedCount: 2, remaining: 1 });
  });

  it("throws QuotaExceededError once the limit would be exceeded", async () => {
    await consumeApiQuota("legiscan", 2, 2, { now: NOW });
    const err = await consumeApiQuota("legiscan", 2, 1, { now: NOW }).catch((e) => e);
    expect(err).toBeInstanceOf(QuotaExceededError);
    expect(err).toMatchObject({ source: "legiscan", periodKey: "2026-12", limitCount: 2 });
    expect(ledger.get("legiscan|2026-12")!.usedCount).toBe(2);
  });

  it("honours a multi-unit cost atomically", async () => {
    await consumeApiQuota("x", 5, 4, { now: NOW });
    await expect(consumeApiQuota("x", 5, 2, { now: NOW })).rejects.toBeInstanceOf(
      QuotaExceededError
    );
    await expect(consumeApiQuota("x", 5, 1, { now: NOW })).resolves.toMatchObject({
      usedCount: 5,
      remaining: 0,
    });
  });

  it("keeps separate months and sources", async () => {
    await consumeApiQuota("legiscan", 1, 1, { now: NOW });
    await expect(
      consumeApiQuota("legiscan", 1, 1, { now: new Date("2027-01-01T00:00:00Z") })
    ).resolves.toMatchObject({ periodKey: "2027-01", usedCount: 1 });
    await expect(consumeApiQuota("congress", 1, 1, { now: NOW })).resolves.toMatchObject({
      usedCount: 1,
    });
  });

  it("validates its arguments", async () => {
    await expect(consumeApiQuota("", 1)).rejects.toThrow(/source/);
    await expect(consumeApiQuota("a", -1)).rejects.toThrow(/limitCount/);
    await expect(consumeApiQuota("a", 1, 0)).rejects.toThrow(/cost/);
  });

  it("recovers from a P2002 create race on a brand-new month row", async () => {
    // Two concurrent requests initialize the same new (source, periodKey)
    // row; the loser's upsert-create fails with a unique-constraint violation.
    // Simulate the winner having committed its row, then fail attempt 1.
    const race = new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
      code: "P2002",
      clientVersion: "6.0.0",
    });
    transaction.mockRejectedValueOnce(race);
    ledger.set("legiscan|2026-12", { usedCount: 0, limitCount: 10 });
    await expect(consumeApiQuota("legiscan", 10, 1, { now: NOW })).resolves.toMatchObject({
      usedCount: 1,
      remaining: 9,
    });
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  it("retries at most once: a second P2002 surfaces", async () => {
    const race = new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
      code: "P2002",
      clientVersion: "6.0.0",
    });
    transaction.mockRejectedValueOnce(race).mockRejectedValueOnce(race);
    await expect(consumeApiQuota("legiscan", 10, 1, { now: NOW })).rejects.toBe(race);
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  it("does not retry other database errors", async () => {
    const boom = new Prisma.PrismaClientKnownRequestError("Record to update not found", {
      code: "P2025",
      clientVersion: "6.0.0",
    });
    transaction.mockRejectedValueOnce(boom);
    await expect(consumeApiQuota("legiscan", 10, 1, { now: NOW })).rejects.toBe(boom);
    expect(transaction).toHaveBeenCalledTimes(1);
  });
});
