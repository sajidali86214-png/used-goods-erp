import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/prisma.js";
import { receiveSaleable, seedSalesReferenceData } from "./salesHelpers.js";
import { createDraftOrder, confirmOrder } from "../src/modules/sales/salesOrderService.js";
import { lockExchangeRate } from "../src/modules/finance/currencyService.js";
import {
  acceptFleekOrder,
  dispatchFleekOrder,
  recordQcResult,
  recordFleekPayout,
  markDelivered,
  listNeedsAttention,
} from "../src/modules/sales/fleekFlowService.js";

afterAll(async () => {
  await prisma.$disconnect();
});

async function gbpCurrency() {
  return prisma.currency.upsert({ where: { code: "GBP" }, update: {}, create: { code: "GBP", symbol: "£" } });
}

async function fleekChannel() {
  const existing = await prisma.salesChannel.findFirst({ where: { code: "fleek-needs-attention" } });
  if (existing) return existing;
  return prisma.salesChannel.create({
    data: { code: "fleek-needs-attention", label: "Fleek (test)", flowType: "fleek", refundWindowDays: 30 },
  });
}

async function setLimit(key: string, value: number) {
  await prisma.appSetting.upsert({
    where: { key: `fleek_needs_attention_${key}` },
    update: { value: String(value) },
    create: { key: `fleek_needs_attention_${key}`, value: String(value) },
  });
}

/**
 * docs/07-fleek-flow-fixes.md Fix 6: each rule must be checked against the
 * order whatever its stage, not just dispatched/awaiting_payout — so most
 * of these tests push the order all the way to "delivered" before
 * asserting the flag still shows.
 */
describe("Fleek flow: Needs attention checks every stage, not just dispatched/awaiting_payout (Fix 6)", () => {
  it("rule 1 — QC overdue: flags a dispatched order past the QC day limit", async () => {
    await setLimit("qc_days", 0);
    const { bin, currency: pkr, gradeByCode, user, customer } = await seedSalesReferenceData();
    const channel = await fleekChannel();
    const gbp = await gbpCurrency();
    const gradeA = gradeByCode.get("A")!;
    const rate = await lockExchangeRate({ fromCurrencyId: gbp.id, toCurrencyId: pkr.id, rate: 375, source: `test-${randomUUID()}` });
    const product = (await seedSalesReferenceData()).product;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeA.id, unitPrice: 100, quantity: 3, actorUserId: user.id });

    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: gbp.id,
      exchangeRateSnapshotId: rate.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 3, unitPrice: 20 }],
    });
    await confirmOrder(order.id);
    await acceptFleekOrder(order.id, user.id);
    await dispatchFleekOrder(order.id, user.id);

    const flagged = await listNeedsAttention();
    expect(flagged.some((f) => f.orderId === order.id && f.reason.includes("no QC result"))).toBe(true);
  });

  it("rule 2 — payout overdue: flags an awaiting_payout order past the payout day limit", async () => {
    await setLimit("payout_days", 0);
    const { bin, currency: pkr, gradeByCode, user, customer } = await seedSalesReferenceData();
    const channel = await fleekChannel();
    const gbp = await gbpCurrency();
    const gradeA = gradeByCode.get("A")!;
    const rate = await lockExchangeRate({ fromCurrencyId: gbp.id, toCurrencyId: pkr.id, rate: 375, source: `test-${randomUUID()}` });
    const product = (await seedSalesReferenceData()).product;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeA.id, unitPrice: 100, quantity: 3, actorUserId: user.id });

    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: gbp.id,
      exchangeRateSnapshotId: rate.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 3, unitPrice: 20 }],
    });
    await confirmOrder(order.id);
    await acceptFleekOrder(order.id, user.id);
    await dispatchFleekOrder(order.id, user.id);
    const line = (await prisma.salesOrderLine.findMany({ where: { orderId: order.id } }))[0]!;
    await recordQcResult(order.id, [{ orderLineId: line.id, keptQty: 3 }], user.id);

    const flagged = await listNeedsAttention();
    expect(flagged.some((f) => f.orderId === order.id && f.reason.includes("awaiting payout"))).toBe(true);
  });

  it("rule 3 — returning pieces overdue: still flags a QC rejection's outstanding batch after the order reaches delivered", async () => {
    await setLimit("return_days", 0);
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
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 5, unitPrice: 20 }],
    });
    await confirmOrder(order.id);
    await acceptFleekOrder(order.id, user.id);
    await dispatchFleekOrder(order.id, user.id);
    const line = (await prisma.salesOrderLine.findMany({ where: { orderId: order.id } }))[0]!;
    await recordQcResult(order.id, [{ orderLineId: line.id, keptQty: 3 }], user.id); // 2 pieces rejected -> a FleekReturnBatch, never received back

    const receivingAccount = await prisma.account.create({ data: { label: `Payoneer-${randomUUID()}`, currencyId: gbp.id, kind: "bank" } });
    const orderAfterQc = await prisma.salesOrder.findUniqueOrThrow({ where: { id: order.id } });
    await recordFleekPayout(
      {
        payoutDate: new Date(),
        amountGbp: Number(orderAfterQc.commissionAmountLocked ? 60 - Number(orderAfterQc.commissionAmountLocked) : 60),
        receivingAccountId: receivingAccount.id,
        lines: [{ orderId: order.id, type: "order_settlement", amountGbp: 60 - Number(orderAfterQc.commissionAmountLocked ?? 0) }],
      },
      user.id,
    );
    await markDelivered(order.id, new Date(), user.id);

    const flagged = await listNeedsAttention();
    expect(flagged.some((f) => f.orderId === order.id && f.reason.includes("returning pieces"))).toBe(true);
  });

  it("rule 4 — shipping over estimate: still flags a delivered order, until marked Seen", async () => {
    const { bin, currency: pkr, gradeByCode, user, customer } = await seedSalesReferenceData();
    const channel = await fleekChannel();
    const gbp = await gbpCurrency();
    const gradeA = gradeByCode.get("A")!;
    const rate = await lockExchangeRate({ fromCurrencyId: gbp.id, toCurrencyId: pkr.id, rate: 375, source: `test-${randomUUID()}` });
    const product = (await seedSalesReferenceData()).product;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeA.id, unitPrice: 100, quantity: 3, actorUserId: user.id });

    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: gbp.id,
      exchangeRateSnapshotId: rate.id,
      bundleType: "custom",
      estimatedShipping: 10,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 3, unitPrice: 20 }],
    });
    await confirmOrder(order.id);
    await acceptFleekOrder(order.id, user.id);
    await dispatchFleekOrder(order.id, user.id);
    const line = (await prisma.salesOrderLine.findMany({ where: { orderId: order.id } }))[0]!;
    await recordQcResult(order.id, [{ orderLineId: line.id, keptQty: 3 }], user.id);

    const receivingAccount = await prisma.account.create({ data: { label: `Payoneer-${randomUUID()}`, currencyId: gbp.id, kind: "bank" } });
    const orderAfterQc = await prisma.salesOrder.findUniqueOrThrow({ where: { id: order.id } });
    const settlement = 60 - Number(orderAfterQc.commissionAmountLocked ?? 0);
    await recordFleekPayout(
      {
        payoutDate: new Date(),
        amountGbp: settlement - 15, // 15 actual shipping vs 10 estimated -> 50% over
        receivingAccountId: receivingAccount.id,
        lines: [
          { orderId: order.id, type: "order_settlement", amountGbp: settlement },
          { orderId: order.id, type: "shipping", amountGbp: -15 },
        ],
      },
      user.id,
    );
    await markDelivered(order.id, new Date(), user.id);

    const flagged = await listNeedsAttention();
    expect(flagged.some((f) => f.orderId === order.id && f.reason.includes("shipping"))).toBe(true);

    const api = await import("../src/modules/sales/fleekFlowService.js");
    await api.markShippingReviewed(order.id);
    const flaggedAfterSeen = await listNeedsAttention();
    expect(flaggedAfterSeen.some((f) => f.orderId === order.id && f.reason.includes("shipping"))).toBe(false);
  });

  it("rule 5 — a payout settlement difference: still flags a delivered order, until marked Seen", async () => {
    const { bin, currency: pkr, gradeByCode, user, customer } = await seedSalesReferenceData();
    const channel = await fleekChannel();
    const gbp = await gbpCurrency();
    const gradeA = gradeByCode.get("A")!;
    const rate = await lockExchangeRate({ fromCurrencyId: gbp.id, toCurrencyId: pkr.id, rate: 375, source: `test-${randomUUID()}` });
    const product = (await seedSalesReferenceData()).product;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeA.id, unitPrice: 100, quantity: 3, actorUserId: user.id });

    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: gbp.id,
      exchangeRateSnapshotId: rate.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 3, unitPrice: 20 }],
    });
    await confirmOrder(order.id);
    await acceptFleekOrder(order.id, user.id);
    await dispatchFleekOrder(order.id, user.id);
    const line = (await prisma.salesOrderLine.findMany({ where: { orderId: order.id } }))[0]!;
    await recordQcResult(order.id, [{ orderLineId: line.id, keptQty: 3 }], user.id);

    const receivingAccount = await prisma.account.create({ data: { label: `Payoneer-${randomUUID()}`, currencyId: gbp.id, kind: "bank" } });
    await recordFleekPayout(
      {
        payoutDate: new Date(),
        amountGbp: 50,
        receivingAccountId: receivingAccount.id,
        lines: [{ orderId: order.id, type: "order_settlement", amountGbp: 50, differenceReason: "Fleek paid a round number" }],
      },
      user.id,
    );
    await markDelivered(order.id, new Date(), user.id);

    const flagged = await listNeedsAttention();
    expect(flagged.some((f) => f.orderId === order.id && f.reason.includes("payout settlement differed"))).toBe(true);

    const payoutLine = await prisma.fleekPayoutLine.findFirstOrThrow({ where: { orderId: order.id, type: "order_settlement" } });
    const api = await import("../src/modules/sales/fleekFlowService.js");
    await api.markPayoutDifferenceSeen(payoutLine.id);
    const flaggedAfterSeen = await listNeedsAttention();
    expect(flaggedAfterSeen.some((f) => f.orderId === order.id && f.reason.includes("payout settlement differed"))).toBe(false);
  });

  it("rule 6 — old order: flags any legacy order regardless of stage", async () => {
    const { bin, currency: pkr, gradeByCode, user, customer } = await seedSalesReferenceData();
    const channel = await fleekChannel();
    const gbp = await gbpCurrency();
    const gradeA = gradeByCode.get("A")!;
    const rate = await lockExchangeRate({ fromCurrencyId: gbp.id, toCurrencyId: pkr.id, rate: 375, source: `test-${randomUUID()}` });
    const product = (await seedSalesReferenceData()).product;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeA.id, unitPrice: 100, quantity: 1, actorUserId: user.id });
    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: gbp.id,
      exchangeRateSnapshotId: rate.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 1, unitPrice: 20 }],
    });
    await prisma.salesOrder.update({ where: { id: order.id }, data: { legacy: true } });

    const flagged = await listNeedsAttention();
    expect(flagged.some((f) => f.orderId === order.id && f.reason === "Check this old order")).toBe(true);
  });
});
