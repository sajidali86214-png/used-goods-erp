import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma.js";
import { Decimal, sumDecimal } from "../../lib/money.js";
import { suggestAllocation, reserveStock } from "./reservationService.js";
import { pickFromReservation } from "./pickingService.js";
import { dispatchPickAllocation } from "./dispatchService.js";
import { postSaleDispatch } from "../finance/ledgerService.js";
import { recomputeOrderStage } from "./salesOrderService.js";

/**
 * The admin UI's day-to-day workflow is the simple QC/payment/fulfilment
 * status dropdowns, not the detailed reserve -> pick -> dispatch screens —
 * which meant revenue/COGS were never actually recognized for a real sale:
 * nothing ever called the real pipeline, so SALES_REVENUE/COGS stayed at
 * zero regardless of how many orders were marked "dispatched".
 *
 * This runs the real pipeline automatically, behind the simple dropdown,
 * whenever fulfilmentStatus is set to "dispatched" or "delivered": for each
 * mixed-grade ("none" requirement) line, it FIFO-allocates, reserves,
 * picks, and dispatches whatever's still outstanding, then posts each
 * resulting shipment line to the ledger — so the simple action still
 * produces a real, audited stock movement and a real ledger posting.
 *
 * Restricted-grade lines only need a human when the mix is genuinely
 * ambiguous — an allowed_set with more than one grade to choose from. An
 * allowed_set with exactly one grade, or an exact_composition (which
 * already states exactly how many of each grade), has nothing left to
 * decide, so those are allocated automatically too, grade-by-grade. Only
 * the genuinely ambiguous case is left for the detailed per-grade picker on
 * the order detail page. A line with insufficient saleable stock is simply
 * skipped (not fabricated) and reported back as unfulfilled, rather than
 * failing the whole status update.
 */
export async function autoFulfilAndDispatchOrder(
  orderId: string,
  actorUserId: string,
  options?: { skipLedgerPosting?: boolean }, // Fleek orders post revenue at QC, not at dispatch (docs/06-fleek-order-flow.md Part C2) — same pick/dispatch, just no postSaleDispatch call
  outerTx?: Prisma.TransactionClient,
) {
  const db: Prisma.TransactionClient = outerTx ? outerTx : (prisma as unknown as Prisma.TransactionClient);
  const order = await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, include: { lines: true } });

  const fulfilled: { lineId: string; quantity: string }[] = [];
  const skipped: { lineId: string; reason: string }[] = [];

  async function allocateAndDispatch(
    line: (typeof order.lines)[number],
    quantity: Decimal,
    allowedGradeIds: string[] | undefined,
  ): Promise<Decimal> {
    const { candidates } = await suggestAllocation({ productId: line.productId, quantity, allowedGradeIds }, outerTx);
    let dispatched = new Decimal(0);
    for (const candidate of candidates) {
      const reservation = await reserveStock(
        {
          orderLineId: line.id,
          costLayerId: candidate.costLayerId,
          gradeId: candidate.gradeId,
          binId: candidate.binId,
          quantity: candidate.quantity,
        },
        outerTx,
      );
      const pick = await pickFromReservation(
        {
          orderLineId: line.id,
          costLayerId: candidate.costLayerId,
          gradeId: candidate.gradeId,
          binId: candidate.binId,
          quantity: candidate.quantity,
          pickerUserId: actorUserId,
        },
        outerTx,
      );
      const { shipmentLine } = await dispatchPickAllocation(
        {
          pickAllocationId: pick.id,
          quantity: candidate.quantity,
          actorUserId,
        },
        outerTx,
      );
      if (!options?.skipLedgerPosting) {
        await postSaleDispatch(shipmentLine.id, actorUserId);
      }
      dispatched = dispatched.plus(candidate.quantity);
      void reservation;
    }
    return dispatched;
  }

  for (const line of order.lines) {
    const existingPicks = await db.pickAllocation.findMany({ where: { orderLineId: line.id } });

    if (line.gradeRequirementType === "exact_composition" && line.exactGradeQuantities) {
      const required = line.exactGradeQuantities as Record<string, string | number>;
      let lineDispatched = new Decimal(0);
      let lineRequired = new Decimal(0);
      for (const [gradeId, requiredQty] of Object.entries(required)) {
        const req = new Decimal(requiredQty);
        lineRequired = lineRequired.plus(req);
        const alreadyPickedForGrade = sumDecimal(existingPicks.filter((p) => p.gradeId === gradeId).map((p) => p.pickedQty));
        const remaining = req.minus(alreadyPickedForGrade);
        if (remaining.lessThanOrEqualTo(0)) continue;
        lineDispatched = lineDispatched.plus(await allocateAndDispatch(line, remaining, [gradeId]));
      }
      if (lineDispatched.greaterThan(0)) fulfilled.push({ lineId: line.id, quantity: lineDispatched.toString() });
      const alreadyPicked = sumDecimal(existingPicks.map((p) => p.pickedQty));
      if (alreadyPicked.plus(lineDispatched).lessThan(lineRequired)) {
        skipped.push({ lineId: line.id, reason: "not enough saleable stock in one or more required grades" });
      }
      continue;
    }

    if (line.gradeRequirementType === "allowed_set" && line.allowedGradeIds.length !== 1) {
      skipped.push({ lineId: line.id, reason: "restricted grade requirement — needs the detailed picker" });
      continue;
    }

    const allowedGradeIds = line.gradeRequirementType === "allowed_set" ? line.allowedGradeIds : undefined;
    const alreadyPicked = sumDecimal(existingPicks.map((p) => p.pickedQty));
    const remaining = line.quantity.minus(alreadyPicked);
    if (remaining.lessThanOrEqualTo(0)) continue;

    const { fulfilledQty } = await suggestAllocation({ productId: line.productId, quantity: remaining, allowedGradeIds }, outerTx);
    if (fulfilledQty.lessThanOrEqualTo(0)) {
      skipped.push({ lineId: line.id, reason: "no saleable stock available" });
      continue;
    }

    const lineDispatched = await allocateAndDispatch(line, remaining, allowedGradeIds);
    fulfilled.push({ lineId: line.id, quantity: lineDispatched.toString() });
    if (fulfilledQty.lessThan(remaining)) {
      skipped.push({ lineId: line.id, reason: `only ${fulfilledQty.toString()} of ${remaining.toString()} outstanding pieces had saleable stock` });
    }
  }

  // docs/07-fleek-flow-fixes.md Fix 7: a no-op for a Fleek order (its own
  // stage engine already owns `stage`) — for every other channel, this is
  // the one place a dispatch can move its tab (e.g. accepted -> dispatched).
  if (fulfilled.length > 0) await recomputeOrderStage(orderId);

  return { fulfilled, skipped };
}

/**
 * Reserves (never picks or dispatches) whatever's immediately available for
 * a freshly-created order, best-effort — called right after createDraftOrder
 * so "Booked Sales" and "reserved inventory" both update the moment an order
 * exists, per the owner's spec, without waiting for a separate manual
 * allocation step or the dispatch-triggering automation above. A line that
 * can't be (fully) reserved is simply left as-is and reported in `skipped` —
 * order creation itself never fails because of this, since the order is
 * still valid/bookable even when nothing is on hand for it yet.
 */
export async function autoReserveOrder(orderId: string): Promise<{
  reserved: { lineId: string; quantity: string }[];
  skipped: { lineId: string; reason: string }[];
}> {
  const order = await prisma.salesOrder.findUniqueOrThrow({ where: { id: orderId }, include: { lines: true } });

  const reserved: { lineId: string; quantity: string }[] = [];
  const skipped: { lineId: string; reason: string }[] = [];

  async function allocate(line: (typeof order.lines)[number], quantity: Decimal, allowedGradeIds: string[] | undefined): Promise<Decimal> {
    const { candidates } = await suggestAllocation({ productId: line.productId, quantity, allowedGradeIds });
    let reservedQty = new Decimal(0);
    for (const candidate of candidates) {
      await reserveStock({
        orderLineId: line.id,
        costLayerId: candidate.costLayerId,
        gradeId: candidate.gradeId,
        binId: candidate.binId,
        quantity: candidate.quantity,
      });
      reservedQty = reservedQty.plus(candidate.quantity);
    }
    return reservedQty;
  }

  for (const line of order.lines) {
    if (line.gradeRequirementType === "exact_composition" && line.exactGradeQuantities) {
      const required = line.exactGradeQuantities as Record<string, string | number>;
      let lineReserved = new Decimal(0);
      let lineRequired = new Decimal(0);
      for (const [gradeId, requiredQty] of Object.entries(required)) {
        const req = new Decimal(requiredQty);
        lineRequired = lineRequired.plus(req);
        lineReserved = lineReserved.plus(await allocate(line, req, [gradeId]));
      }
      if (lineReserved.greaterThan(0)) reserved.push({ lineId: line.id, quantity: lineReserved.toString() });
      if (lineReserved.lessThan(lineRequired)) {
        skipped.push({ lineId: line.id, reason: "not enough saleable stock in one or more required grades" });
      }
      continue;
    }

    if (line.gradeRequirementType === "allowed_set" && line.allowedGradeIds.length !== 1) {
      skipped.push({ lineId: line.id, reason: "restricted grade requirement — needs the detailed picker" });
      continue;
    }

    const allowedGradeIds = line.gradeRequirementType === "allowed_set" ? line.allowedGradeIds : undefined;
    const { fulfilledQty } = await suggestAllocation({ productId: line.productId, quantity: line.quantity, allowedGradeIds });
    if (fulfilledQty.lessThanOrEqualTo(0)) {
      skipped.push({ lineId: line.id, reason: "no saleable stock available" });
      continue;
    }

    const lineReserved = await allocate(line, line.quantity, allowedGradeIds);
    reserved.push({ lineId: line.id, quantity: lineReserved.toString() });
    if (fulfilledQty.lessThan(line.quantity)) {
      skipped.push({ lineId: line.id, reason: `only ${fulfilledQty.toString()} of ${line.quantity.toString()} ordered pieces had saleable stock` });
    }
  }

  return { reserved, skipped };
}
