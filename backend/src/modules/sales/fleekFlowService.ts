/**
 * The Fleek order stage engine (docs/06-fleek-order-flow.md, Part C).
 * Fleek orders move through accepted -> dispatched -> awaiting_payout ->
 * in_transit -> delivered -> closed (or cancelled at various points),
 * tracked by SalesOrder.stage alone — the six legacy status fields are
 * never written to from here.
 *
 * Every function below reuses the existing reserve/pick/dispatch/ledger
 * primitives rather than reimplementing them: autoReserveOrder,
 * autoFulfilAndDispatchOrder, cancelReservedOrPickedQuantity, gradeTransfer,
 * postBalancedWithin, lockExchangeRate. The one genuinely new stock
 * primitive is receiveDispatchedStockBack (stockService.ts) — dispatch is a
 * one-way removal from the books (no surviving StockState row), so bringing
 * already-dispatched pieces back (a QC rejection, or a cancellation after
 * dispatch) needs its own reversal, which both C3 and C6 share.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma.js";
import { runSerializable } from "../../lib/transaction.js";
import { enterBranchContext } from "../../lib/branchContext.js";
import { Decimal, sumDecimal, assertEqual } from "../../lib/money.js";
import { autoReserveOrder, autoFulfilAndDispatchOrder } from "./fulfilmentAutomationService.js";
import { totalDispatchedForLine } from "./dispatchService.js";
import { cancelReservedOrPickedQuantity } from "./cancellationService.js";
import { releaseReservation } from "./reservationService.js";
import { receiveDispatchedStockBack, gradeTransfer } from "../stock/stockService.js";
import { controlAccount, postBalancedWithin, pkrCurrency, resolveOrderPkrRate, type LedgerEntryInput } from "../finance/ledgerService.js";
import { createRefund } from "./refundService.js";
import { createReturnRequest, createReturnRequestLine } from "./returnService.js";
import { computeOrderCostSummary, netUnitPriceAfterDiscount } from "./salesOrderService.js";

type FleekStage = "accepted" | "dispatched" | "awaiting_payout" | "in_transit" | "delivered" | "closed" | "cancelled";

async function loadFleekOrder(orderId: string, outerTx?: Prisma.TransactionClient) {
  const tx: Prisma.TransactionClient = outerTx ? outerTx : (prisma as unknown as Prisma.TransactionClient);
  const order = await tx.salesOrder.findUniqueOrThrow({ where: { id: orderId }, include: { lines: true } });
  const channel = await tx.salesChannel.findUniqueOrThrow({ where: { id: order.channelId } });
  if (channel.flowType !== "fleek") {
    throw new Error(`Order ${order.orderNumber}'s channel is not a Fleek channel`);
  }
  return order;
}

function assertStage(order: { orderNumber: string; stage: string }, expected: FleekStage) {
  if (order.stage !== expected) {
    throw new Error(`Order ${order.orderNumber} is at stage "${order.stage}", not "${expected}"`);
  }
}

/**
 * C1. The owner accepting a Fleek order: locks the GBP->PKR rate (the
 * latest daily-refreshed snapshot — Part F2's order form has no rate
 * field, so there's nothing for a seller to type in), locks
 * originalOrderValue/commissionPct/commissionAmountLocked so later
 * quantity edits can never move them, and auto-reserves stock. No ledger
 * posting. "accepted" is SalesOrder's default stage, so this doesn't
 * change `stage` — it fills in the locked values a freshly created Fleek
 * order doesn't have yet; calling it twice on the same order is rejected.
 */
export async function acceptFleekOrder(orderId: string, actorUserId: string) {
  const updated = await runSerializable(async (tx) => {
    const order = await tx.salesOrder.findUniqueOrThrow({ where: { id: orderId }, include: { lines: true } });
    const channel = await tx.salesChannel.findUniqueOrThrow({ where: { id: order.channelId } });
    if (channel.flowType !== "fleek") {
      throw new Error(`Order ${order.orderNumber}'s channel is not a Fleek channel`);
    }
    if (order.originalOrderValue !== null) {
      throw new Error(`Order ${order.orderNumber} has already been accepted`);
    }

    const pkr = await pkrCurrency(tx);
    let exchangeRateSnapshotId = order.exchangeRateSnapshotId;
    if (order.currencyId !== pkr.id && !exchangeRateSnapshotId) {
      const rate = await tx.exchangeRateSnapshot.findFirst({
        where: { fromCurrencyId: order.currencyId, toCurrencyId: pkr.id },
        orderBy: { capturedAt: "desc" },
      });
      if (!rate) {
        throw new Error(
          "No exchange rate has ever been fetched for this currency — run the daily refresh, or set one via PATCH /sales/orders/:id/exchange-rate, before accepting",
        );
      }
      const snapshot = await tx.exchangeRateSnapshot.create({
        data: {
          fromCurrencyId: order.currencyId,
          toCurrencyId: pkr.id,
          rate: rate.rate,
          source: "fleek order acceptance (latest daily rate)",
          isManualOverride: false,
        },
      });
      exchangeRateSnapshotId = snapshot.id;
    }

    const { subtotal: originalOrderValue } = computeOrderCostSummary(order);
    // docs/07-fleek-flow-fixes.md S3: a fixed commission used to be
    // ignored entirely — commissionType === "fixed" fell through to the
    // channel's default percentage instead of using commissionValue.
    let commissionPct: Decimal;
    let commissionAmountLocked: Decimal;
    if (order.commissionType === "fixed") {
      commissionPct = new Decimal(0);
      commissionAmountLocked = order.commissionValue ?? new Decimal(0);
    } else {
      commissionPct = order.commissionType === "percentage" ? order.commissionValue! : (channel.defaultCommissionPct ?? new Decimal(0));
      commissionAmountLocked = commissionPct.dividedBy(100).times(originalOrderValue);
    }

    const result = await tx.salesOrder.update({
      where: { id: order.id },
      data: { exchangeRateSnapshotId, originalOrderValue, commissionPct, commissionAmountLocked },
    });

    await tx.auditEvent.create({
      data: {
        actorUserId,
        action: "fleek_accept",
        entityType: "SalesOrder",
        entityId: order.id,
        afterJson: {
          originalOrderValue: originalOrderValue.toString(),
          commissionPct: commissionPct.toString(),
          commissionAmountLocked: commissionAmountLocked.toString(),
        },
      },
    });

    return result;
  });

  // Best-effort, same as the generic order-creation route — stock not being
  // available yet never blocks acceptance.
  let autoReservation: { reserved: { lineId: string; quantity: string }[]; skipped: { lineId: string; reason: string }[] } | undefined;
  try {
    autoReservation = await autoReserveOrder(updated.id);
  } catch {
    // ignore — the order is still validly accepted
  }

  return { order: updated, autoReservation };
}

/**
 * C2. Picks and dispatches whatever's available (reusing
 * autoFulfilAndDispatchOrder with skipLedgerPosting — revenue posts at QC,
 * not here).
 *
 * autoFulfilAndDispatchOrder always runs its own fresh suggestAllocation ->
 * reserveStock pass; it doesn't know how to pick up an existing reservation.
 * acceptFleekOrder's autoReserveOrder (C1) already reserved this stock, so
 * without releasing that first, suggestAllocation would see it as
 * unavailable (reservedQty already equals onHandQty) and dispatch nothing.
 * Releasing the order's own reservations immediately before re-allocating
 * them is a no-op on the actual stock outcome — nothing else can claim the
 * same FIFO layer in between — it only means dispatch creates its own fresh
 * Reservation/Pick rows rather than reusing Accept's.
 *
 * docs/07-fleek-flow-fixes.md Fix 3, confirmed with the owner: a stock
 * shortfall is not a hard block — we ship whatever's available and record a
 * Cancellation for the missing quantity on that line. A line that's
 * ambiguous for a different reason (a restricted grade requirement with
 * more than one choice) still blocks the whole dispatch, since the stock
 * genuinely exists and a human needs to use the Advanced picker rather than
 * have the system guess or write it off.
 */
export async function dispatchFleekOrder(orderId: string, actorUserId: string) {
  return runSerializable(async (tx) => {
    const order = await loadFleekOrder(orderId, tx);

    // Same-value CAS (Fix 2): claims exclusivity without assuming the final
    // stage, since whether this ends at "dispatched" or "cancelled" depends
    // on how much stock turns out to be available below.
    const moved = await tx.salesOrder.updateMany({ where: { id: orderId, stage: "accepted" }, data: { stage: "accepted" } });
    if (moved.count !== 1) {
      throw new Error(`Order ${order.orderNumber} is no longer at stage "accepted" — refresh the page`);
    }

    for (const line of order.lines) {
      const reservations = await tx.reservation.findMany({ where: { orderLineId: line.id, status: { not: "released" } } });
      for (const reservation of reservations) {
        await releaseReservation(reservation.id, tx);
      }
    }

    const { fulfilled, skipped } = await autoFulfilAndDispatchOrder(orderId, actorUserId, { skipLedgerPosting: true }, tx);

    const pickerBlocked = skipped.filter((s) => s.reason.includes("needs the detailed picker"));
    if (pickerBlocked.length > 0) {
      const details = order.lines
        .map((line) => {
          const reason = skipped.find((s) => s.lineId === line.id)?.reason;
          if (!reason) return null;
          const available = fulfilled.find((f) => f.lineId === line.id)?.quantity ?? "0";
          return `line ${line.id} (ordered ${line.quantity.toString()}, available ${available}): ${reason}`;
        })
        .filter((x): x is string => x !== null);
      throw new Error(`Nothing could be dispatched: ${details.join("; ")} — use the Advanced picker for the restricted-grade line(s)`);
    }

    for (const line of order.lines) {
      const reason = skipped.find((s) => s.lineId === line.id)?.reason;
      if (!reason) continue;
      const dispatchedQty = fulfilled.find((f) => f.lineId === line.id)?.quantity;
      const shortfall = line.quantity.minus(dispatchedQty ? new Decimal(dispatchedQty) : new Decimal(0));
      if (shortfall.lessThanOrEqualTo(0)) continue;
      await tx.cancellation.create({
        data: { orderLineId: line.id, qty: shortfall, reason: `Fleek dispatch shortfall: ${reason}` },
      });
    }

    const totalDispatched = sumDecimal(fulfilled.map((f) => new Decimal(f.quantity)));
    const finalStage: FleekStage = totalDispatched.greaterThan(0) ? "dispatched" : "cancelled";
    await tx.salesOrder.update({ where: { id: orderId }, data: { stage: finalStage } });

    await tx.auditEvent.create({
      data: { actorUserId, action: "fleek_dispatch", entityType: "SalesOrder", entityId: orderId, afterJson: { fulfilled, skipped, stage: finalStage } },
    });

    const updated = await tx.salesOrder.findUniqueOrThrow({ where: { id: orderId } });
    return { order: updated, fulfilled, skipped };
  });
}

interface QcResultLineInput {
  orderLineId: string;
  keptQty: Decimal | number;
}

/**
 * C3. Records a QC result for a dispatched order. Rejected quantity per
 * line is taken from whichever shipment lines were dispatched LAST first
 * (the owner's choice when a line was dispatched across more than one
 * cost layer) — kept value/COGS are whatever's left after that.
 *
 * Postings (PKR at the order's locked rate, GBP kept as a memo):
 *   Dr FLEEK_RECEIVABLE / Cr SALES_REVENUE — the kept value.
 *   Dr MARKETPLACE_COMMISSION / Cr FLEEK_RECEIVABLE — the FULL locked
 *     commission, even on a partial approval. Skipped entirely on a full
 *     rejection (C6 handles any fee instead).
 *   Dr COGS / Cr INVENTORY — cost of kept pieces only.
 */
export async function recordQcResult(orderId: string, lines: QcResultLineInput[], actorUserId: string) {
  return runSerializable(async (tx) => {
    const order = await loadFleekOrder(orderId, tx);
    const guard = await tx.salesOrder.updateMany({ where: { id: orderId, stage: "dispatched" }, data: { stage: "dispatched" } });
    if (guard.count !== 1) {
      throw new Error(`Order ${order.orderNumber} is no longer at stage "dispatched" — refresh the page`);
    }

    const pkr = await tx.currency.findUniqueOrThrow({ where: { code: "PKR" } });

    let totalKeptValueNative = new Decimal(0);
    let totalCogsPkr = new Decimal(0);
    let totalKeptQty = new Decimal(0);
    let totalRejectedQty = new Decimal(0);
    const qcResultLinesData: { orderLineId: string; dispatchedQty: Decimal; keptQty: Decimal; rejectedQty: Decimal }[] = [];
    const rejectionMoves: { orderLineId: string; costLayerId: string; qty: Decimal }[] = [];

    for (const input of lines) {
      const orderLine = await tx.salesOrderLine.findUniqueOrThrow({ where: { id: input.orderLineId } });
      const dispatchedQty = await totalDispatchedForLine(input.orderLineId);
      const keptQty = new Decimal(input.keptQty);
      if (keptQty.lessThan(0) || keptQty.greaterThan(dispatchedQty)) {
        throw new Error(`Line ${input.orderLineId}: keptQty must be between 0 and the dispatched quantity (${dispatchedQty.toString()})`);
      }
      const rejectedQty = dispatchedQty.minus(keptQty);

      const netUnitPrice = netUnitPriceAfterDiscount(
        orderLine.unitPrice ?? new Decimal(0),
        orderLine.quantity,
        orderLine.discountType,
        orderLine.discountValue,
      );
      totalKeptValueNative = totalKeptValueNative.plus(keptQty.times(netUnitPrice));

      const shipmentLines = await tx.shipmentLine.findMany({
        where: { orderLineId: input.orderLineId },
        include: { pickAllocation: { include: { costLayer: true } }, shipment: true },
        orderBy: { shipment: { createdAt: "desc" } }, // last-dispatched first
      });

      let remainingToReject = rejectedQty;
      for (const sl of shipmentLines) {
        if (!sl.pickAllocation) continue;
        const rejectFromThis = Decimal.min(sl.quantity, remainingToReject);
        const keepFromThis = sl.quantity.minus(rejectFromThis);
        if (keepFromThis.greaterThan(0)) {
          totalCogsPkr = totalCogsPkr.plus(keepFromThis.times(sl.pickAllocation.costLayer.unitCost));
        }
        if (rejectFromThis.greaterThan(0)) {
          rejectionMoves.push({ orderLineId: input.orderLineId, costLayerId: sl.pickAllocation.costLayerId, qty: rejectFromThis });
          remainingToReject = remainingToReject.minus(rejectFromThis);
        }
      }
      assertEqual(remainingToReject, new Decimal(0), `Line ${input.orderLineId}: could not find ${rejectedQty.toString()} dispatched pieces to reject`);

      qcResultLinesData.push({ orderLineId: input.orderLineId, dispatchedQty, keptQty, rejectedQty });
      totalKeptQty = totalKeptQty.plus(keptQty);
      totalRejectedQty = totalRejectedQty.plus(rejectedQty);
    }

    const qcResult = totalRejectedQty.isZero() ? "all_approved" : totalKeptQty.isZero() ? "rejected" : "partly_approved";

    // Everything from here on shares this one transaction (docs/07-fleek-
    // flow-fixes.md Fix 2) — a failure anywhere below rolls back the stock
    // moves, the QC line records and the ledger posting together.
    for (const move of rejectionMoves) {
      await receiveDispatchedStockBack(
        {
          costLayerId: move.costLayerId,
          quantity: move.qty,
          destinationState: "returning_from_fleek",
          actorUserId,
          relatedDocumentType: "SalesOrder",
          relatedDocumentId: orderId,
        },
        tx,
      );
      await tx.fleekReturnBatch.create({
        data: { orderId, orderLineId: move.orderLineId, costLayerId: move.costLayerId, qty: move.qty, source: "qc_rejection" },
      });
    }

    await tx.qcResultLine.createMany({ data: qcResultLinesData.map((l) => ({ ...l, orderId })) });

    if (qcResult !== "rejected") {
      const rate = await resolveOrderPkrRate(tx, order, pkr.id);
      const keptValuePkr = totalKeptValueNative.times(rate);

      const fleekReceivable = await controlAccount(tx, "FLEEK_RECEIVABLE");
      const salesRevenue = await controlAccount(tx, "SALES_REVENUE");
      const marketplaceCommission = await controlAccount(tx, "MARKETPLACE_COMMISSION");
      const costOfGoodsSold = await controlAccount(tx, "COGS");
      const inventory = await controlAccount(tx, "INVENTORY");

      const entries: LedgerEntryInput[] = [
        {
          accountId: fleekReceivable.id,
          direction: "debit" as const,
          amount: keptValuePkr,
          currencyId: pkr.id,
          foreignAmount: totalKeptValueNative,
          foreignCurrencyId: order.currencyId,
          exchangeRate: rate,
        },
        {
          accountId: salesRevenue.id,
          direction: "credit" as const,
          amount: keptValuePkr,
          currencyId: pkr.id,
          foreignAmount: totalKeptValueNative,
          foreignCurrencyId: order.currencyId,
          exchangeRate: rate,
        },
      ];
      if (order.commissionAmountLocked && order.commissionAmountLocked.greaterThan(0)) {
        const commissionPkr = order.commissionAmountLocked.times(rate);
        entries.push(
          {
            accountId: marketplaceCommission.id,
            direction: "debit" as const,
            amount: commissionPkr,
            currencyId: pkr.id,
            foreignAmount: order.commissionAmountLocked,
            foreignCurrencyId: order.currencyId,
            exchangeRate: rate,
          },
          {
            accountId: fleekReceivable.id,
            direction: "credit" as const,
            amount: commissionPkr,
            currencyId: pkr.id,
            foreignAmount: order.commissionAmountLocked,
            foreignCurrencyId: order.currencyId,
            exchangeRate: rate,
          },
        );
      }
      if (totalCogsPkr.greaterThan(0)) {
        entries.push(
          { accountId: costOfGoodsSold.id, direction: "debit" as const, amount: totalCogsPkr, currencyId: pkr.id },
          { accountId: inventory.id, direction: "credit" as const, amount: totalCogsPkr, currencyId: pkr.id },
        );
      }

      await postBalancedWithin(tx, { relatedDocumentType: "SalesOrderQc", relatedDocumentId: orderId, actorUserId, entries });
    }

    const newStage: FleekStage = qcResult === "rejected" ? "cancelled" : "awaiting_payout";
    const updated = await tx.salesOrder.update({
      where: { id: orderId },
      data: { stage: newStage, qcResult, qcAt: new Date() },
    });

    await tx.auditEvent.create({
      data: {
        actorUserId,
        action: "fleek_qc_result",
        entityType: "SalesOrder",
        entityId: orderId,
        afterJson: { qcResult, totalKeptQty: totalKeptQty.toString(), totalRejectedQty: totalRejectedQty.toString() },
      },
    });

    return { order: updated, qcResult, totalKeptQty, totalRejectedQty };
  });
}

interface ReceiveReturnedPiecesGradeInput {
  gradeId: string;
  binId: string;
  qty: Decimal | number;
}

interface ReceiveReturnedPiecesInput {
  orderLineId: string;
  grades: ReceiveReturnedPiecesGradeInput[];
}

/**
 * C4. Grades pieces returning from Fleek back to saleable, at their
 * original cost — QC rejections and cancellations after dispatch both
 * leave a FleekReturnBatch row (docs/07-fleek-flow-fixes.md Fix 4) tracking
 * exactly how many pieces, from which cost layer, belong to THIS order's
 * line. Draining is scoped to this order's own batches (oldest first), so
 * one order can never take another order's returning pieces even when
 * they share a cost layer; any quantity up to what's outstanding is
 * allowed (gradeTransfer's allowPartialSource), and a single call can
 * split the pieces across several grades.
 */
export async function receiveReturnedPieces(orderId: string, lines: ReceiveReturnedPiecesInput[], actorUserId: string) {
  return runSerializable(async (tx) => {
    for (const input of lines) {
      const totalRequested = sumDecimal(input.grades.map((g) => new Decimal(g.qty)));

      const batches = await tx.fleekReturnBatch.findMany({
        where: { orderId, orderLineId: input.orderLineId },
        orderBy: { createdAt: "asc" },
      });
      const queue = batches
        .map((b) => ({ id: b.id, costLayerId: b.costLayerId, remaining: b.qty.minus(b.receivedQty) }))
        .filter((b) => b.remaining.greaterThan(0));
      const outstanding = sumDecimal(queue.map((b) => b.remaining));
      if (totalRequested.greaterThan(outstanding)) {
        throw new Error(`Only ${outstanding.toString()} of this line's returning pieces are still outstanding`);
      }

      const receivedByBatch = new Map<string, Decimal>();
      for (const grade of input.grades) {
        let need = new Decimal(grade.qty);
        while (need.greaterThan(0)) {
          const batch = queue[0]!;
          const take = Decimal.min(need, batch.remaining);
          await gradeTransfer(
            {
              sourceCostLayerId: batch.costLayerId,
              splits: [{ gradeId: grade.gradeId, binId: grade.binId, quantity: take }],
              actorUserId,
              sourceState: "returning_from_fleek",
              destinationState: "saleable",
              allowPartialSource: true,
            },
            tx,
          );
          receivedByBatch.set(batch.id, (receivedByBatch.get(batch.id) ?? new Decimal(0)).plus(take));
          batch.remaining = batch.remaining.minus(take);
          need = need.minus(take);
          if (batch.remaining.lessThanOrEqualTo(0)) queue.shift();
        }
      }

      for (const [batchId, received] of receivedByBatch) {
        const batch = batches.find((b) => b.id === batchId)!;
        await tx.fleekReturnBatch.update({ where: { id: batchId }, data: { receivedQty: batch.receivedQty.plus(received) } });
      }
    }

    await tx.auditEvent.create({
      data: {
        actorUserId,
        action: "fleek_receive_returned_pieces",
        entityType: "SalesOrder",
        entityId: orderId,
        afterJson: {
          lines: lines.map((l) => ({
            orderLineId: l.orderLineId,
            grades: l.grades.map((g) => ({ gradeId: g.gradeId, binId: g.binId, qty: new Decimal(g.qty).toString() })),
          })),
        },
      },
    });

    return tx.fleekReturnBatch.findMany({ where: { orderId } });
  });
}

interface FleekPayoutLineInput {
  orderId?: string;
  type: "order_settlement" | "shipping" | "refund_deduction" | "cancellation_fee" | "other_deduction";
  amountGbp: Decimal | number;
  differenceReason?: string; // order_settlement only (Fix 5): required when amountGbp doesn't match the expected amount
}

const PAYOUT_RATE_MAX_AGE_DAYS = 3;

/**
 * C5. Records a Fleek GBP remittance covering one or more orders and
 * deductions. Each line's amountGbp is SIGNED per the schema: positive for
 * order_settlement (money Fleek pays us), negative for every other type
 * (shipping/refund_deduction/cancellation_fee/other_deduction — all
 * reduce what Fleek pays). Worked example (Part E): a £110 order_settlement
 * line plus a -£14 shipping line sum to the real £96 payout.
 *
 * Each line's "PKR value it was booked at" is its own order's amount
 * converted at THAT order's own locked rate (the same rate its
 * FLEEK_RECEIVABLE entries were originally posted at) — order_settlement
 * and shipping lines post against FLEEK_RECEIVABLE now; refund_deduction
 * and cancellation_fee lines were already posted earlier (C8/C6) and are
 * cleared here as memos only. The cash side posts at the payout-date rate,
 * with the gap between the two going to FX_GAIN_LOSS.
 *
 * Flagged in docs/06-fleek-order-flow.md's own "Open points to confirm
 * with the owner before go-live" — this FX treatment needs accountant
 * sign-off before relying on it in production.
 */
export async function recordFleekPayout(
  params: {
    payoutDate: Date;
    amountGbp: Decimal | number;
    receivingAccountId: string;
    reference?: string;
    notes?: string;
    lines: FleekPayoutLineInput[];
    manualRateGbpToPkr?: Decimal | number; // required when no snapshot exists within PAYOUT_RATE_MAX_AGE_DAYS of payoutDate
    manualRateReason?: string;
  },
  actorUserId: string,
) {
  const amountGbp = new Decimal(params.amountGbp);
  const lineAmounts = params.lines.map((l) => new Decimal(l.amountGbp));
  const linesTotal = sumDecimal(lineAmounts);
  if (!linesTotal.equals(amountGbp)) {
    throw new Error(
      `Payout lines total ${linesTotal.toString()} but the payout amount is ${amountGbp.toString()} — difference ${amountGbp.minus(linesTotal).toString()}`,
    );
  }

  return runSerializable(async (tx) => {
    const pkr = await pkrCurrency(tx);
    const gbp = await tx.currency.findUniqueOrThrow({ where: { code: "GBP" } });
    const receivingAccount = await tx.account.findUniqueOrThrow({ where: { id: params.receivingAccountId } });
    // docs/07-fleek-flow-fixes.md Fix 5: Fleek payouts are always GBP.
    if (receivingAccount.currencyId !== gbp.id) {
      throw new Error("The receiving account must be a GBP account — Fleek always pays in GBP");
    }

    // docs/07-fleek-flow-fixes.md Fix 5: use the rate captured on, or
    // closest before, payoutDate — not just whatever's latest — so a
    // payout entered late doesn't get today's rate.
    let payoutRateSnapshot = await tx.exchangeRateSnapshot.findFirst({
      where: { fromCurrencyId: receivingAccount.currencyId, toCurrencyId: pkr.id, capturedAt: { lte: params.payoutDate } },
      orderBy: { capturedAt: "desc" },
    });
    const maxAgeMs = PAYOUT_RATE_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
    const tooOld = payoutRateSnapshot && params.payoutDate.getTime() - payoutRateSnapshot.capturedAt.getTime() > maxAgeMs;
    if (!payoutRateSnapshot || tooOld) {
      if (params.manualRateGbpToPkr === undefined) {
        throw new Error(
          `No exchange rate within ${PAYOUT_RATE_MAX_AGE_DAYS} days of ${params.payoutDate.toISOString().slice(0, 10)} — provide manualRateGbpToPkr`,
        );
      }
      if (!params.manualRateReason) {
        throw new Error("manualRateReason is required when providing a manual exchange rate");
      }
      payoutRateSnapshot = await tx.exchangeRateSnapshot.create({
        data: {
          fromCurrencyId: receivingAccount.currencyId,
          toCurrencyId: pkr.id,
          rate: new Decimal(params.manualRateGbpToPkr),
          source: "fleek payout (manual override)",
          isManualOverride: true,
          overrideReason: params.manualRateReason,
          overrideByUserId: actorUserId,
          capturedAt: params.payoutDate,
        },
      });
    }

    const payout = await tx.fleekPayout.create({
      data: {
        payoutDate: params.payoutDate,
        amountGbp,
        receivingAccountId: params.receivingAccountId,
        exchangeRateSnapshotId: payoutRateSnapshot.id,
        reference: params.reference,
        notes: params.notes,
      },
    });

    const fleekReceivable = await controlAccount(tx, "FLEEK_RECEIVABLE");
    const shippingExpense = await controlAccount(tx, "SHIPPING_EXPENSE");
    const marketplaceFees = await controlAccount(tx, "MARKETPLACE_FEES");
    const fxGainLoss = await controlAccount(tx, "FX_GAIN_LOSS");

    // Net PKR value actually cleared by the cash entry below: order_settlement
    // ADDS (it's the receivable being paid off); shipping/refund_deduction/
    // cancellation_fee SUBTRACT, since each already posted its own
    // FLEEK_RECEIVABLE credit separately (shipping just now, the other two
    // earlier at C8/C6) — counting them again here would double-credit the
    // same reduction.
    let bookedTotalPkr = new Decimal(0);

    for (let i = 0; i < params.lines.length; i++) {
      const line = params.lines[i]!;
      const lineAmountGbp = lineAmounts[i]!; // signed: plus is money to us, minus is a deduction

      const createdLine = await tx.fleekPayoutLine.create({
        data: { payoutId: payout.id, orderId: line.orderId, type: line.type, amountGbp: lineAmountGbp },
      });

      if (line.type === "order_settlement") {
        if (!line.orderId) throw new Error("order_settlement line requires an orderId");
        if (lineAmountGbp.lessThanOrEqualTo(0)) throw new Error("order_settlement amount must be positive (it's money Fleek pays us)");
        const order = await tx.salesOrder.findUniqueOrThrow({ where: { id: line.orderId } });
        if (order.stage !== "awaiting_payout") {
          throw new Error(`Order ${order.orderNumber} is not awaiting payout (stage: ${order.stage})`);
        }
        const rate = await resolveOrderPkrRate(tx, order, pkr.id);

        // docs/07-fleek-flow-fixes.md Fix 5: check the entered amount
        // against what's actually owed (kept value minus locked commission)
        // instead of trusting whatever was typed.
        const keptValue = await computeOrderSettlementExpectedGbp(tx, order.id);
        const expectedAmountGbp = keptValue.minus(order.commissionAmountLocked ?? new Decimal(0));
        const differenceGbp = lineAmountGbp.minus(expectedAmountGbp);
        if (!differenceGbp.isZero() && !line.differenceReason) {
          throw new Error(
            `Order ${order.orderNumber}: entered amount ${lineAmountGbp.toString()} differs from the expected ${expectedAmountGbp.toString()} — a differenceReason is required`,
          );
        }
        await tx.fleekPayoutLine.update({
          where: { id: createdLine.id },
          data: { expectedAmountGbp, differenceGbp, differenceReason: differenceGbp.isZero() ? null : line.differenceReason },
        });
        if (!differenceGbp.isZero()) {
          const differencePkr = differenceGbp.abs().times(rate);
          const salesRevenue = await controlAccount(tx, "SALES_REVENUE");
          await postBalancedWithin(tx, {
            relatedDocumentType: "SalesOrderFleekPayoutDifference",
            relatedDocumentId: order.id,
            actorUserId,
            entries:
              differenceGbp.lessThan(0)
                ? [
                    { accountId: marketplaceFees.id, direction: "debit", amount: differencePkr, currencyId: pkr.id },
                    { accountId: fleekReceivable.id, direction: "credit", amount: differencePkr, currencyId: pkr.id },
                  ]
                : [
                    { accountId: fleekReceivable.id, direction: "debit", amount: differencePkr, currencyId: pkr.id },
                    { accountId: salesRevenue.id, direction: "credit", amount: differencePkr, currencyId: pkr.id },
                  ],
          });
        }

        bookedTotalPkr = bookedTotalPkr.plus(lineAmountGbp.times(rate));
        await tx.salesOrder.update({ where: { id: order.id }, data: { stage: "in_transit" } });
      } else if (line.type === "shipping") {
        if (!line.orderId) throw new Error("shipping line requires an orderId");
        if (lineAmountGbp.greaterThanOrEqualTo(0)) throw new Error("shipping amount must be negative (it's a deduction)");
        const magnitude = lineAmountGbp.negated();
        const order = await tx.salesOrder.findUniqueOrThrow({ where: { id: line.orderId } });
        if (order.bundleType === "direct") {
          throw new Error(`Order ${order.orderNumber} is a direct bundle — the customer pays Fleek directly, so no shipping line can be posted against it`);
        }
        const rate = await resolveOrderPkrRate(tx, order, pkr.id);
        const shippingPkr = magnitude.times(rate);
        bookedTotalPkr = bookedTotalPkr.minus(shippingPkr);
        await tx.salesOrder.update({ where: { id: order.id }, data: { actualShipping: magnitude } });
        await postBalancedWithin(tx, {
          relatedDocumentType: "SalesOrderFleekShipping",
          relatedDocumentId: order.id,
          actorUserId,
          entries: [
            {
              accountId: shippingExpense.id,
              direction: "debit",
              amount: shippingPkr,
              currencyId: pkr.id,
              foreignAmount: magnitude,
              foreignCurrencyId: order.currencyId,
              exchangeRate: rate,
            },
            {
              accountId: fleekReceivable.id,
              direction: "credit",
              amount: shippingPkr,
              currencyId: pkr.id,
              foreignAmount: magnitude,
              foreignCurrencyId: order.currencyId,
              exchangeRate: rate,
            },
          ],
        });
      } else if (line.type === "refund_deduction") {
        if (!line.orderId) throw new Error("refund_deduction line requires an orderId");
        if (lineAmountGbp.greaterThanOrEqualTo(0)) throw new Error("refund_deduction amount must be negative (it's a deduction)");
        const magnitude = lineAmountGbp.negated();
        const refund = await tx.refund.findFirstOrThrow({
          where: { orderId: line.orderId, settledBy: "fleek_deduction", status: { in: ["pending", "partially_refunded"] } },
        });
        // docs/07-fleek-flow-fixes.md Fix 5: a deduction can't clear more
        // than what's actually owed; deducting less than the full amount
        // leaves the remainder pending for a later payout.
        if (magnitude.greaterThan(refund.amount)) {
          throw new Error(`Cannot deduct ${magnitude.toString()} — only ${refund.amount.toString()} of this refund is outstanding`);
        }
        const order = await tx.salesOrder.findUniqueOrThrow({ where: { id: line.orderId } });
        const rate = await resolveOrderPkrRate(tx, order, pkr.id);
        bookedTotalPkr = bookedTotalPkr.minus(magnitude.times(rate));
        const remaining = refund.amount.minus(magnitude);
        await tx.refund.update({
          where: { id: refund.id },
          data: remaining.isZero() ? { status: "refunded", paidAt: new Date() } : { amount: remaining, status: "partially_refunded" },
        });
      } else if (line.type === "cancellation_fee") {
        if (!line.orderId) throw new Error("cancellation_fee line requires an orderId");
        if (lineAmountGbp.greaterThanOrEqualTo(0)) throw new Error("cancellation_fee amount must be negative (it's a deduction)");
        const magnitude = lineAmountGbp.negated();
        const order = await tx.salesOrder.findUniqueOrThrow({ where: { id: line.orderId } });
        // docs/07-fleek-flow-fixes.md Fix 5: must equal the fee actually
        // posted at cancellation (stored directly on the order), not just
        // whatever's typed here.
        if (!order.cancellationFeeGbp || !magnitude.equals(order.cancellationFeeGbp)) {
          throw new Error(
            `Order ${order.orderNumber}: cancellation fee entered (${magnitude.toString()}) does not match the fee posted at cancellation (${order.cancellationFeeGbp?.toString() ?? "0"})`,
          );
        }
        const rate = await resolveOrderPkrRate(tx, order, pkr.id);
        bookedTotalPkr = bookedTotalPkr.minus(magnitude.times(rate));
        // Already posted at cancellation time (C6) — this line just clears it against a real payout.
      } else {
        if (lineAmountGbp.greaterThanOrEqualTo(0)) throw new Error("other_deduction amount must be negative (it's a deduction)");
        const magnitude = lineAmountGbp.negated();
        const otherPkr = magnitude.times(payoutRateSnapshot.rate);
        bookedTotalPkr = bookedTotalPkr.minus(otherPkr);
        await postBalancedWithin(tx, {
          relatedDocumentType: "FleekPayoutLineOther",
          relatedDocumentId: `${payout.id}-${i}`,
          actorUserId,
          entries: [
            {
              accountId: marketplaceFees.id,
              direction: "debit",
              amount: otherPkr,
              currencyId: pkr.id,
              foreignAmount: magnitude,
              foreignCurrencyId: receivingAccount.currencyId,
              exchangeRate: payoutRateSnapshot.rate,
            },
            { accountId: fleekReceivable.id, direction: "credit", amount: otherPkr, currencyId: pkr.id },
          ],
        });
      }
    }

    const cashPkr = amountGbp.times(payoutRateSnapshot.rate);
    const fxDifference = cashPkr.minus(bookedTotalPkr);

    const cashEntries: LedgerEntryInput[] = [
      {
        accountId: params.receivingAccountId,
        direction: "debit",
        amount: cashPkr,
        currencyId: pkr.id,
        foreignAmount: amountGbp,
        foreignCurrencyId: receivingAccount.currencyId,
        exchangeRate: payoutRateSnapshot.rate,
      },
      { accountId: fleekReceivable.id, direction: "credit", amount: bookedTotalPkr, currencyId: pkr.id },
    ];
    if (!fxDifference.isZero()) {
      if (fxDifference.greaterThan(0)) {
        cashEntries.push({ accountId: fxGainLoss.id, direction: "credit", amount: fxDifference, currencyId: pkr.id });
      } else {
        cashEntries.push({ accountId: fxGainLoss.id, direction: "debit", amount: fxDifference.negated(), currencyId: pkr.id });
      }
    }

    await postBalancedWithin(tx, { relatedDocumentType: "FleekPayout", relatedDocumentId: payout.id, actorUserId, entries: cashEntries });

    return payout;
  });
}

/**
 * C6. Cancels a Fleek order. Allowed at "accepted" (releases reservations),
 * "dispatched" (moves the dispatched pieces to returning_from_fleek, same
 * mechanism as a QC rejection), or as a fee-only follow-up after
 * recordQcResult already moved the order to "cancelled" with
 * qcResult = "rejected" (stock was already handled there). Never posts
 * commission.
 */
export async function cancelFleekOrder(orderId: string, params: { feeGbp?: Decimal | number; reason: string }, actorUserId: string) {
  return runSerializable(async (tx) => {
    const order = await loadFleekOrder(orderId, tx);

    const alreadyCancelledFromQcRejection = order.stage === "cancelled" && order.qcResult === "rejected";
    if (!alreadyCancelledFromQcRejection && order.stage !== "accepted" && order.stage !== "dispatched") {
      throw new Error(`Order ${order.orderNumber} cannot be cancelled from stage "${order.stage}"`);
    }

    if (alreadyCancelledFromQcRejection) {
      // Unlike the accepted/dispatched paths, nothing about the order's
      // stage changes here to block a repeat call — it was already
      // "cancelled" and stays that way. Without this check, a second
      // fee-only call would post the cancellation fee a second time. Both
      // the check and the fee posting below run in this same serializable
      // transaction, so two concurrent fee-only calls can't both pass it.
      const alreadyFeeCharged = await tx.auditEvent.findFirst({ where: { action: "fleek_cancel", entityType: "SalesOrder", entityId: orderId } });
      if (alreadyFeeCharged) {
        throw new Error(`Order ${order.orderNumber} was already cancelled (and its fee, if any, already charged)`);
      }
    } else {
      // Atomic guard (docs/07-fleek-flow-fixes.md Fix 2): claims the stage
      // change up front, so a concurrent second call sees count !== 1 and
      // fails immediately instead of both racing through the stock reversal
      // and fee posting below.
      const moved = await tx.salesOrder.updateMany({ where: { id: orderId, stage: order.stage }, data: { stage: "cancelled" } });
      if (moved.count !== 1) {
        throw new Error(`Order ${order.orderNumber} is no longer at stage "${order.stage}" — refresh the page`);
      }
    }

    if (order.stage === "accepted") {
      for (const line of order.lines) {
        const reservations = await tx.reservation.findMany({ where: { orderLineId: line.id, status: { not: "released" } } });
        for (const reservation of reservations) {
          if (reservation.quantity.lessThanOrEqualTo(0)) continue;
          await cancelReservedOrPickedQuantity(
            { reservationId: reservation.id, quantity: reservation.quantity, reason: params.reason, actorUserId },
            tx,
          );
        }
      }
    } else if (order.stage === "dispatched") {
      for (const line of order.lines) {
        const shipmentLines = await tx.shipmentLine.findMany({ where: { orderLineId: line.id }, include: { pickAllocation: true } });
        for (const sl of shipmentLines) {
          if (!sl.pickAllocation) continue;
          await receiveDispatchedStockBack(
            {
              costLayerId: sl.pickAllocation.costLayerId,
              quantity: sl.quantity,
              destinationState: "returning_from_fleek",
              actorUserId,
              relatedDocumentType: "SalesOrder",
              relatedDocumentId: orderId,
            },
            tx,
          );
          // docs/07-fleek-flow-fixes.md Fix 1: these pieces never got a QC
          // event, so without this they could never be received back —
          // receiveReturnedPieces only ever looked at QcResultLine before.
          await tx.fleekReturnBatch.create({
            data: { orderId, orderLineId: line.id, costLayerId: sl.pickAllocation.costLayerId, qty: sl.quantity, source: "cancellation" },
          });
        }
      }
    }

    const feeGbp = params.feeGbp !== undefined ? new Decimal(params.feeGbp) : new Decimal(0);
    if (feeGbp.greaterThan(0)) {
      // docs/07-fleek-flow-fixes.md Fix 5: stored directly so a payout's
      // cancellation_fee line can check against it without parsing the
      // audit event this action also writes below.
      await tx.salesOrder.update({ where: { id: orderId }, data: { cancellationFeeGbp: feeGbp } });
      const pkr = await pkrCurrency(tx);
      const rate = await resolveOrderPkrRate(tx, order, pkr.id);
      const feePkr = feeGbp.times(rate);
      const marketplaceFees = await controlAccount(tx, "MARKETPLACE_FEES");
      const fleekReceivable = await controlAccount(tx, "FLEEK_RECEIVABLE");
      await postBalancedWithin(tx, {
        relatedDocumentType: "SalesOrderFleekCancelFee",
        relatedDocumentId: orderId,
        actorUserId,
        entries: [
          {
            accountId: marketplaceFees.id,
            direction: "debit",
            amount: feePkr,
            currencyId: pkr.id,
            foreignAmount: feeGbp,
            foreignCurrencyId: order.currencyId,
            exchangeRate: rate,
          },
          {
            accountId: fleekReceivable.id,
            direction: "credit",
            amount: feePkr,
            currencyId: pkr.id,
            foreignAmount: feeGbp,
            foreignCurrencyId: order.currencyId,
            exchangeRate: rate,
          },
        ],
      });
    }

    await tx.auditEvent.create({
      data: { actorUserId, action: "fleek_cancel", entityType: "SalesOrder", entityId: orderId, reason: params.reason, afterJson: { feeGbp: feeGbp.toString() } },
    });

    return tx.salesOrder.findUniqueOrThrow({ where: { id: orderId } });
  });
}

/** C7. From "in_transit" to "delivered". */
export async function markDelivered(orderId: string, deliveredAt: Date, actorUserId: string) {
  const order = await loadFleekOrder(orderId);
  assertStage(order, "in_transit");

  const updated = await prisma.salesOrder.update({ where: { id: orderId }, data: { stage: "delivered", deliveredAt } });
  await prisma.auditEvent.create({
    data: { actorUserId, action: "fleek_delivered", entityType: "SalesOrder", entityId: orderId, afterJson: { deliveredAt: deliveredAt.toISOString() } },
  });
  return updated;
}

/**
 * C8. A refund after delivery, deducted from the next payout instead of
 * paid from an account. Posts Dr SALES_RETURNS / Cr FLEEK_RECEIVABLE now;
 * it's cleared later as a refund_deduction line on a payout (C5). When
 * stock is coming back (the unusual case), only a ReturnRequest is opened
 * here — the actual receive/inspect steps reuse the existing Returns
 * module as-is, not duplicated here.
 */
export async function recordPostDeliveryRefund(
  orderId: string,
  params: { amountGbp: Decimal | number; stockComingBack: boolean; lines?: { orderLineId: string; qty: Decimal | number }[]; reason: string },
  actorUserId: string,
) {
  return runSerializable(async (tx) => {
    const order = await loadFleekOrder(orderId, tx);
    assertStage(order, "delivered");

    const amountGbp = new Decimal(params.amountGbp);

    // docs/07-fleek-flow-fixes.md S5: a refund can never promise back more
    // than what the order is actually worth — the kept value, less
    // whatever's already been refunded against it.
    const keptValue = await computeOrderSettlementExpectedGbp(tx, orderId);
    const existingRefunds = await tx.refund.findMany({ where: { orderId } });
    const alreadyRefunded = sumDecimal(existingRefunds.map((r) => r.amount));
    const remaining = keptValue.minus(alreadyRefunded);
    if (amountGbp.greaterThan(remaining)) {
      throw new Error(
        `Refund of £${amountGbp.toString()} exceeds the £${remaining.toString()} still refundable (kept value £${keptValue.toString()} minus £${alreadyRefunded.toString()} already refunded)`,
      );
    }

    const refund = await createRefund({ orderId, amount: amountGbp, currencyId: order.currencyId, settledBy: "fleek_deduction" }, tx);

    const pkr = await pkrCurrency(tx);
    const rate = await resolveOrderPkrRate(tx, order, pkr.id);
    const amountPkr = amountGbp.times(rate);
    const salesReturns = await controlAccount(tx, "SALES_RETURNS");
    const fleekReceivable = await controlAccount(tx, "FLEEK_RECEIVABLE");
    await postBalancedWithin(tx, {
      relatedDocumentType: "Refund",
      relatedDocumentId: refund.id,
      actorUserId,
      entries: [
        {
          accountId: salesReturns.id,
          direction: "debit",
          amount: amountPkr,
          currencyId: pkr.id,
          foreignAmount: amountGbp,
          foreignCurrencyId: order.currencyId,
          exchangeRate: rate,
        },
        {
          accountId: fleekReceivable.id,
          direction: "credit",
          amount: amountPkr,
          currencyId: pkr.id,
          foreignAmount: amountGbp,
          foreignCurrencyId: order.currencyId,
          exchangeRate: rate,
        },
      ],
    });

    let returnRequestId: string | null = null;
    if (params.stockComingBack) {
      const returnRequest = await createReturnRequest({ orderId, requestedByUserId: actorUserId }, tx);
      returnRequestId = returnRequest.id;
      for (const l of params.lines ?? []) {
        await createReturnRequestLine(
          { returnRequestId: returnRequest.id, orderLineId: l.orderLineId, requestedQuantity: l.qty, reason: params.reason },
          tx,
        );
      }
      await tx.refund.update({ where: { id: refund.id }, data: { returnRequestId: returnRequest.id } });
    }

    await tx.auditEvent.create({
      data: {
        actorUserId,
        action: "fleek_post_delivery_refund",
        entityType: "SalesOrder",
        entityId: orderId,
        reason: params.reason,
        afterJson: { amountGbp: amountGbp.toString(), stockComingBack: params.stockComingBack, returnRequestId },
      },
    });

    return { refund, returnRequestId };
  });
}

/**
 * C9. A delivered order with no open refund and no pieces still returning
 * closes on its own once deliveredAt + refundWindowDays has passed. Shared
 * by the daily cron (autoCloseFleekOrders) and the single-order
 * closeFleekOrder — same checks either way, so an order that isn't
 * actually eligible can never close through either path.
 *
 * docs/07-fleek-flow-fixes.md Fix 1/4 replaced the old per-piece
 * QcResultLine.receivedBackQty tracking with per-order FleekReturnBatch
 * rows — that field is never written anymore, so "still returning" is
 * checked against the batches instead.
 */
async function fleekCloseEligibility(
  order: { id: string; deliveredAt: Date | null },
  channel: { refundWindowDays: number },
  options?: { bypassWindow?: boolean },
  tx?: Prisma.TransactionClient,
): Promise<{ eligible: boolean; reason?: string }> {
  const db: Prisma.TransactionClient = tx ? tx : (prisma as unknown as Prisma.TransactionClient);
  if (!order.deliveredAt) return { eligible: false, reason: "order has not been marked delivered" };
  if (!options?.bypassWindow) {
    const closeAfter = new Date(order.deliveredAt.getTime() + channel.refundWindowDays * 24 * 60 * 60 * 1000);
    if (closeAfter > new Date()) return { eligible: false, reason: "the refund window has not ended yet" };
  }

  const openRefund = await db.refund.findFirst({ where: { orderId: order.id, status: { in: ["pending", "partially_refunded"] } } });
  if (openRefund) return { eligible: false, reason: "the order has an open refund" };

  const returnBatches = await db.fleekReturnBatch.findMany({ where: { orderId: order.id } });
  const stillReturning = returnBatches.some((b) => b.qty.minus(b.receivedQty).greaterThan(0));
  if (stillReturning) return { eligible: false, reason: "pieces are still being returned" };

  return { eligible: true };
}

export async function autoCloseFleekOrders(actorUserId: string) {
  const fleekChannels = await prisma.salesChannel.findMany({ where: { flowType: "fleek" } });
  const channelIds = fleekChannels.map((c) => c.id);
  if (channelIds.length === 0) return { closed: [] as string[] };

  const candidates = await prisma.salesOrder.findMany({
    where: { channelId: { in: channelIds }, stage: "delivered", deliveredAt: { not: null } },
  });

  const closed: string[] = [];
  for (const order of candidates) {
    const channel = fleekChannels.find((c) => c.id === order.channelId)!;
    // ponytail-review finding: wrapped in its own transaction with a
    // same-value CAS guard, same as every other Fleek mutation (Fix 2) —
    // without it, this cron and a concurrent manual "Close now" could both
    // pass eligibility on the same order and both write.
    const didClose = await runSerializable(async (tx) => {
      const eligibility = await fleekCloseEligibility(order, channel, undefined, tx);
      if (!eligibility.eligible) return false;
      const moved = await tx.salesOrder.updateMany({ where: { id: order.id, stage: "delivered" }, data: { stage: "closed", closedAt: new Date() } });
      if (moved.count !== 1) return false;
      await tx.auditEvent.create({
        data: { actorUserId, action: "fleek_auto_close", entityType: "SalesOrder", entityId: order.id, afterJson: { deliveredAt: order.deliveredAt!.toISOString() } },
      });
      return true;
    });
    if (didClose) closed.push(order.id);
  }

  return { closed };
}

/**
 * Single-order close — the "Close now" button. Same eligibility checks as
 * the cron (docs/07-fleek-flow-fixes.md S1: this used to call
 * autoCloseFleekOrders and silently close every other eligible order too).
 * A manager can close before the refund window ends by passing a reason,
 * which bypasses only the window check — an open refund or pieces still
 * returning still block it.
 */
export async function closeFleekOrder(orderId: string, actorUserId: string, managerOverrideReason?: string) {
  return runSerializable(async (tx) => {
    const order = await tx.salesOrder.findUniqueOrThrow({ where: { id: orderId } });
    const channel = await tx.salesChannel.findUniqueOrThrow({ where: { id: order.channelId } });
    if (channel.flowType !== "fleek") throw new Error("This is not a Fleek order");
    if (order.stage !== "delivered") throw new Error(`Cannot close: order is at stage "${order.stage}", not "delivered"`);

    const eligibility = await fleekCloseEligibility(order, channel, { bypassWindow: !!managerOverrideReason }, tx);
    if (!eligibility.eligible) throw new Error(`Cannot close: ${eligibility.reason}`);

    // Same-value CAS (Fix 2's pattern): a concurrent second close on this
    // same order sees count !== 1 and fails instead of double-closing.
    const moved = await tx.salesOrder.updateMany({ where: { id: orderId, stage: "delivered" }, data: { stage: "closed", closedAt: new Date() } });
    if (moved.count !== 1) {
      throw new Error(`Order ${order.orderNumber} is no longer at stage "delivered" — refresh the page`);
    }
    await tx.auditEvent.create({
      data: {
        actorUserId,
        action: managerOverrideReason ? "fleek_manual_close_early" : "fleek_close",
        entityType: "SalesOrder",
        entityId: order.id,
        reason: managerOverrideReason,
        afterJson: { deliveredAt: order.deliveredAt!.toISOString() },
      },
    });
    return { closed: true };
  });
}

/**
 * S1. The daily cron entry point (see vercel.json's "crons" and the
 * CRON_SECRET-gated route) — runs autoCloseFleekOrders once per active
 * branch. An AuditEvent needs a real actorUserId, so each branch's own
 * oldest user stands in for "the system" the same way a one-off backfill
 * script would.
 */
export async function runFleekAutoCloseCron() {
  const branches = await prisma.branch.findMany({ where: { isActive: true } });
  const results: { branchId: string; closed: string[] }[] = [];
  for (const branch of branches) {
    enterBranchContext({ branchId: branch.id });
    const actor = await prisma.user.findFirst({ orderBy: { createdAt: "asc" } });
    if (!actor) continue;
    const { closed } = await autoCloseFleekOrders(actor.id);
    results.push({ branchId: branch.id, closed });
  }
  return results;
}

const NEEDS_ATTENTION_DEFAULTS = {
  qc_days: 5,
  return_days: 14,
  payout_days: 14,
  shipping_overage_pct: 20,
};

/** Reads one Settings-configurable number (docs/07-fleek-flow-fixes.md Fix 6), falling back to the doc's own default when unset. */
async function needsAttentionLimit(key: keyof typeof NEEDS_ATTENTION_DEFAULTS): Promise<number> {
  const row = await prisma.appSetting.findUnique({ where: { key: `fleek_needs_attention_${key}` } });
  if (!row) return NEEDS_ATTENTION_DEFAULTS[key];
  const n = Number(row.value);
  return Number.isFinite(n) ? n : NEEDS_ATTENTION_DEFAULTS[key];
}

/**
 * C10. Derived "needs attention" list — never a stage, just a read-time
 * flag. docs/07-fleek-flow-fixes.md Fix 6: each rule is checked against
 * whichever orders it actually applies to (not just dispatched/
 * awaiting_payout — a returned-pieces or shipping problem is just as real
 * on a delivered or closed order), using a handful of bulk queries (one
 * per rule) rather than a query per order. Day-limits and the shipping
 * overage % are configurable via Settings (PUT /settings/app/:key),
 * falling back to the doc's own defaults when unset.
 */
export async function listNeedsAttention() {
  const [qcDays, returnDays, payoutDays, shippingOveragePct] = await Promise.all([
    needsAttentionLimit("qc_days"),
    needsAttentionLimit("return_days"),
    needsAttentionLimit("payout_days"),
    needsAttentionLimit("shipping_overage_pct"),
  ]);
  const now = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;
  const qcCutoff = new Date(now - qcDays * dayMs);
  const payoutCutoff = new Date(now - payoutDays * dayMs);
  const returnCutoff = new Date(now - returnDays * dayMs);

  const fleekChannels = await prisma.salesChannel.findMany({ where: { flowType: "fleek" } });
  const channelIds = fleekChannels.map((c) => c.id);
  if (channelIds.length === 0) return [];

  const flagged: { orderId: string; orderNumber: string; reason: string }[] = [];

  // Rule 1 — QC overdue: stage dispatched, last dispatch older than the limit.
  const dispatchedOrders = await prisma.salesOrder.findMany({
    where: { channelId: { in: channelIds }, stage: "dispatched" },
    include: { shipments: { select: { dispatchedAt: true } } },
  });
  for (const order of dispatchedOrders) {
    const lastDispatch = order.shipments.reduce<Date | null>((latest, s) => {
      if (!s.dispatchedAt) return latest;
      return !latest || s.dispatchedAt > latest ? s.dispatchedAt : latest;
    }, null);
    if (lastDispatch && lastDispatch < qcCutoff) {
      flagged.push({ orderId: order.id, orderNumber: order.orderNumber, reason: `dispatched more than ${qcDays} days ago with no QC result` });
    }
  }

  // Rule 2 — payout overdue: stage awaiting_payout, qcAt older than the limit.
  const overduePayoutOrders = await prisma.salesOrder.findMany({
    where: { channelId: { in: channelIds }, stage: "awaiting_payout", qcAt: { lt: payoutCutoff } },
  });
  for (const order of overduePayoutOrders) {
    flagged.push({ orderId: order.id, orderNumber: order.orderNumber, reason: `awaiting payout for more than ${payoutDays} days` });
  }

  // Rule 3 — returned pieces overdue: any FleekReturnBatch still outstanding, any stage.
  const oldBatches = await prisma.fleekReturnBatch.findMany({
    where: { order: { channelId: { in: channelIds } }, createdAt: { lt: returnCutoff } },
    include: { order: { select: { id: true, orderNumber: true } } },
  });
  for (const batch of oldBatches) {
    if (batch.qty.minus(batch.receivedQty).greaterThan(0)) {
      flagged.push({ orderId: batch.order.id, orderNumber: batch.order.orderNumber, reason: `returning pieces not received ${returnDays} days after they were flagged` });
    }
  }

  // Rule 4 — shipping over estimate: any stage, until "Seen".
  const shippingOrders = await prisma.salesOrder.findMany({
    where: {
      channelId: { in: channelIds },
      estimatedShipping: { not: null },
      actualShipping: { not: null },
      shippingReviewedAt: null,
    },
  });
  for (const order of shippingOrders) {
    const overage = order.actualShipping!.minus(order.estimatedShipping!).dividedBy(order.estimatedShipping!).times(100);
    if (overage.greaterThan(shippingOveragePct)) {
      flagged.push({ orderId: order.id, orderNumber: order.orderNumber, reason: `actual shipping was more than ${shippingOveragePct}% above the estimate` });
    }
  }

  // Rule 5 — a payout settlement difference (Fix 5), until "Seen".
  const differingLines = await prisma.fleekPayoutLine.findMany({
    where: { order: { channelId: { in: channelIds } }, differenceGbp: { not: 0 }, differenceSeenAt: null },
    include: { order: { select: { id: true, orderNumber: true } } },
  });
  for (const line of differingLines) {
    if (!line.order) continue;
    flagged.push({ orderId: line.order.id, orderNumber: line.order.orderNumber, reason: `payout settlement differed by £${line.differenceGbp!.toString()}` });
  }

  // Rule 6 — old order (unchanged).
  const legacyOrders = await prisma.salesOrder.findMany({ where: { channelId: { in: channelIds }, legacy: true } });
  for (const order of legacyOrders) {
    flagged.push({ orderId: order.id, orderNumber: order.orderNumber, reason: "Check this old order" });
  }

  return flagged;
}

/** Fix 6: a manager acknowledging an over-estimate shipping cost, clearing it from Needs attention. */
export async function markShippingReviewed(orderId: string) {
  return prisma.salesOrder.update({ where: { id: orderId }, data: { shippingReviewedAt: new Date() } });
}

/** Fix 6: a manager acknowledging a payout settlement difference, clearing it from Needs attention. */
export async function markPayoutDifferenceSeen(payoutLineId: string) {
  return prisma.fleekPayoutLine.update({ where: { id: payoutLineId }, data: { differenceSeenAt: new Date() } });
}

/**
 * The amount Fleek owes for a kept-value settlement: kept value (QC-approved
 * quantity at its net unit price) minus the commission locked at acceptance.
 * Shared by listFleekPayoutOpenItems (the suggested amount shown on the
 * form) and recordFleekPayout (Fix 5: what an entered amount is checked
 * against).
 */
async function computeOrderSettlementExpectedGbp(db: Prisma.TransactionClient, orderId: string) {
  const qcLines = await db.qcResultLine.findMany({ where: { orderId } });
  const lines = await db.salesOrderLine.findMany({ where: { orderId } });
  const lineById = new Map(lines.map((l) => [l.id, l]));
  let keptValue = new Decimal(0);
  for (const qcLine of qcLines) {
    const line = lineById.get(qcLine.orderLineId);
    if (!line) continue;
    const netUnitPrice = netUnitPriceAfterDiscount(line.unitPrice ?? new Decimal(0), line.quantity, line.discountType, line.discountValue);
    keptValue = keptValue.plus(qcLine.keptQty.times(netUnitPrice));
  }
  return keptValue;
}

/**
 * Candidates for a new Fleek payout (Part F4's pre-filled tick list):
 * awaiting_payout orders (each a potential order_settlement line — amount is
 * the kept value minus the locked commission, i.e. what Fleek owes before
 * shipping), pending fleek_deduction refunds (refund_deduction lines), and
 * any cancellation fee not yet cleared by a payout (cancellation_fee lines
 * — read from cancellationFeeGbp, stored directly on the order at
 * cancellation; "not yet cleared" means no FleekPayoutLine of that type
 * references this order yet).
 */
export async function listFleekPayoutOpenItems() {
  const fleekChannels = await prisma.salesChannel.findMany({ where: { flowType: "fleek" } });
  const channelIds = fleekChannels.map((c) => c.id);
  if (channelIds.length === 0) return { orderSettlements: [], refundDeductions: [], cancellationFees: [] };

  const awaitingPayoutOrders = await prisma.salesOrder.findMany({
    where: { channelId: { in: channelIds }, stage: "awaiting_payout" },
  });
  const orderSettlements = await Promise.all(
    awaitingPayoutOrders.map(async (order) => {
      const keptValue = await computeOrderSettlementExpectedGbp(prisma as unknown as Prisma.TransactionClient, order.id);
      const commission = order.commissionAmountLocked ?? new Decimal(0);
      return {
        orderId: order.id,
        orderNumber: order.orderNumber,
        bundleType: order.bundleType,
        estimatedShipping: order.estimatedShipping,
        suggestedAmountGbp: keptValue.minus(commission),
      };
    }),
  );

  const pendingRefunds = await prisma.refund.findMany({
    where: { settledBy: "fleek_deduction", status: "pending", order: { channelId: { in: channelIds } } },
    include: { order: true },
  });
  const refundDeductions = pendingRefunds.map((r) => ({
    orderId: r.orderId,
    orderNumber: r.order.orderNumber,
    refundId: r.id,
    suggestedAmountGbp: r.amount.negated(),
  }));

  // docs/07-fleek-flow-fixes.md Fix 5: the fee is stored directly on the
  // order at cancellation time, rather than parsed back out of the
  // fleek_cancel audit event.
  const cancelledWithFee = await prisma.salesOrder.findMany({
    where: { channelId: { in: channelIds }, cancellationFeeGbp: { gt: 0 } },
  });
  const cancellationFees: { orderId: string; orderNumber: string; suggestedAmountGbp: Decimal }[] = [];
  for (const order of cancelledWithFee) {
    const alreadyCleared = await prisma.fleekPayoutLine.findFirst({ where: { orderId: order.id, type: "cancellation_fee" } });
    if (alreadyCleared) continue;
    cancellationFees.push({ orderId: order.id, orderNumber: order.orderNumber, suggestedAmountGbp: order.cancellationFeeGbp!.negated() });
  }

  return { orderSettlements, refundDeductions, cancellationFees };
}
