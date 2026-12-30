import { describe, it, expect, afterAll } from "vitest";
import { prisma } from "../src/lib/prisma.js";
import { TEST_MAIN_BRANCH_ID } from "./setup.js";
import { seedSalesReferenceData, receiveSaleable } from "./salesHelpers.js";
import { createDraftOrder, confirmOrder } from "../src/modules/sales/salesOrderService.js";
import { autoFulfilAndDispatchOrder } from "../src/modules/sales/fulfilmentAutomationService.js";
import { backfillBranch } from "../scripts/backfill-simple-order-stage.js";

afterAll(async () => {
  await prisma.$disconnect();
});

describe("backfill-simple-order-stage.ts (docs/07-fleek-flow-fixes.md Fix 7)", () => {
  it("fills in the real stage for a pre-existing non-Fleek order whose stage column was never kept in sync, and leaves Fleek orders alone", async () => {
    const { bin, product, currency, gradeByCode, user, customer, channel } = await seedSalesReferenceData();
    const gradeA = gradeByCode.get("A")!;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: currency.id, gradeId: gradeA.id, unitPrice: 100, quantity: 2, actorUserId: user.id });

    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 2, unitPrice: 20 }],
    });
    await confirmOrder(order.id);
    await autoFulfilAndDispatchOrder(order.id, user.id);

    // Simulate a pre-Fix-7 order: fully dispatched for real, but its stage
    // column was never written (this is exactly the state every existing
    // non-Fleek order is in before this script runs once).
    await prisma.salesOrder.update({ where: { id: order.id }, data: { stage: "accepted" } });
    const stale = await prisma.salesOrder.findUniqueOrThrow({ where: { id: order.id } });
    expect(stale.stage).toBe("accepted");

    const checked = await backfillBranch(TEST_MAIN_BRANCH_ID);
    expect(checked).toBeGreaterThanOrEqual(1);

    const fixed = await prisma.salesOrder.findUniqueOrThrow({ where: { id: order.id } });
    expect(fixed.stage).toBe("delivered");
  });

  it("never touches a Fleek order's stage", async () => {
    const { customer, user } = await seedSalesReferenceData();
    const fleekChannel =
      (await prisma.salesChannel.findFirst({ where: { code: "fleek-simple-backfill-test" } })) ??
      (await prisma.salesChannel.create({ data: { code: "fleek-simple-backfill-test", label: "Fleek (test)", flowType: "fleek", refundWindowDays: 30 } }));
    const pkr = await prisma.currency.findUniqueOrThrow({ where: { code: "PKR" } });
    const category = await prisma.category.create({ data: { name: `Cat-${Date.now()}` } });
    const product = await prisma.product.create({ data: { skuCode: `SKU-${Date.now()}`, name: "P", categoryId: category.id } });

    const order = await createDraftOrder({
      channelId: fleekChannel.id,
      customerId: customer.id,
      currencyId: pkr.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 1, unitPrice: 100 }],
    });
    await confirmOrder(order.id);
    await prisma.salesOrder.update({ where: { id: order.id }, data: { stage: "awaiting_payout" } });

    await backfillBranch(TEST_MAIN_BRANCH_ID);

    const untouched = await prisma.salesOrder.findUniqueOrThrow({ where: { id: order.id } });
    expect(untouched.stage).toBe("awaiting_payout");
  });
});
