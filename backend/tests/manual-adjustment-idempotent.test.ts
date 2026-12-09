import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/prisma.js";
import { seedReferenceData } from "./helpers.js";
import { postManualAdjustment } from "../src/modules/admin/deletionService.js";
import { getAccountBalance } from "../src/modules/finance/ledgerService.js";

afterAll(async () => {
  await prisma.$disconnect();
});

describe("postManualAdjustment's idempotency key (no longer derived from Date.now())", () => {
  it("rejects a retried submission that reuses the same idempotency key", async () => {
    const { currency } = await seedReferenceData();
    const a = await prisma.account.create({ data: { label: `Retry-A-${randomUUID()}`, currencyId: currency.id, kind: "bank" } });
    const b = await prisma.account.create({ data: { label: `Retry-B-${randomUUID()}`, currencyId: currency.id, kind: "bank" } });
    const user = await prisma.user.create({ data: { name: "Adjuster", email: `adj-${randomUUID()}@example.com`, passwordHash: "x" } });
    const key = randomUUID();

    await postManualAdjustment({
      accountId: a.id,
      counterAccountId: b.id,
      direction: "debit",
      amount: 200,
      currencyId: currency.id,
      reason: "First submission",
      actorUserId: user.id,
      idempotencyKey: key,
    });

    // Simulates a double-click or a retry-after-network-error resending the same form submission.
    await expect(
      postManualAdjustment({
        accountId: a.id,
        counterAccountId: b.id,
        direction: "debit",
        amount: 200,
        currencyId: currency.id,
        reason: "First submission",
        actorUserId: user.id,
        idempotencyKey: key,
      }),
    ).rejects.toThrow(/already been posted/);

    // Only the one, original posting should have taken effect.
    expect((await getAccountBalance(a.id)).toNumber()).toBe(200);
  });

  it("two different keys both post independently", async () => {
    const { currency } = await seedReferenceData();
    const a = await prisma.account.create({ data: { label: `Distinct-A-${randomUUID()}`, currencyId: currency.id, kind: "bank" } });
    const b = await prisma.account.create({ data: { label: `Distinct-B-${randomUUID()}`, currencyId: currency.id, kind: "bank" } });
    const user = await prisma.user.create({ data: { name: "Adjuster", email: `adj-${randomUUID()}@example.com`, passwordHash: "x" } });

    await postManualAdjustment({
      accountId: a.id,
      counterAccountId: b.id,
      direction: "debit",
      amount: 100,
      currencyId: currency.id,
      reason: "First",
      actorUserId: user.id,
      idempotencyKey: randomUUID(),
    });
    await postManualAdjustment({
      accountId: a.id,
      counterAccountId: b.id,
      direction: "debit",
      amount: 100,
      currencyId: currency.id,
      reason: "Second, a genuinely separate correction",
      actorUserId: user.id,
      idempotencyKey: randomUUID(),
    });

    expect((await getAccountBalance(a.id)).toNumber()).toBe(200);
  });
});
