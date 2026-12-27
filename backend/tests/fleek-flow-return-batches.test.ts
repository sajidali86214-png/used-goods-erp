import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/prisma.js";
import { receiveSaleable, seedSalesReferenceData } from "./salesHelpers.js";
import { createDraftOrder, confirmOrder } from "../src/modules/sales/salesOrderService.js";
import { lockExchangeRate } from "../src/modules/finance/currencyService.js";
import { getInventoryValuation } from "../src/modules/reports/reportService.js";
import {
  acceptFleekOrder,
  dispatchFleekOrder,
  recordQcResult,
  receiveReturnedPieces,
  cancelFleekOrder,
} from "../src/modules/sales/fleekFlowService.js";

afterAll(async () => {
  await prisma.$disconnect();
});

async function gbpCurrency() {
  return prisma.currency.upsert({ where: { code: "GBP" }, update: {}, create: { code: "GBP", symbol: "£" } });
}

async function fleekChannel() {
  const existing = await prisma.salesChannel.findFirst({ where: { code: "fleek-return-batches" } });
  if (existing) return existing;
  return prisma.salesChannel.create({
    data: { code: "fleek-return-batches", label: "Fleek (test)", flowType: "fleek", refundWindowDays: 30 },
  });
}

async function placeFleekOrder(params: { quantity: number; productId: string; customerId: string; channelId: string; currencyId: string; exchangeRateSnapshotId: string; userId: string }) {
  const order = await createDraftOrder({
    channelId: params.channelId,
    customerId: params.customerId,
    currencyId: params.currencyId,
    exchangeRateSnapshotId: params.exchangeRateSnapshotId,
    actorUserId: params.userId,
    actorHasPriceOverride: false,
    lines: [{ productId: params.productId, quantity: params.quantity, unitPrice: 20 }],
  });
  await confirmOrder(order.id);
  await acceptFleekOrder(order.id, params.userId);
  await dispatchFleekOrder(order.id, params.userId);
  const line = (await prisma.salesOrderLine.findMany({ where: { orderId: order.id } }))[0]!;
  return { order, line };
}

describe("Fleek flow: FleekReturnBatch (docs/07-fleek-flow-fixes.md Fix 1 & Fix 4)", () => {
  it("receiving on one order never takes another order's pieces, even from the same cost layer", async () => {
    const { bin, currency: pkr, gradeByCode, user, customer } = await seedSalesReferenceData();
    const channel = await fleekChannel();
    const gbp = await gbpCurrency();
    const gradeA = gradeByCode.get("A")!;
    const rate = await lockExchangeRate({ fromCurrencyId: gbp.id, toCurrencyId: pkr.id, rate: 375, source: "test" });
    const product = (await seedSalesReferenceData()).product;
    // One shared cost layer with enough stock for both orders.
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeA.id, unitPrice: 100, quantity: 6, actorUserId: user.id });

    const common = { productId: product.id, customerId: customer.id, channelId: channel.id, currencyId: gbp.id, exchangeRateSnapshotId: rate.id, userId: user.id };
    const a = await placeFleekOrder({ ...common, quantity: 3 });
    const b = await placeFleekOrder({ ...common, quantity: 3 });

    await recordQcResult(a.order.id, [{ orderLineId: a.line.id, keptQty: 0 }], user.id);
    await recordQcResult(b.order.id, [{ orderLineId: b.line.id, keptQty: 0 }], user.id);

    const batchesA = await prisma.fleekReturnBatch.findMany({ where: { orderId: a.order.id } });
    const batchesB = await prisma.fleekReturnBatch.findMany({ where: { orderId: b.order.id } });
    expect(batchesA.reduce((s, x) => s + x.qty.minus(x.receivedQty).toNumber(), 0)).toBe(3);
    expect(batchesB.reduce((s, x) => s + x.qty.minus(x.receivedQty).toNumber(), 0)).toBe(3);

    await receiveReturnedPieces(a.order.id, [{ orderLineId: a.line.id, grades: [{ gradeId: gradeA.id, binId: bin.id, qty: 3 }] }], user.id);

    const batchesAAfter = await prisma.fleekReturnBatch.findMany({ where: { orderId: a.order.id } });
    const batchesBAfter = await prisma.fleekReturnBatch.findMany({ where: { orderId: b.order.id } });
    expect(batchesAAfter.reduce((s, x) => s + x.qty.minus(x.receivedQty).toNumber(), 0)).toBe(0);
    expect(batchesBAfter.reduce((s, x) => s + x.qty.minus(x.receivedQty).toNumber(), 0)).toBe(3); // order B's untouched
  });

  it("receiving 1 then 2 in two separate calls both work, ending with all 3 saleable at original cost", async () => {
    const { bin, currency: pkr, gradeByCode, user, customer } = await seedSalesReferenceData();
    const channel = await fleekChannel();
    const gbp = await gbpCurrency();
    const gradeA = gradeByCode.get("A")!;
    const rate = await lockExchangeRate({ fromCurrencyId: gbp.id, toCurrencyId: pkr.id, rate: 375, source: "test" });
    const product = (await seedSalesReferenceData()).product;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeA.id, unitPrice: 100, quantity: 3, actorUserId: user.id });

    const { order, line } = await placeFleekOrder({ productId: product.id, customerId: customer.id, channelId: channel.id, currencyId: gbp.id, exchangeRateSnapshotId: rate.id, userId: user.id, quantity: 3 });
    await recordQcResult(order.id, [{ orderLineId: line.id, keptQty: 0 }], user.id);

    const before = await getInventoryValuation();

    await receiveReturnedPieces(order.id, [{ orderLineId: line.id, grades: [{ gradeId: gradeA.id, binId: bin.id, qty: 1 }] }], user.id);
    await receiveReturnedPieces(order.id, [{ orderLineId: line.id, grades: [{ gradeId: gradeA.id, binId: bin.id, qty: 2 }] }], user.id);

    const after = await getInventoryValuation();
    expect(after.totalValue.minus(before.totalValue).toNumber()).toBe(0); // grading back never creates/destroys value

    const saleableStates = await prisma.stockState.findMany({ where: { productId: product.id, state: "saleable", gradeId: gradeA.id }, include: { costLayer: true } });
    const totalSaleable = saleableStates.reduce((sum, s) => sum + s.onHandQty.toNumber(), 0);
    expect(totalSaleable).toBe(3);
    expect(saleableStates.every((s) => s.costLayer.unitCost.toNumber() === 100)).toBe(true); // original cost conserved
  });

  it("receiving 2 as grade A and 1 as grade B in one call splits across both grades", async () => {
    const { bin, currency: pkr, gradeByCode, user, customer } = await seedSalesReferenceData();
    const channel = await fleekChannel();
    const gbp = await gbpCurrency();
    const gradeA = gradeByCode.get("A")!;
    const gradeB = gradeByCode.get("B")!;
    const rate = await lockExchangeRate({ fromCurrencyId: gbp.id, toCurrencyId: pkr.id, rate: 375, source: "test" });
    const product = (await seedSalesReferenceData()).product;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeA.id, unitPrice: 100, quantity: 3, actorUserId: user.id });

    const { order, line } = await placeFleekOrder({ productId: product.id, customerId: customer.id, channelId: channel.id, currencyId: gbp.id, exchangeRateSnapshotId: rate.id, userId: user.id, quantity: 3 });
    await recordQcResult(order.id, [{ orderLineId: line.id, keptQty: 0 }], user.id);

    await receiveReturnedPieces(
      order.id,
      [{ orderLineId: line.id, grades: [{ gradeId: gradeA.id, binId: bin.id, qty: 2 }, { gradeId: gradeB.id, binId: bin.id, qty: 1 }] }],
      user.id,
    );

    const gradeAStates = await prisma.stockState.findMany({ where: { productId: product.id, state: "saleable", gradeId: gradeA.id } });
    const gradeBStates = await prisma.stockState.findMany({ where: { productId: product.id, state: "saleable", gradeId: gradeB.id } });
    expect(gradeAStates.reduce((s, x) => s + x.onHandQty.toNumber(), 0)).toBe(2);
    expect(gradeBStates.reduce((s, x) => s + x.onHandQty.toNumber(), 0)).toBe(1);

    const batch = await prisma.fleekReturnBatch.findFirstOrThrow({ where: { orderId: order.id, orderLineId: line.id } });
    expect(batch.receivedQty.toNumber()).toBe(3);
  });

  it("Fix 1: pieces from an order cancelled after dispatch can be received back in full, and over-receiving is rejected", async () => {
    const { bin, currency: pkr, gradeByCode, user, customer } = await seedSalesReferenceData();
    const channel = await fleekChannel();
    const gbp = await gbpCurrency();
    const gradeA = gradeByCode.get("A")!;
    const rate = await lockExchangeRate({ fromCurrencyId: gbp.id, toCurrencyId: pkr.id, rate: 375, source: "test" });
    const product = (await seedSalesReferenceData()).product;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeA.id, unitPrice: 100, quantity: 10, actorUserId: user.id });

    const { order, line } = await placeFleekOrder({ productId: product.id, customerId: customer.id, channelId: channel.id, currencyId: gbp.id, exchangeRateSnapshotId: rate.id, userId: user.id, quantity: 10 });

    // Cancelled AFTER dispatch — no QC event, so no QcResultLine, but Fix 1
    // requires a FleekReturnBatch (source "cancellation") so these pieces
    // can still be received back.
    await cancelFleekOrder(order.id, { reason: "Fleek rejected the shipment outright" }, user.id);

    const batch = await prisma.fleekReturnBatch.findFirstOrThrow({ where: { orderId: order.id, orderLineId: line.id } });
    expect(batch.source).toBe("cancellation");
    expect(batch.qty.toNumber()).toBe(10);

    await receiveReturnedPieces(order.id, [{ orderLineId: line.id, grades: [{ gradeId: gradeA.id, binId: bin.id, qty: 10 }] }], user.id);

    const saleableStates = await prisma.stockState.findMany({ where: { productId: product.id, state: "saleable", gradeId: gradeA.id } });
    expect(saleableStates.reduce((s, x) => s + x.onHandQty.toNumber(), 0)).toBe(10);

    await expect(
      receiveReturnedPieces(order.id, [{ orderLineId: line.id, grades: [{ gradeId: gradeA.id, binId: bin.id, qty: 1 }] }], user.id),
    ).rejects.toThrow(/still outstanding/);
  });
});
