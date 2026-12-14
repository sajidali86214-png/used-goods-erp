import { describe, it, expect, afterAll } from "vitest";
import { prisma } from "../src/lib/prisma.js";
import { seedSalesReferenceData, receiveSaleable } from "./salesHelpers.js";
import { createDraftOrder, confirmOrder, deriveDeliveryProgress } from "../src/modules/sales/salesOrderService.js";
import { suggestAllocation, reserveStock } from "../src/modules/sales/reservationService.js";
import { pickFromReservation } from "../src/modules/sales/pickingService.js";
import { dispatchPickAllocation } from "../src/modules/sales/dispatchService.js";
import { postSaleDispatch } from "../src/modules/finance/ledgerService.js";

afterAll(async () => {
  await prisma.$disconnect();
});

async function orderWithLines(orderId: string) {
  return prisma.salesOrder.findUniqueOrThrow({ where: { id: orderId }, include: { lines: true } });
}

describe("deriveDeliveryProgress — delivered/ordered pieces, computed from ShipmentLine totals", () => {
  it("Not Started for a draft order", async () => {
    const { product, currency, user, channel, customer } = await seedSalesReferenceData();
    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 15, unitPrice: 100 }],
    });
    const progress = await deriveDeliveryProgress(await orderWithLines(order.id));
    expect(progress.state).toBe("Not Started");
    expect(progress.deliveredQuantity.toNumber()).toBe(0);
    expect(progress.totalQuantity.toNumber()).toBe(15);
  });

  it("QC Pending once confirmed with qcStatus still pending, nothing dispatched", async () => {
    const { product, currency, user, channel, customer } = await seedSalesReferenceData();
    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 15, unitPrice: 100 }],
    });
    await confirmOrder(order.id);
    const progress = await deriveDeliveryProgress(await orderWithLines(order.id));
    expect(progress.state).toBe("QC Pending");
  });

  it("Ready to Dispatch once QC is approved, nothing dispatched yet", async () => {
    const { product, currency, user, channel, customer } = await seedSalesReferenceData();
    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 15, unitPrice: 100 }],
    });
    await confirmOrder(order.id);
    await prisma.salesOrder.update({ where: { id: order.id }, data: { qcStatus: "approved" } });
    const progress = await deriveDeliveryProgress(await orderWithLines(order.id));
    expect(progress.state).toBe("Ready to Dispatch");
  });

  it("11 / 15 Partially Delivered, then 15 / 15 Delivered", async () => {
    const { bin, product, currency, gradeByCode, user, channel, customer } = await seedSalesReferenceData();
    const gradeA = gradeByCode.get("A")!;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: currency.id, gradeId: gradeA.id, unitPrice: 50, quantity: 15, actorUserId: user.id });
    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 15, unitPrice: 100 }],
    });
    await confirmOrder(order.id);
    const line = order.lines[0]!;
    const { candidates } = await suggestAllocation({ productId: product.id, quantity: 15 });
    const candidate = candidates[0]!;
    await reserveStock({ orderLineId: line.id, costLayerId: candidate.costLayerId, gradeId: candidate.gradeId, binId: candidate.binId, quantity: 15 });
    const pick = await pickFromReservation({ orderLineId: line.id, costLayerId: candidate.costLayerId, gradeId: candidate.gradeId, binId: candidate.binId, quantity: 15, pickerUserId: user.id });

    const first = await dispatchPickAllocation({ pickAllocationId: pick.id, quantity: 11, actorUserId: user.id });
    await postSaleDispatch(first.shipmentLine.id, user.id);
    let progress = await deriveDeliveryProgress(await orderWithLines(order.id));
    expect(progress.state).toBe("Partially Delivered");
    expect(progress.deliveredQuantity.toNumber()).toBe(11);
    expect(progress.totalQuantity.toNumber()).toBe(15);

    const second = await dispatchPickAllocation({ pickAllocationId: pick.id, quantity: 4, actorUserId: user.id });
    await postSaleDispatch(second.shipmentLine.id, user.id);
    progress = await deriveDeliveryProgress(await orderWithLines(order.id));
    expect(progress.state).toBe("Delivered");
    expect(progress.deliveredQuantity.toNumber()).toBe(15);
  });
});
