import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma.js";
import { runSerializable } from "../../lib/transaction.js";
import { Decimal, assertNonNegative, sumDecimal } from "../../lib/money.js";
import { totalDispatchedForPick, totalDispatchedForLine } from "./dispatchService.js";
import { postCancellationFee } from "../finance/ledgerService.js";
import { recomputeOrderStage } from "./salesOrderService.js";

interface CancelInput {
  reservationId: string;
  quantity: Decimal | number;
  reason: string;
  actorUserId: string;
  feeChargedAmount?: Decimal | number;
  feeBeneficiary?: string;
  refundDueAmount?: Decimal | number;
  approvedByUserId?: string;
}

/**
 * Cancels up to `quantity` units of a reservation that have not yet been
 * dispatched (spec section 8: "Cancellation before dispatch releases
 * affected reservations. Cancellation after dispatch does not restore
 * warehouse inventory"). Splits the cancelled amount across whichever part
 * is still only reserved (never picked) and whichever part was picked but
 * not yet dispatched — acceptance test #9.
 */
export async function cancelReservedOrPickedQuantity(input: CancelInput, outerTx?: Prisma.TransactionClient) {
  const body = async (tx: Prisma.TransactionClient) => {
    const qty = new Decimal(input.quantity);

    const reservation = await tx.reservation.findUniqueOrThrow({
      where: { id: input.reservationId },
    });
    if (reservation.status === "released") {
      throw new Error("Reservation is already released");
    }

    const matchingPicks = await tx.pickAllocation.findMany({
      where: {
        orderLineId: reservation.orderLineId,
        costLayerId: reservation.costLayerId,
        gradeId: reservation.gradeId,
        binId: reservation.binId,
      },
    });
    const pickedAgainstReservation = sumDecimal(matchingPicks.map((p) => p.pickedQty));

    const dispatchedAmounts = await Promise.all(
      matchingPicks.map((p) => totalDispatchedForPick(p.id)),
    );
    const dispatchedAgainstReservation = sumDecimal(dispatchedAmounts);

    const cancellable = reservation.quantity.minus(dispatchedAgainstReservation);
    if (qty.greaterThan(cancellable)) {
      throw new Error(
        `Cannot cancel ${qty.toString()} — only ${cancellable.toString()} of this reservation is undispatched`,
      );
    }

    const pickedUndispatched = pickedAgainstReservation.minus(dispatchedAgainstReservation);
    const fromPicked = Decimal.min(qty, pickedUndispatched);
    const fromReservedUnpicked = qty.minus(fromPicked);

    const productId = (
      await tx.costLayer.findUniqueOrThrow({
        where: { id: reservation.costLayerId },
        include: { lot: true },
      })
    ).lot.productId;

    const saleableState = await tx.stockState.findUniqueOrThrow({
      where: {
        productId_gradeId_binId_costLayerId_state: {
          productId,
          gradeId: reservation.gradeId,
          binId: reservation.binId,
          costLayerId: reservation.costLayerId,
          state: "saleable",
        },
      },
    });

    if (fromPicked.greaterThan(0)) {
      // Reverse the pick: move on-hand back from picking -> saleable. The
      // reservation's hold on saleable.reservedQty was already released at
      // pick time, so it stays as-is — this quantity becomes available again.
      const pickingState = await tx.stockState.findUniqueOrThrow({
        where: {
          productId_gradeId_binId_costLayerId_state: {
            productId,
            gradeId: reservation.gradeId,
            binId: reservation.binId,
            costLayerId: reservation.costLayerId,
            state: "picking",
          },
        },
      });
      const pickingOnHandAfter = pickingState.onHandQty.minus(fromPicked);
      assertNonNegative(pickingOnHandAfter, "Cancellation would take picking-state on-hand negative");

      await tx.stockState.update({
        where: { id: pickingState.id },
        data: { onHandQty: pickingOnHandAfter, version: { increment: 1 } },
      });
      await tx.stockState.update({
        where: { id: saleableState.id },
        data: { onHandQty: saleableState.onHandQty.plus(fromPicked), version: { increment: 1 } },
      });
      await tx.stockMovement.create({
        data: {
          type: "release",
          productId,
          gradeId: reservation.gradeId,
          binId: reservation.binId,
          costLayerId: reservation.costLayerId,
          quantity: fromPicked,
          relatedDocumentType: "Reservation",
          relatedDocumentId: reservation.id,
          actorUserId: input.actorUserId,
        },
      });
    }

    if (fromReservedUnpicked.greaterThan(0)) {
      const reservedAfter = saleableState.reservedQty.minus(fromReservedUnpicked);
      assertNonNegative(reservedAfter, "Cancellation would take reservedQty negative");
      await tx.stockState.update({
        where: { id: saleableState.id },
        data: { reservedQty: reservedAfter, version: { increment: 1 } },
      });
      await tx.stockMovement.create({
        data: {
          type: "release",
          productId,
          gradeId: reservation.gradeId,
          binId: reservation.binId,
          costLayerId: reservation.costLayerId,
          quantity: fromReservedUnpicked,
          relatedDocumentType: "Reservation",
          relatedDocumentId: reservation.id,
          actorUserId: input.actorUserId,
        },
      });
    }

    const remainingReservationQty = reservation.quantity.minus(qty);
    await tx.reservation.update({
      where: { id: reservation.id },
      data: {
        quantity: remainingReservationQty,
        status: remainingReservationQty.isZero() ? "released" : reservation.status,
      },
    });

    const cancellation = await tx.cancellation.create({
      data: {
        orderLineId: reservation.orderLineId,
        qty,
        reason: input.reason,
        feeChargedAmount:
          input.feeChargedAmount !== undefined ? new Decimal(input.feeChargedAmount) : undefined,
        feeBeneficiary: input.feeBeneficiary,
        refundDueAmount:
          input.refundDueAmount !== undefined ? new Decimal(input.refundDueAmount) : undefined,
        approvedByUserId: input.approvedByUserId,
      },
    });

    return { cancellation, fromPicked, fromReservedUnpicked };
  };
  return outerTx ? body(outerTx) : runSerializable(body);
}

interface CancelOrderInput {
  orderId: string;
  reason: string;
  actorUserId: string;
  feeChargedAmount?: Decimal | number;
  feeBeneficiary?: string;
  payingAccountId?: string; // required if feeChargedAmount is given — which account the fee actually came out of
}

/**
 * The simple "Cancel Order" action: cancels every line's still-undispatched
 * reserved/picked quantity (reusing cancelReservedOrPickedQuantity's already
 * -correct per-reservation stock release, one call per active reservation),
 * and marks the whole order fulfilmentStatus="cancelled" only if NOTHING on
 * it had already shipped — a partial cancellation (some lines already
 * dispatched) never relabels the whole order, since that portion needs the
 * Returns flow instead, not a cancellation.
 */
export async function cancelOrder(input: CancelOrderInput) {
  const order = await prisma.salesOrder.findUniqueOrThrow({
    where: { id: input.orderId },
    include: { lines: { include: { reservations: true } } },
  });

  const lineResults: { lineId: string; orderedQuantity: string; alreadyDispatchedQuantity: string; undispatchedQuantityCancelled: string }[] = [];
  let firstAffectedLineId: string | null = null;
  let anyDispatched = false;

  for (const line of order.lines) {
    const dispatchedForLine = await totalDispatchedForLine(line.id);
    if (dispatchedForLine.greaterThan(0)) anyDispatched = true;

    let lineCancelled = new Decimal(0);
    for (const reservation of line.reservations) {
      if (reservation.status === "released" || reservation.quantity.lessThanOrEqualTo(0)) continue;
      const dispatchedForPicks = sumDecimal(
        await Promise.all(
          (await prisma.pickAllocation.findMany({ where: { orderLineId: line.id, costLayerId: reservation.costLayerId, gradeId: reservation.gradeId, binId: reservation.binId } })).map(
            (p) => totalDispatchedForPick(p.id),
          ),
        ),
      );
      const cancellable = reservation.quantity.minus(dispatchedForPicks);
      if (cancellable.lessThanOrEqualTo(0)) continue;

      const { cancellation } = await cancelReservedOrPickedQuantity({
        reservationId: reservation.id,
        quantity: cancellable,
        reason: input.reason,
        actorUserId: input.actorUserId,
      });
      lineCancelled = lineCancelled.plus(cancellable);
      if (!firstAffectedLineId) firstAffectedLineId = line.id;
      void cancellation;
    }

    lineResults.push({
      lineId: line.id,
      orderedQuantity: line.quantity.toString(),
      alreadyDispatchedQuantity: dispatchedForLine.toString(),
      undispatchedQuantityCancelled: lineCancelled.toString(),
    });
  }

  let feeCancellationId: string | null = null;
  const feeAmount = input.feeChargedAmount !== undefined ? new Decimal(input.feeChargedAmount) : null;
  if (feeAmount && feeAmount.greaterThan(0)) {
    if (!input.payingAccountId) {
      throw new Error("A paying account is required to record a cancellation fee");
    }
    const feeLineId = firstAffectedLineId ?? order.lines[0]?.id;
    if (!feeLineId) throw new Error("Cannot record a cancellation fee on an order with no lines");
    const feeCancellation = await prisma.cancellation.create({
      data: {
        orderLineId: feeLineId,
        qty: 0,
        reason: input.reason,
        feeChargedAmount: feeAmount,
        feeBeneficiary: input.feeBeneficiary,
      },
    });
    await postCancellationFee(feeCancellation.id, input.payingAccountId, input.actorUserId);
    feeCancellationId = feeCancellation.id;
  }

  // Only mark the whole order cancelled if nothing on it had already
  // shipped — otherwise leave fulfilmentStatus alone (it's a partial
  // cancellation; the dispatched portion belongs to the Returns flow).
  if (!anyDispatched) {
    await prisma.salesOrder.update({ where: { id: order.id }, data: { fulfilmentStatus: "cancelled" } });
  }

  await prisma.auditEvent.create({
    data: {
      actorUserId: input.actorUserId,
      action: "cancel_order",
      entityType: "SalesOrder",
      entityId: order.id,
      reason: input.reason,
      afterJson: { lines: lineResults, feeCancellationId, orderFullyCancelled: !anyDispatched },
    },
  });

  // docs/07-fleek-flow-fixes.md Fix 7: a no-op for a Fleek order (never
  // reaches this generic cancel path — it has its own cancelFleekOrder).
  await recomputeOrderStage(order.id);

  return { lines: lineResults, orderFullyCancelled: !anyDispatched, feeCancellationId };
}
