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
  closeFleekOrder,
  receiveReturnedPieces,
} from "../src/modules/sales/fleekFlowService.js";

afterAll(async () => {
  await prisma.$disconnect();
});

async function gbpCurrency() {
  return prisma.currency.upsert({ where: { code: "GBP" }, update: {}, create: { code: "GBP", symbol: "£" } });
}

async function fleekChannel(refundWindowDays = 30) {
  const existing = await prisma.salesChannel.findFirst({ where: { code: "fleek-close-single-order" } });
  if (existing) return existing;
  return prisma.salesChannel.create({
    data: { code: "fleek-close-single-order", label: "Fleek (test)", flowType: "fleek", refundWindowDays },
  });
}

async function deliveredOrder(quantity: number, longAgo = true) {
  const { bin, currency: pkr, gradeByCode, user, customer } = await seedSalesReferenceData();
  const channel = await fleekChannel();
  const gbp = await gbpCurrency();
  const gradeA = gradeByCode.get("A")!;
  const rate = await lockExchangeRate({ fromCurrencyId: gbp.id, toCurrencyId: pkr.id, rate: 375, source: `test-${randomUUID()}` });
  const product = (await seedSalesReferenceData()).product;
  await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeA.id, unitPrice: 100, quantity, actorUserId: user.id });

  const order = await createDraftOrder({
    channelId: channel.id,
    customerId: customer.id,
    currencyId: gbp.id,
    exchangeRateSnapshotId: rate.id,
    actorUserId: user.id,
    actorHasPriceOverride: false,
    lines: [{ productId: product.id, quantity, unitPrice: 20 }],
  });
  await confirmOrder(order.id);
  await acceptFleekOrder(order.id, user.id);
  await dispatchFleekOrder(order.id, user.id);
  const line = (await prisma.salesOrderLine.findMany({ where: { orderId: order.id } }))[0]!;
  await recordQcResult(order.id, [{ orderLineId: line.id, keptQty: quantity }], user.id);
  const receivingAccount = await prisma.account.create({ data: { label: `Payoneer-${randomUUID()}`, currencyId: gbp.id, kind: "bank" } });
  await recordFleekPayout(
    { payoutDate: new Date(), amountGbp: 20 * quantity, receivingAccountId: receivingAccount.id, lines: [{ orderId: order.id, type: "order_settlement", amountGbp: 20 * quantity }] },
    user.id,
  );
  const deliveredAt = longAgo ? new Date(Date.now() - 40 * 24 * 60 * 60 * 1000) : new Date();
  await markDelivered(order.id, deliveredAt, user.id);
  return { order, user, line };
}

describe("closeFleekOrder — single-order close (docs/07-fleek-flow-fixes.md S1)", () => {
  it("closes only the targeted order, leaving another eligible order untouched", async () => {
    const a = await deliveredOrder(1);
    const b = await deliveredOrder(1);

    const result = await closeFleekOrder(a.order.id, a.user.id);
    expect(result.closed).toBe(true);

    const closedA = await prisma.salesOrder.findUniqueOrThrow({ where: { id: a.order.id } });
    expect(closedA.stage).toBe("closed");
    const stillOpenB = await prisma.salesOrder.findUniqueOrThrow({ where: { id: b.order.id } });
    expect(stillOpenB.stage).toBe("delivered");
  });

  it("refuses to close before the refund window ends, but a manager-supplied reason overrides it", async () => {
    const { order, user } = await deliveredOrder(1, /* longAgo */ false);

    await expect(closeFleekOrder(order.id, user.id)).rejects.toThrow(/refund window/);

    const result = await closeFleekOrder(order.id, user.id, "owner approved an early close");
    expect(result.closed).toBe(true);
    const closed = await prisma.salesOrder.findUniqueOrThrow({ where: { id: order.id } });
    expect(closed.stage).toBe("closed");
    const auditEvent = await prisma.auditEvent.findFirstOrThrow({ where: { entityId: order.id, action: "fleek_manual_close_early" } });
    expect(auditEvent.reason).toBe("owner approved an early close");
  });

  it("stays blocked while a FleekReturnBatch is still outstanding, and closes once it's fully received", async () => {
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
    // Partial reject: 2 kept, 1 rejected -> a FleekReturnBatch for the 1
    // rejected piece, while the order still proceeds towards delivered.
    await recordQcResult(order.id, [{ orderLineId: line.id, keptQty: 2 }], user.id);
    const receivingAccount = await prisma.account.create({ data: { label: `Payoneer-${randomUUID()}`, currencyId: gbp.id, kind: "bank" } });
    await recordFleekPayout(
      { payoutDate: new Date(), amountGbp: 40, receivingAccountId: receivingAccount.id, lines: [{ orderId: order.id, type: "order_settlement", amountGbp: 40 }] },
      user.id,
    );
    const longAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    await markDelivered(order.id, longAgo, user.id);

    await expect(closeFleekOrder(order.id, user.id)).rejects.toThrow(/still being returned/);

    const batch = await prisma.fleekReturnBatch.findFirstOrThrow({ where: { orderId: order.id } });
    await receiveReturnedPieces(order.id, [{ orderLineId: batch.orderLineId, grades: [{ gradeId: gradeA.id, binId: bin.id, qty: 1 }] }], user.id);

    const result = await closeFleekOrder(order.id, user.id);
    expect(result.closed).toBe(true);
  });
});
