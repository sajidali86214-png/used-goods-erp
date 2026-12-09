import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/prisma.js";
import { seedSalesReferenceData, receiveSaleable } from "./salesHelpers.js";
import { createDraftOrder } from "../src/modules/sales/salesOrderService.js";
import { getSalesMarginSummary } from "../src/modules/reports/reportService.js";

afterAll(async () => {
  await prisma.$disconnect();
});

describe("getSalesMarginSummary — booked-order margin breakdown", () => {
  it("peels gross sales down through discount/shipping/commission/returns to net sales, then COGS to gross margin", async () => {
    const { bin, product, currency, channel, customer, gradeByCode, user } = await seedSalesReferenceData();

    // Landed cost 100/unit — this becomes the product's average cost for the COGS estimate.
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: currency.id, gradeId: gradeByCode.get("A")!.id, unitPrice: 100, quantity: 10, actorUserId: user.id });

    const from = new Date();
    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      shippingPerUnit: 5, // 5 * 10 = 50
      commissionType: "percentage",
      commissionValue: 10, // 10% of (subtotal - shipping)
      lines: [
        {
          productId: product.id,
          quantity: 10,
          unitPrice: 200, // gross line total = 2000
          discountType: "fixed",
          discountValue: 100,
        },
      ],
      actorUserId: user.id,
      actorHasPriceOverride: false,
    });
    await prisma.salesOrder.update({ where: { id: order.id }, data: { refundAmount: 50 } });

    const summary = await getSalesMarginSummary({ from });

    expect(summary.grossSales.toNumber()).toBe(2000);
    expect(summary.discount.toNumber()).toBe(100);
    expect(summary.shipping.toNumber()).toBe(50);
    // subtotal = 2000 - 100 = 1900; commissionBase = 1900 - 50 = 1850; commission = 185
    expect(summary.commission.toNumber()).toBe(185);
    expect(summary.returns.toNumber()).toBe(50);
    // netSales = 2000 - 100 - 50 - 185 - 50 = 1615
    expect(summary.netSales.toNumber()).toBe(1615);
    // cogs = 10 units * 100 average landed cost
    expect(summary.cogs.toNumber()).toBe(1000);
    expect(summary.grossMargin.toNumber()).toBe(615);
    expect(summary.gm1Percent.toNumber()).toBeCloseTo((615 / 1615) * 100, 4);
    expect(summary.needsExchangeRateCount).toBe(0);
  });

  it("excludes a cancelled order from gross sales entirely", async () => {
    const { bin, product, currency, channel, customer, gradeByCode, user } = await seedSalesReferenceData();
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: currency.id, gradeId: gradeByCode.get("A")!.id, unitPrice: 50, quantity: 5, actorUserId: user.id });

    const from = new Date();
    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      lines: [{ productId: product.id, quantity: 5, unitPrice: 80 }],
      actorUserId: user.id,
      actorHasPriceOverride: false,
    });
    // fulfilmentStatus, not the dead `status` field, is what a real cancellation sets.
    await prisma.salesOrder.update({ where: { id: order.id }, data: { fulfilmentStatus: "cancelled" } });

    const summary = await getSalesMarginSummary({ from });
    expect(summary.grossSales.toNumber()).toBe(0);
  });
});
