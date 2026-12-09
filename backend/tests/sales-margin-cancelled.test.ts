import { describe, it, expect, afterAll } from "vitest";
import { prisma } from "../src/lib/prisma.js";
import { seedSalesReferenceData, receiveSaleable } from "./salesHelpers.js";
import { createDraftOrder } from "../src/modules/sales/salesOrderService.js";
import { getSalesMarginSummary } from "../src/modules/reports/reportService.js";

afterAll(async () => {
  await prisma.$disconnect();
});

describe("getSalesMarginSummary excludes cancelled orders (fulfilmentStatus, not the dead status field)", () => {
  it("a cancelled order's value is excluded; an uncancelled order of the same value still counts", async () => {
    const { bin, product, currency, gradeByCode, user, channel, customer } = await seedSalesReferenceData();
    const gradeA = gradeByCode.get("A")!;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: currency.id, gradeId: gradeA.id, unitPrice: 50, quantity: 10, actorUserId: user.id });

    const from = new Date();

    const keptOrder = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 3, unitPrice: 100 }],
    });

    const cancelledOrder = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 4, unitPrice: 100 }],
    });
    await prisma.salesOrder.update({ where: { id: cancelledOrder.id }, data: { fulfilmentStatus: "cancelled" } });

    const summary = await getSalesMarginSummary({ from });
    // Only the kept order's 3*100 = 300 should count; the cancelled order's 400 must not.
    expect(summary.grossSales.toNumber()).toBe(300);
  });
});
