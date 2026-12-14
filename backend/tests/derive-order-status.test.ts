import { describe, it, expect, afterAll } from "vitest";
import { prisma } from "../src/lib/prisma.js";
import { seedSalesReferenceData, receiveSaleable } from "./salesHelpers.js";
import { createDraftOrder, confirmOrder, deriveOrderStatus } from "../src/modules/sales/salesOrderService.js";
import { suggestAllocation, reserveStock } from "../src/modules/sales/reservationService.js";
import { pickFromReservation } from "../src/modules/sales/pickingService.js";
import { dispatchPickAllocation } from "../src/modules/sales/dispatchService.js";
import { postSaleDispatch } from "../src/modules/finance/ledgerService.js";
import { cancelOrder } from "../src/modules/sales/cancellationService.js";

afterAll(async () => {
  await prisma.$disconnect();
});

async function orderWithLines(orderId: string) {
  return prisma.salesOrder.findUniqueOrThrow({ where: { id: orderId }, include: { lines: true } });
}

describe("deriveOrderStatus — the one primary order status, computed from real transactions", () => {
  it("Draft: never confirmed", async () => {
    const { product, currency, user, channel, customer } = await seedSalesReferenceData();
    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 5, unitPrice: 100 }],
    });
    expect(await deriveOrderStatus(await orderWithLines(order.id))).toBe("Draft");
  });

  it("Booked: confirmed, nothing reserved yet", async () => {
    const { product, currency, user, channel, customer } = await seedSalesReferenceData();
    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 5, unitPrice: 100 }],
    });
    await confirmOrder(order.id);
    expect(await deriveOrderStatus(await orderWithLines(order.id))).toBe("Booked");
  });

  it("Processing: reserved and picked, nothing dispatched", async () => {
    const { bin, product, currency, gradeByCode, user, channel, customer } = await seedSalesReferenceData();
    const gradeA = gradeByCode.get("A")!;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: currency.id, gradeId: gradeA.id, unitPrice: 50, quantity: 5, actorUserId: user.id });
    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 5, unitPrice: 100 }],
    });
    await confirmOrder(order.id);
    const line = order.lines[0]!;
    const { candidates } = await suggestAllocation({ productId: product.id, quantity: 5 });
    const candidate = candidates[0]!;
    await reserveStock({ orderLineId: line.id, costLayerId: candidate.costLayerId, gradeId: candidate.gradeId, binId: candidate.binId, quantity: 5 });
    await pickFromReservation({ orderLineId: line.id, costLayerId: candidate.costLayerId, gradeId: candidate.gradeId, binId: candidate.binId, quantity: 5, pickerUserId: user.id });
    expect(await deriveOrderStatus(await orderWithLines(order.id))).toBe("Processing");
  });

  it("Partially Fulfilled, then Fulfilled once the rest is dispatched", async () => {
    const { bin, product, currency, gradeByCode, user, channel, customer } = await seedSalesReferenceData();
    const gradeA = gradeByCode.get("A")!;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: currency.id, gradeId: gradeA.id, unitPrice: 50, quantity: 10, actorUserId: user.id });
    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 10, unitPrice: 100 }],
    });
    await confirmOrder(order.id);
    const line = order.lines[0]!;
    const { candidates } = await suggestAllocation({ productId: product.id, quantity: 10 });
    const candidate = candidates[0]!;
    await reserveStock({ orderLineId: line.id, costLayerId: candidate.costLayerId, gradeId: candidate.gradeId, binId: candidate.binId, quantity: 10 });
    const pick = await pickFromReservation({ orderLineId: line.id, costLayerId: candidate.costLayerId, gradeId: candidate.gradeId, binId: candidate.binId, quantity: 10, pickerUserId: user.id });

    const first = await dispatchPickAllocation({ pickAllocationId: pick.id, quantity: 6, actorUserId: user.id });
    await postSaleDispatch(first.shipmentLine.id, user.id);
    expect(await deriveOrderStatus(await orderWithLines(order.id))).toBe("Partially Fulfilled");

    const second = await dispatchPickAllocation({ pickAllocationId: pick.id, quantity: 4, actorUserId: user.id });
    await postSaleDispatch(second.shipmentLine.id, user.id);
    expect(await deriveOrderStatus(await orderWithLines(order.id))).toBe("Fulfilled");
  });

  it("Cancelled: fully cancelled before anything dispatched", async () => {
    const { bin, product, currency, gradeByCode, user, channel, customer } = await seedSalesReferenceData();
    const gradeA = gradeByCode.get("A")!;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: currency.id, gradeId: gradeA.id, unitPrice: 50, quantity: 5, actorUserId: user.id });
    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 5, unitPrice: 100 }],
    });
    await confirmOrder(order.id);
    const line = order.lines[0]!;
    const { candidates } = await suggestAllocation({ productId: product.id, quantity: 5 });
    const candidate = candidates[0]!;
    await reserveStock({ orderLineId: line.id, costLayerId: candidate.costLayerId, gradeId: candidate.gradeId, binId: candidate.binId, quantity: 5 });

    await cancelOrder({ orderId: order.id, reason: "customer changed mind", actorUserId: user.id });
    expect(await deriveOrderStatus(await orderWithLines(order.id))).toBe("Cancelled");
  });

  it("Closed: some dispatched, the rest cancelled — preserves the delivered history", async () => {
    const { bin, product, currency, gradeByCode, user, channel, customer } = await seedSalesReferenceData();
    const gradeA = gradeByCode.get("A")!;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: currency.id, gradeId: gradeA.id, unitPrice: 50, quantity: 10, actorUserId: user.id });
    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 10, unitPrice: 100 }],
    });
    await confirmOrder(order.id);
    const line = order.lines[0]!;
    const { candidates } = await suggestAllocation({ productId: product.id, quantity: 10 });
    const candidate = candidates[0]!;
    await reserveStock({ orderLineId: line.id, costLayerId: candidate.costLayerId, gradeId: candidate.gradeId, binId: candidate.binId, quantity: 10 });
    const pick = await pickFromReservation({ orderLineId: line.id, costLayerId: candidate.costLayerId, gradeId: candidate.gradeId, binId: candidate.binId, quantity: 10, pickerUserId: user.id });
    const { shipmentLine } = await dispatchPickAllocation({ pickAllocationId: pick.id, quantity: 6, actorUserId: user.id });
    await postSaleDispatch(shipmentLine.id, user.id);

    const result = await cancelOrder({ orderId: order.id, reason: "remainder cancelled", actorUserId: user.id });
    expect(result.orderFullyCancelled).toBe(false);
    expect(result.lines[0]!.alreadyDispatchedQuantity).toBe("6");

    const statusAfter = await deriveOrderStatus(await orderWithLines(order.id));
    expect(statusAfter).toBe("Closed");
  });
});
