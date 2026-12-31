import { describe, it, expect, afterAll } from "vitest";
import { prisma } from "../src/lib/prisma.js";
import { TEST_MAIN_BRANCH_ID } from "./setup.js";
import { seedSalesReferenceData } from "./salesHelpers.js";
import { createDraftOrder, confirmOrder } from "../src/modules/sales/salesOrderService.js";
import { backfillBranch } from "../scripts/backfill-order-stage.js";

afterAll(async () => {
  await prisma.$disconnect();
});

async function fleekChannel() {
  const existing = await prisma.salesChannel.findFirst({ where: { code: "fleek-backfill-test" } });
  if (existing) return existing;
  return prisma.salesChannel.create({
    data: { code: "fleek-backfill-test", label: "Fleek (test)", flowType: "fleek", defaultCommissionPct: 10 },
  });
}

describe("backfill-order-stage.ts (docs/06-fleek-order-flow.md Part D)", () => {
  it("infers stage from the old fields, locks commission from current lines, flags legacy, and never re-touches an already-backfilled order", async () => {
    const { customer, user } = await seedSalesReferenceData();
    const channel = await fleekChannel();
    const pkr = await prisma.currency.findUniqueOrThrow({ where: { code: "PKR" } });
    const category = await prisma.category.create({ data: { name: `Cat-${Date.now()}` } });
    const product = await prisma.product.create({ data: { skuCode: `SKU-${Date.now()}`, name: "P", categoryId: category.id } });

    // A plain confirmed order with no dispatch/payment/qc activity -> "accepted".
    const orderAccepted = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: pkr.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 5, unitPrice: 100 }],
    });
    await confirmOrder(orderAccepted.id);

    // A cancelled order -> "cancelled", regardless of anything else.
    const orderCancelled = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: pkr.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 2, unitPrice: 100 }],
    });
    await prisma.salesOrder.update({ where: { id: orderCancelled.id }, data: { fulfilmentStatus: "cancelled" } });

    // qcStatus approved, not paid -> "awaiting_payout".
    const orderAwaitingPayout = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: pkr.id,
      commissionType: "percentage",
      commissionValue: 20,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 3, unitPrice: 100 }],
    });
    await prisma.salesOrder.update({ where: { id: orderAwaitingPayout.id }, data: { qcStatus: "approved" } });

    const byStage = await backfillBranch(TEST_MAIN_BRANCH_ID);

    const accepted = await prisma.salesOrder.findUniqueOrThrow({ where: { id: orderAccepted.id } });
    expect(accepted.stage).toBe("accepted");
    expect(accepted.legacy).toBe(true);
    expect(accepted.originalOrderValue?.toNumber()).toBe(500);

    const cancelled = await prisma.salesOrder.findUniqueOrThrow({ where: { id: orderCancelled.id } });
    expect(cancelled.stage).toBe("cancelled");
    expect(cancelled.legacy).toBe(true);

    const awaitingPayout = await prisma.salesOrder.findUniqueOrThrow({ where: { id: orderAwaitingPayout.id } });
    expect(awaitingPayout.stage).toBe("awaiting_payout");
    expect(awaitingPayout.commissionAmountLocked?.toNumber()).toBe(60); // 20% of 300
    expect(byStage.accepted).toBeGreaterThanOrEqual(1);
    expect(byStage.cancelled).toBeGreaterThanOrEqual(1);
    expect(byStage.awaiting_payout).toBeGreaterThanOrEqual(1);

    // Running it again must not touch these orders a second time (no ledger
    // entries, no change) — only orders with originalOrderValue still null
    // and legacy still false are ever candidates.
    const secondRun = await backfillBranch(TEST_MAIN_BRANCH_ID);
    const stillAccepted = await prisma.salesOrder.findUniqueOrThrow({ where: { id: orderAccepted.id } });
    expect(stillAccepted.stage).toBe("accepted");
    expect(secondRun.accepted ?? 0).toBe(0);
    expect(secondRun.cancelled ?? 0).toBe(0);
    expect(secondRun.awaiting_payout ?? 0).toBe(0);
  });
});
