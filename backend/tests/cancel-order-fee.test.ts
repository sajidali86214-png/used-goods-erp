import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/prisma.js";
import { seedSalesReferenceData, receiveSaleable } from "./salesHelpers.js";
import { createDraftOrder } from "../src/modules/sales/salesOrderService.js";
import { suggestAllocation, reserveStock } from "../src/modules/sales/reservationService.js";
import { pickFromReservation } from "../src/modules/sales/pickingService.js";
import { dispatchPickAllocation } from "../src/modules/sales/dispatchService.js";
import { postSaleDispatch, getAccountBalance } from "../src/modules/finance/ledgerService.js";
import { cancelOrder } from "../src/modules/sales/cancellationService.js";

afterAll(async () => {
  await prisma.$disconnect();
});

describe("cancelOrder — order-level cancellation with an optional fee", () => {
  it("releases undispatched stock and posts the fee as a marketplace-fees expense", async () => {
    const { bin, product, currency, gradeByCode, user, channel, customer } = await seedSalesReferenceData();
    const gradeA = gradeByCode.get("A")!;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: currency.id, gradeId: gradeA.id, unitPrice: 50, quantity: 8, actorUserId: user.id });

    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 8, unitPrice: 100 }],
    });
    const line = order.lines[0]!;
    const { candidates } = await suggestAllocation({ productId: product.id, quantity: 8 });
    const candidate = candidates[0]!;
    await reserveStock({ orderLineId: line.id, costLayerId: candidate.costLayerId, gradeId: candidate.gradeId, binId: candidate.binId, quantity: 8 });
    await pickFromReservation({ orderLineId: line.id, costLayerId: candidate.costLayerId, gradeId: candidate.gradeId, binId: candidate.binId, quantity: 8, pickerUserId: user.id });

    const bank = await prisma.account.create({ data: { label: `Fee-Bank-${randomUUID()}`, currencyId: currency.id, kind: "bank" } });
    const feesAccount = await prisma.account.findFirstOrThrow({ where: { code: "MARKETPLACE_FEES" } });
    const balanceBefore = await getAccountBalance(feesAccount.id);

    const result = await cancelOrder({
      orderId: order.id,
      reason: "customer changed mind",
      feeChargedAmount: 15,
      feeBeneficiary: "Fleek",
      payingAccountId: bank.id,
      actorUserId: user.id,
    });

    expect(result.orderFullyCancelled).toBe(true);
    expect(result.lines[0]!.undispatchedQuantityCancelled).toBe("8");
    expect(result.lines[0]!.alreadyDispatchedQuantity).toBe("0");

    const stockState = await prisma.stockState.findFirstOrThrow({ where: { costLayerId: candidate.costLayerId, state: "saleable" } });
    expect(stockState.onHandQty.toNumber()).toBe(8);
    expect(stockState.reservedQty.toNumber()).toBe(0);

    const balanceAfter = await getAccountBalance(feesAccount.id);
    expect(balanceAfter.minus(balanceBefore).toNumber()).toBe(15);

    const updatedOrder = await prisma.salesOrder.findUniqueOrThrow({ where: { id: order.id } });
    expect(updatedOrder.fulfilmentStatus).toBe("cancelled");

    const auditEvent = await prisma.auditEvent.findFirst({ where: { action: "cancel_order", entityId: order.id } });
    expect(auditEvent).toBeDefined();
  });

  it("reports the already-dispatched portion separately rather than silently skipping it, and never relabels the whole order", async () => {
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
    const line = order.lines[0]!;
    const { candidates } = await suggestAllocation({ productId: product.id, quantity: 10 });
    const candidate = candidates[0]!;
    await reserveStock({ orderLineId: line.id, costLayerId: candidate.costLayerId, gradeId: candidate.gradeId, binId: candidate.binId, quantity: 10 });
    const pick = await pickFromReservation({ orderLineId: line.id, costLayerId: candidate.costLayerId, gradeId: candidate.gradeId, binId: candidate.binId, quantity: 10, pickerUserId: user.id });
    const { shipmentLine } = await dispatchPickAllocation({ pickAllocationId: pick.id, quantity: 4, actorUserId: user.id });
    await postSaleDispatch(shipmentLine.id, user.id);

    const result = await cancelOrder({ orderId: order.id, reason: "partial cancel", actorUserId: user.id });

    expect(result.orderFullyCancelled).toBe(false);
    expect(result.lines[0]!.alreadyDispatchedQuantity).toBe("4");
    expect(result.lines[0]!.undispatchedQuantityCancelled).toBe("6");

    const updatedOrder = await prisma.salesOrder.findUniqueOrThrow({ where: { id: order.id } });
    expect(updatedOrder.fulfilmentStatus).not.toBe("cancelled");
  });
});
