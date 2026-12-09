import { describe, it, expect, afterAll } from "vitest";
import { prisma } from "../src/lib/prisma.js";
import { seedSalesReferenceData, receiveSaleable } from "./salesHelpers.js";
import { createDraftOrder } from "../src/modules/sales/salesOrderService.js";
import { autoReserveOrder } from "../src/modules/sales/fulfilmentAutomationService.js";

afterAll(async () => {
  await prisma.$disconnect();
});

describe("autoReserveOrder — reserving (never picking/dispatching) at booking time", () => {
  it("reserves stock automatically when enough is available", async () => {
    const { bin, product, currency, gradeByCode, user, channel, customer } = await seedSalesReferenceData();
    const gradeA = gradeByCode.get("A")!;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: currency.id, gradeId: gradeA.id, unitPrice: 50, quantity: 10, actorUserId: user.id });

    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 6, unitPrice: 100 }],
    });

    const { reserved, skipped } = await autoReserveOrder(order.id);
    expect(reserved).toHaveLength(1);
    expect(reserved[0]!.quantity).toBe("6");
    expect(skipped).toHaveLength(0);

    const reservations = await prisma.reservation.findMany({ where: { orderLineId: order.lines[0]!.id } });
    expect(reservations).toHaveLength(1);
    expect(reservations[0]!.quantity.toNumber()).toBe(6);
  });

  it("creation still succeeds, and the line is reported skipped, when there isn't enough stock", async () => {
    const { product, currency, user, channel, customer } = await seedSalesReferenceData();
    // No stock received at all for this product.

    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 5, unitPrice: 100 }],
    });
    expect(order.id).toBeDefined();

    const { reserved, skipped } = await autoReserveOrder(order.id);
    expect(reserved).toHaveLength(0);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.reason).toMatch(/no saleable stock/);

    const reservations = await prisma.reservation.findMany({ where: { orderLineId: order.lines[0]!.id } });
    expect(reservations).toHaveLength(0);
  });
});
