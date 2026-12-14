import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/prisma.js";
import { seedSalesReferenceData, receiveSaleable } from "./salesHelpers.js";
import { createDraftOrder, confirmOrder, deriveOrderStatus } from "../src/modules/sales/salesOrderService.js";
import { suggestAllocation, reserveStock } from "../src/modules/sales/reservationService.js";
import { pickFromReservation } from "../src/modules/sales/pickingService.js";
import { dispatchPickAllocation } from "../src/modules/sales/dispatchService.js";
import { postSaleDispatch } from "../src/modules/finance/ledgerService.js";
import { createReturnRequest, createReturnRequestLine, getReturnRequestLineProgress, receiveReturnLine } from "../src/modules/sales/returnService.js";

afterAll(async () => {
  await prisma.$disconnect();
});

describe("ReturnRequestLine — expected (requested) vs. physically received", () => {
  it("tracks pending quantity across multiple partial receives, and rejects receiving past what was requested", async () => {
    const { bin, product, currency, gradeByCode, user, channel, customer } = await seedSalesReferenceData();
    const gradeA = gradeByCode.get("A")!;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: currency.id, gradeId: gradeA.id, unitPrice: 20, quantity: 6, actorUserId: user.id });

    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 6, unitPrice: 50 }],
    });
    await confirmOrder(order.id);
    const line = order.lines[0]!;
    const { candidates } = await suggestAllocation({ productId: product.id, quantity: 6 });
    const candidate = candidates[0]!;
    await reserveStock({ orderLineId: line.id, costLayerId: candidate.costLayerId, gradeId: candidate.gradeId, binId: candidate.binId, quantity: 6 });
    const pick = await pickFromReservation({ orderLineId: line.id, costLayerId: candidate.costLayerId, gradeId: candidate.gradeId, binId: candidate.binId, quantity: 6, pickerUserId: user.id });
    const { shipmentLine } = await dispatchPickAllocation({ pickAllocationId: pick.id, quantity: 6, actorUserId: user.id });
    await postSaleDispatch(shipmentLine.id, user.id);

    const orderWithLines = () => prisma.salesOrder.findUniqueOrThrow({ where: { id: order.id }, include: { lines: true } });
    const statusBeforeReturn = await deriveOrderStatus(await orderWithLines());
    expect(statusBeforeReturn).toBe("Fulfilled");

    const returnRequest = await createReturnRequest({ orderId: order.id, requestedByUserId: user.id });
    const claim = await createReturnRequestLine({
      returnRequestId: returnRequest.id,
      orderLineId: line.id,
      requestedQuantity: 5,
      reason: "customer says 5 are faulty",
    });

    let progress = await getReturnRequestLineProgress(claim.id);
    expect(progress.receivedQuantity.toNumber()).toBe(0);
    expect(progress.pendingQuantity.toNumber()).toBe(5);

    await receiveReturnLine({
      returnRequestId: returnRequest.id,
      returnRequestLineId: claim.id,
      orderLineId: line.id,
      costLayerId: candidate.costLayerId,
      sourcePickAllocationId: pick.id,
      originGradeId: candidate.gradeId,
      quantity: 3,
      actorUserId: user.id,
    });
    progress = await getReturnRequestLineProgress(claim.id);
    expect(progress.receivedQuantity.toNumber()).toBe(3);
    expect(progress.pendingQuantity.toNumber()).toBe(2);

    await receiveReturnLine({
      returnRequestId: returnRequest.id,
      returnRequestLineId: claim.id,
      orderLineId: line.id,
      costLayerId: candidate.costLayerId,
      sourcePickAllocationId: pick.id,
      originGradeId: candidate.gradeId,
      quantity: 2,
      actorUserId: user.id,
    });
    progress = await getReturnRequestLineProgress(claim.id);
    expect(progress.receivedQuantity.toNumber()).toBe(5);
    expect(progress.pendingQuantity.toNumber()).toBe(0);

    // The return doesn't retroactively change the order's own status — it's
    // still "Fulfilled" even with 5 of its 6 pieces now physically returned;
    // the return's own progress lives only in the Returns module.
    const statusAfterReturn = await deriveOrderStatus(await orderWithLines());
    expect(statusAfterReturn).toBe("Fulfilled");

    // A 6th piece is still within what was actually dispatched (6), but
    // exceeds this specific claim's requested 5 — must be rejected by the
    // new per-claim cap, not silently accepted just because stock allows it.
    await expect(
      receiveReturnLine({
        returnRequestId: returnRequest.id,
        returnRequestLineId: claim.id,
        orderLineId: line.id,
        costLayerId: candidate.costLayerId,
        sourcePickAllocationId: pick.id,
        originGradeId: candidate.gradeId,
        quantity: 1,
        actorUserId: user.id,
      }),
    ).rejects.toThrow(/still pending/);
  });
});
