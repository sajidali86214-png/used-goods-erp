import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/prisma.js";
import { seedSalesReferenceData } from "./salesHelpers.js";
import { createDraftOrder, updateOrderLine } from "../src/modules/sales/salesOrderService.js";

afterAll(async () => {
  await prisma.$disconnect();
});

describe("price.override: a line priced below the product's minPrice is gated and audited", () => {
  it("rejects without price.override permission, requires a reason, and logs an audit event when both are present", async () => {
    const { channel, customer, currency, user } = await seedSalesReferenceData();
    const category = await prisma.category.create({ data: { name: `Cat-${randomUUID()}` } });
    const product = await prisma.product.create({
      data: { skuCode: `SKU-${randomUUID()}`, name: "Priced item", categoryId: category.id, minPrice: 500 },
    });

    await expect(
      createDraftOrder({
        channelId: channel.id,
        customerId: customer.id,
        currencyId: currency.id,
        actorUserId: user.id,
        actorHasPriceOverride: false,
        lines: [{ productId: product.id, quantity: 1, unitPrice: 300 }],
      }),
    ).rejects.toThrow(/price\.override/);

    await expect(
      createDraftOrder({
        channelId: channel.id,
        customerId: customer.id,
        currencyId: currency.id,
        actorUserId: user.id,
        actorHasPriceOverride: true,
        lines: [{ productId: product.id, quantity: 1, unitPrice: 300 }], // no priceOverrideReason
      }),
    ).rejects.toThrow(/priceOverrideReason/);

    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: true,
      lines: [{ productId: product.id, quantity: 1, unitPrice: 300, priceOverrideReason: "Clearance sale, manager approved" }],
    });

    const auditEvents = await prisma.auditEvent.findMany({
      where: { entityType: "SalesOrderLine", entityId: order.lines[0]!.id, action: "price_override" },
    });
    expect(auditEvents).toHaveLength(1);
    expect(auditEvents[0]!.reason).toMatch(/Clearance sale/);

    // A normally-priced line (no minPrice violation) needs no permission or reason at all.
    const normalOrder = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 1, unitPrice: 600 }],
    });
    expect(normalOrder.lines[0]!.unitPrice?.toNumber()).toBe(600);
  });
});

describe("Part A3: the minPrice floor compares the NET unit price after the line's own discount", () => {
  it("a gross price at/above minPrice that nets below it after discount is still gated", async () => {
    const { channel, customer, currency, user } = await seedSalesReferenceData();
    const category = await prisma.category.create({ data: { name: `Cat-${randomUUID()}` } });
    const product = await prisma.product.create({
      data: { skuCode: `SKU-${randomUUID()}`, name: "Discounted item", categoryId: category.id, minPrice: 500 },
    });

    // Gross 600 (above minPrice 500) with a 20% discount nets to 480 — below
    // the floor. The old gross-only check would have let this straight through.
    await expect(
      createDraftOrder({
        channelId: channel.id,
        customerId: customer.id,
        currencyId: currency.id,
        actorUserId: user.id,
        actorHasPriceOverride: false,
        lines: [{ productId: product.id, quantity: 1, unitPrice: 600, discountType: "percentage", discountValue: 20 }],
      }),
    ).rejects.toThrow(/price\.override/);

    // A fixed discount is a whole-line amount, spread over quantity: 2 pieces
    // at gross 600 with a fixed 300 discount nets to (1200-300)/2 = 450.
    await expect(
      createDraftOrder({
        channelId: channel.id,
        customerId: customer.id,
        currencyId: currency.id,
        actorUserId: user.id,
        actorHasPriceOverride: false,
        lines: [{ productId: product.id, quantity: 2, unitPrice: 600, discountType: "fixed", discountValue: 300 }],
      }),
    ).rejects.toThrow(/price\.override/);

    // Same gross+discount combination, with override permission and a
    // reason, succeeds and audits the real NET price, not the gross one.
    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: true,
      lines: [
        {
          productId: product.id,
          quantity: 1,
          unitPrice: 600,
          discountType: "percentage",
          discountValue: 20,
          priceOverrideReason: "Approved clearance discount",
        },
      ],
    });
    const auditEvent = await prisma.auditEvent.findFirstOrThrow({
      where: { entityType: "SalesOrderLine", entityId: order.lines[0]!.id, action: "price_override" },
    });
    expect((auditEvent.afterJson as Record<string, string>).unitPrice).toBe("480");
  });

  it("updateOrderLine applies the same net-of-discount floor when editing an existing line", async () => {
    const { channel, customer, currency, user } = await seedSalesReferenceData();
    const category = await prisma.category.create({ data: { name: `Cat-${randomUUID()}` } });
    const product = await prisma.product.create({
      data: { skuCode: `SKU-${randomUUID()}`, name: "Edited item", categoryId: category.id, minPrice: 500 },
    });

    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 1, unitPrice: 600 }], // no discount yet, well above minPrice
    });
    const lineId = order.lines[0]!.id;

    // Adding a 20% discount via an edit (unitPrice unchanged) nets to 480 — now below the floor.
    await expect(
      updateOrderLine(lineId, { discountType: "percentage", discountValue: 20 }, { actorUserId: user.id, actorHasPriceOverride: false }),
    ).rejects.toThrow(/price\.override/);

    await expect(
      updateOrderLine(lineId, { discountType: "percentage", discountValue: 20 }, { actorUserId: user.id, actorHasPriceOverride: true }),
    ).rejects.toThrow(/priceOverrideReason/);

    const updated = await updateOrderLine(
      lineId,
      { discountType: "percentage", discountValue: 20, priceOverrideReason: "Manager approved" },
      { actorUserId: user.id, actorHasPriceOverride: true },
    );
    expect(updated.discountType).toBe("percentage");

    const auditEvents = await prisma.auditEvent.findMany({
      where: { entityType: "SalesOrderLine", entityId: lineId, action: "price_override" },
    });
    expect(auditEvents.length).toBeGreaterThan(0);
  });
});
