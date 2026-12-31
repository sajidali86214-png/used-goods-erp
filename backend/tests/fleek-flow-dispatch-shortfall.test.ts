import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/prisma.js";
import { receiveSaleable, seedSalesReferenceData } from "./salesHelpers.js";
import { createDraftOrder, confirmOrder } from "../src/modules/sales/salesOrderService.js";
import { lockExchangeRate } from "../src/modules/finance/currencyService.js";
import { acceptFleekOrder, dispatchFleekOrder } from "../src/modules/sales/fleekFlowService.js";

afterAll(async () => {
  await prisma.$disconnect();
});

async function gbpCurrency() {
  return prisma.currency.upsert({ where: { code: "GBP" }, update: {}, create: { code: "GBP", symbol: "£" } });
}

async function fleekChannel() {
  const existing = await prisma.salesChannel.findFirst({ where: { code: "fleek-dispatch-shortfall" } });
  if (existing) return existing;
  return prisma.salesChannel.create({
    data: { code: "fleek-dispatch-shortfall", label: "Fleek (test)", flowType: "fleek", refundWindowDays: 30 },
  });
}

/**
 * docs/07-fleek-flow-fixes.md Fix 3: confirmed with the owner that Fleek
 * orders may ship fewer pieces than ordered — dispatch ships whatever's
 * available and cancels the rest, rather than blocking the whole order.
 */
describe("Fleek flow: dispatch ships what's available (Fix 3)", () => {
  it("dispatching with stock for 8 of 10 ships 8, cancels the missing 2, and stage becomes dispatched", async () => {
    const { bin, currency: pkr, gradeByCode, user, customer } = await seedSalesReferenceData();
    const channel = await fleekChannel();
    const gbp = await gbpCurrency();
    const gradeA = gradeByCode.get("A")!;
    const rate = await lockExchangeRate({ fromCurrencyId: gbp.id, toCurrencyId: pkr.id, rate: 375, source: "test" });
    const product = (await seedSalesReferenceData()).product;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeA.id, unitPrice: 100, quantity: 8, actorUserId: user.id });

    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: gbp.id,
      exchangeRateSnapshotId: rate.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 10, unitPrice: 20 }],
    });
    await confirmOrder(order.id);
    await acceptFleekOrder(order.id, user.id);

    const result = await dispatchFleekOrder(order.id, user.id);
    expect(result.order.stage).toBe("dispatched");
    expect(result.fulfilled).toEqual([{ lineId: expect.any(String), quantity: "8" }]);

    const line = (await prisma.salesOrderLine.findMany({ where: { orderId: order.id } }))[0]!;
    const cancellations = await prisma.cancellation.findMany({ where: { orderLineId: line.id } });
    expect(cancellations).toHaveLength(1);
    expect(cancellations[0]!.qty.toString()).toBe("2");
  });

  it("dispatching with no stock at all ships nothing, cancels the full line, and stage becomes cancelled", async () => {
    const { bin, currency: pkr, gradeByCode, user, customer } = await seedSalesReferenceData();
    const channel = await fleekChannel();
    const gbp = await gbpCurrency();
    const gradeA = gradeByCode.get("A")!;
    const rate = await lockExchangeRate({ fromCurrencyId: gbp.id, toCurrencyId: pkr.id, rate: 375, source: "test" });
    void bin;
    void gradeA;
    const product = (await seedSalesReferenceData()).product;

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

    const result = await dispatchFleekOrder(order.id, user.id);
    expect(result.order.stage).toBe("cancelled");
    expect(result.fulfilled).toEqual([]);

    const line = (await prisma.salesOrderLine.findMany({ where: { orderId: order.id } }))[0]!;
    const cancellations = await prisma.cancellation.findMany({ where: { orderLineId: line.id } });
    expect(cancellations).toHaveLength(1);
    expect(cancellations[0]!.qty.toString()).toBe("5");
  });

  it("dispatching with full stock ships everything, stage becomes dispatched, and nothing is cancelled", async () => {
    const { bin, currency: pkr, gradeByCode, user, customer } = await seedSalesReferenceData();
    const channel = await fleekChannel();
    const gbp = await gbpCurrency();
    const gradeA = gradeByCode.get("A")!;
    const rate = await lockExchangeRate({ fromCurrencyId: gbp.id, toCurrencyId: pkr.id, rate: 375, source: "test" });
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

    const result = await dispatchFleekOrder(order.id, user.id);
    expect(result.order.stage).toBe("dispatched");

    const line = (await prisma.salesOrderLine.findMany({ where: { orderId: order.id } }))[0]!;
    const cancellations = await prisma.cancellation.findMany({ where: { orderLineId: line.id } });
    expect(cancellations).toHaveLength(0);
  });

  it("a restricted-grade line with more than one allowed grade still hard-blocks the whole dispatch", async () => {
    const { bin, currency: pkr, gradeByCode, user, customer } = await seedSalesReferenceData();
    const channel = await fleekChannel();
    const gbp = await gbpCurrency();
    const gradeA = gradeByCode.get("A")!;
    const gradeB = gradeByCode.get("B")!;
    const rate = await lockExchangeRate({ fromCurrencyId: gbp.id, toCurrencyId: pkr.id, rate: 375, source: `test-${randomUUID()}` });
    const product = (await seedSalesReferenceData()).product;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeA.id, unitPrice: 100, quantity: 5, actorUserId: user.id });
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeB.id, unitPrice: 100, quantity: 5, actorUserId: user.id });

    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: gbp.id,
      exchangeRateSnapshotId: rate.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [
        {
          productId: product.id,
          quantity: 5,
          unitPrice: 20,
          gradeRequirementType: "allowed_set",
          allowedGradeIds: [gradeA.id, gradeB.id],
        },
      ],
    });
    await confirmOrder(order.id);
    await acceptFleekOrder(order.id, user.id);

    await expect(dispatchFleekOrder(order.id, user.id)).rejects.toThrow(/Nothing could be dispatched.*Advanced picker/);

    const refreshed = await prisma.salesOrder.findUniqueOrThrow({ where: { id: order.id } });
    expect(refreshed.stage).toBe("accepted");
    const shipmentLines = await prisma.shipmentLine.findMany({ where: { orderLine: { orderId: order.id } } });
    expect(shipmentLines).toHaveLength(0);
  });
});
