import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/prisma.js";
import { receiveSaleable, seedSalesReferenceData } from "./salesHelpers.js";
import { createDraftOrder, confirmOrder } from "../src/modules/sales/salesOrderService.js";
import { lockExchangeRate } from "../src/modules/finance/currencyService.js";
import { getAccountBalance } from "../src/modules/finance/ledgerService.js";
import { acceptFleekOrder, dispatchFleekOrder, recordQcResult, recordFleekPayout } from "../src/modules/sales/fleekFlowService.js";

afterAll(async () => {
  await prisma.$disconnect();
});

async function gbpCurrency() {
  return prisma.currency.upsert({ where: { code: "GBP" }, update: {}, create: { code: "GBP", symbol: "£" } });
}

async function fleekChannel() {
  const existing = await prisma.salesChannel.findFirst({ where: { code: "fleek-payout-validation" } });
  if (existing) return existing;
  return prisma.salesChannel.create({
    data: { code: "fleek-payout-validation", label: "Fleek (test)", flowType: "fleek", refundWindowDays: 30 },
  });
}

/**
 * docs/07-fleek-flow-fixes.md Fix 5: builds an order that's fully kept at
 * QC and sitting at "awaiting_payout" — £100 value, 10% commission (£10),
 * so the expected order_settlement amount is £90.
 */
async function setupAwaitingPayoutOrder() {
  const { bin, currency: pkr, gradeByCode, user, customer } = await seedSalesReferenceData();
  const channel = await fleekChannel();
  const gbp = await gbpCurrency();
  const gradeA = gradeByCode.get("A")!;
  const rate = await lockExchangeRate({ fromCurrencyId: gbp.id, toCurrencyId: pkr.id, rate: 375, source: `test-${randomUUID()}` });
  const product = (await seedSalesReferenceData()).product;
  await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeA.id, unitPrice: 100, quantity: 5, actorUserId: user.id });

  const order = await createDraftOrder({
    channelId: channel.id,
    customerId: customer.id,
    currencyId: gbp.id,
    exchangeRateSnapshotId: rate.id,
    commissionType: "percentage",
    commissionValue: 10,
    actorUserId: user.id,
    actorHasPriceOverride: false,
    lines: [{ productId: product.id, quantity: 5, unitPrice: 20 }],
  });
  await confirmOrder(order.id);
  await acceptFleekOrder(order.id, user.id);
  await dispatchFleekOrder(order.id, user.id);
  const line = (await prisma.salesOrderLine.findMany({ where: { orderId: order.id } }))[0]!;
  await recordQcResult(order.id, [{ orderLineId: line.id, keptQty: 5 }], user.id);

  const receivingAccount = await prisma.account.create({ data: { label: `Payoneer-${randomUUID()}`, currencyId: gbp.id, kind: "bank" } });
  return { order, user, gbp, pkr, receivingAccount };
}

describe("Fleek flow: payout amount and rate validation (Fix 5)", () => {
  it("a settlement equal to the expected amount posts no difference", async () => {
    const { order, user, receivingAccount } = await setupAwaitingPayoutOrder();
    await recordFleekPayout(
      { payoutDate: new Date(), amountGbp: 90, receivingAccountId: receivingAccount.id, lines: [{ orderId: order.id, type: "order_settlement", amountGbp: 90 }] },
      user.id,
    );
    const line = await prisma.fleekPayoutLine.findFirstOrThrow({ where: { orderId: order.id, type: "order_settlement" } });
    expect(line.expectedAmountGbp?.toNumber()).toBe(90);
    expect(line.differenceGbp?.toNumber() ?? 0).toBe(0);
  });

  it("a settlement £10 lower with a reason posts the gap to MARKETPLACE_FEES and FLEEK_RECEIVABLE nets to zero", async () => {
    const marketplaceFees = await prisma.account.findFirstOrThrow({ where: { code: "MARKETPLACE_FEES" } });
    const fleekReceivable = await prisma.account.findFirstOrThrow({ where: { code: "FLEEK_RECEIVABLE" } });
    const receivableBefore = await getAccountBalance(fleekReceivable.id);

    const { order, user, receivingAccount } = await setupAwaitingPayoutOrder();
    const feesBefore = await getAccountBalance(marketplaceFees.id);

    await recordFleekPayout(
      {
        payoutDate: new Date(),
        amountGbp: 80,
        receivingAccountId: receivingAccount.id,
        lines: [{ orderId: order.id, type: "order_settlement", amountGbp: 80, differenceReason: "Fleek shorted us £10" }],
      },
      user.id,
    );

    expect((await getAccountBalance(marketplaceFees.id)).minus(feesBefore).toNumber()).toBe(10 * 375);
    expect((await getAccountBalance(fleekReceivable.id)).minus(receivableBefore).toNumber()).toBe(0);

    const line = await prisma.fleekPayoutLine.findFirstOrThrow({ where: { orderId: order.id, type: "order_settlement" } });
    expect(line.expectedAmountGbp?.toNumber()).toBe(90);
    expect(line.differenceGbp?.toNumber()).toBe(-10);
    expect(line.differenceReason).toBe("Fleek shorted us £10");
  });

  it("a different amount with no reason is rejected", async () => {
    const { order, user, receivingAccount } = await setupAwaitingPayoutOrder();
    await expect(
      recordFleekPayout(
        { payoutDate: new Date(), amountGbp: 80, receivingAccountId: receivingAccount.id, lines: [{ orderId: order.id, type: "order_settlement", amountGbp: 80 }] },
        user.id,
      ),
    ).rejects.toThrow(/differenceReason/);
  });

  it("a payout dated 5 days ago uses that day's rate, not today's", async () => {
    const { order, user, receivingAccount, gbp, pkr } = await setupAwaitingPayoutOrder();
    const fiveDaysAgo = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
    const oldSnapshot = await prisma.exchangeRateSnapshot.create({
      data: { fromCurrencyId: gbp.id, toCurrencyId: pkr.id, rate: 300, source: "test-old-rate", capturedAt: fiveDaysAgo },
    });
    // A newer snapshot also exists (created by setupAwaitingPayoutOrder's lockExchangeRate call and by the daily refresh elsewhere) — it must NOT be picked for a payout dated 5 days ago.

    const payout = await recordFleekPayout(
      { payoutDate: fiveDaysAgo, amountGbp: 90, receivingAccountId: receivingAccount.id, lines: [{ orderId: order.id, type: "order_settlement", amountGbp: 90 }] },
      user.id,
    );
    expect(payout.exchangeRateSnapshotId).toBe(oldSnapshot.id);
  });

  it("a PKR receiving account is rejected", async () => {
    const { order, user, pkr } = await setupAwaitingPayoutOrder();
    const pkrAccount = await prisma.account.create({ data: { label: `PKR-${randomUUID()}`, currencyId: pkr.id, kind: "bank" } });
    await expect(
      recordFleekPayout(
        { payoutDate: new Date(), amountGbp: 90, receivingAccountId: pkrAccount.id, lines: [{ orderId: order.id, type: "order_settlement", amountGbp: 90 }] },
        user.id,
      ),
    ).rejects.toThrow(/GBP/);
  });
});
