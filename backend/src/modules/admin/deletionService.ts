import type { Prisma } from "@prisma/client";
import { Decimal, sumDecimal, assertNonNegative } from "../../lib/money.js";
import { runSerializable } from "../../lib/transaction.js";
import { postBalancedWithin } from "../finance/ledgerService.js";

/**
 * Owner-only, permanent deletion of a business document and everything it
 * created — no reversal entry, no trace, by deliberate request (the owner
 * chose this over a reversible void). Every function here refuses, with a
 * specific error, rather than guess, whenever the thing being deleted is
 * relied on by something else that ISN'T also being deleted in the same
 * call (e.g. a GRN whose stock has already been sold to a different,
 * surviving order) — silently cascading into unrelated documents would be
 * exactly the kind of corruption "no trace" makes unrecoverable.
 *
 * Two further deliberate scope limits, both refused rather than guessed at:
 * a sales order with any Cancellation, or any processed return (ReturnLine),
 * can't be deleted here yet — a cancellation's split between "still
 * reserved" and "already picked" portions isn't reconstructable from stored
 * data alone once it has happened, so crediting stock back correctly can't
 * be guaranteed.
 */

async function findOrCreateStockState(
  tx: Prisma.TransactionClient,
  params: { productId: string; gradeId: string; binId: string; costLayerId: string; state: string },
) {
  const existing = await tx.stockState.findUnique({
    where: {
      productId_gradeId_binId_costLayerId_state: {
        productId: params.productId,
        gradeId: params.gradeId,
        binId: params.binId,
        costLayerId: params.costLayerId,
        state: params.state,
      },
    },
  });
  if (existing) return existing;
  return tx.stockState.create({
    data: { ...params, onHandQty: 0, reservedQty: 0 },
  });
}

/**
 * Credits back everything this order line reserved/picked/dispatched, per
 * distinct (costLayer, grade, bin) it touched — see module docstring for
 * the formula and why it's safe only in the no-cancellation, no-return case
 * (both guarded by the caller before this runs).
 */
async function creditBackOrderLineStock(tx: Prisma.TransactionClient, orderLineId: string, productId: string) {
  const reservations = await tx.reservation.findMany({ where: { orderLineId } });
  const picks = await tx.pickAllocation.findMany({ where: { orderLineId } });
  const shipmentLines = await tx.shipmentLine.findMany({ where: { orderLineId } });

  const tuples = new Map<string, { gradeId: string; binId: string; costLayerId: string }>();
  for (const r of [...reservations, ...picks]) {
    tuples.set(`${r.costLayerId}|${r.gradeId}|${r.binId}`, { gradeId: r.gradeId, binId: r.binId, costLayerId: r.costLayerId });
  }

  for (const { gradeId, binId, costLayerId } of tuples.values()) {
    const activeReserved = sumDecimal(
      reservations.filter((r) => r.costLayerId === costLayerId && r.gradeId === gradeId && r.binId === binId && r.status !== "released").map((r) => r.quantity),
    );
    const picked = sumDecimal(picks.filter((p) => p.costLayerId === costLayerId && p.gradeId === gradeId && p.binId === binId).map((p) => p.pickedQty));
    const dispatched = sumDecimal(
      shipmentLines
        .filter((sl) => picks.some((p) => p.id === sl.pickAllocationId && p.costLayerId === costLayerId && p.gradeId === gradeId && p.binId === binId))
        .map((sl) => sl.quantity),
    );

    // Net effect this order's own activity had on each bucket, to be fully
    // undone (not "replayed in reverse" step by step, which would double
    // count whichever stage — reserve, pick, dispatch — it actually
    // reached): onHand gains back everything ever picked (whether it went
    // on to be dispatched or not); the hold on reservedQty was R at
    // creation and P less from the moment it was picked, so releasing it
    // fully is "+P -R"; "picking" state gained P and lost D, so undoing it
    // is "+D -P".
    const onHandCreditBack = picked;
    const reservedNetDelta = picked.minus(activeReserved);
    const pickingNetDelta = dispatched.minus(picked);

    if (onHandCreditBack.greaterThan(0) || !reservedNetDelta.isZero()) {
      const saleable = await findOrCreateStockState(tx, { productId, gradeId, binId, costLayerId, state: "saleable" });
      const reservedAfter = saleable.reservedQty.plus(reservedNetDelta);
      assertNonNegative(reservedAfter, "Deleting this order would take saleable reservedQty negative");
      await tx.stockState.update({
        where: { id: saleable.id },
        data: {
          onHandQty: saleable.onHandQty.plus(onHandCreditBack),
          reservedQty: reservedAfter,
          version: { increment: 1 },
        },
      });
    }
    if (!pickingNetDelta.isZero()) {
      const picking = await tx.stockState.findUnique({
        where: { productId_gradeId_binId_costLayerId_state: { productId, gradeId, binId, costLayerId, state: "picking" } },
      });
      if (picking) {
        const after = picking.onHandQty.plus(pickingNetDelta);
        assertNonNegative(after, "Deleting this order would take picking-state on-hand negative");
        await tx.stockState.update({ where: { id: picking.id }, data: { onHandQty: after, version: { increment: 1 } } });
      }
    }
    if (dispatched.greaterThan(0)) {
      await tx.costLayer.update({ where: { id: costLayerId }, data: { quantityRemaining: { increment: dispatched } } });
    }
  }
}

/** Permanently deletes a sales order and everything that was ever created for it. See module docstring for refusal conditions. */
export async function deleteSalesOrder(orderId: string) {
  return runSerializable(async (tx) => {
    const order = await tx.salesOrder.findUniqueOrThrow({
      where: { id: orderId },
      include: {
        lines: { include: { cancellations: true } },
        returnRequests: true,
        refunds: true,
        paymentAllocations: true,
      },
    });

    if (order.lines.some((l) => l.cancellations.length > 0)) {
      throw new Error(
        "This order has one or more cancelled quantities recorded — deleting it isn't supported yet (the reserved/picked split a cancellation left behind can't be reconstructed safely). Contact support to have it removed manually.",
      );
    }
    if (order.returnRequests.length > 0) {
      throw new Error("This order has a processed return — deleting it isn't supported yet. Contact support to have it removed manually.");
    }

    for (const line of order.lines) {
      await creditBackOrderLineStock(tx, line.id, line.productId);
    }

    const shipments = await tx.shipment.findMany({ where: { orderId }, include: { lines: true } });
    const shipmentLineIds = shipments.flatMap((s) => s.lines.map((l) => l.id));
    const refundIds = order.refunds.map((r) => r.id);

    await tx.ledgerEntry.deleteMany({ where: { relatedDocumentType: "ShipmentLine", relatedDocumentId: { in: shipmentLineIds } } });
    await tx.ledgerEntry.deleteMany({ where: { relatedDocumentType: "Refund", relatedDocumentId: { in: refundIds } } });

    // A PaymentReceipt can be split across several orders — only delete it
    // (and its own ledger entry) once removing THIS order's allocations
    // leaves it with none.
    const receiptIds = [...new Set(order.paymentAllocations.map((a) => a.paymentReceiptId))];
    await tx.paymentAllocation.deleteMany({ where: { orderId } });
    for (const receiptId of receiptIds) {
      const remaining = await tx.paymentAllocation.count({ where: { paymentReceiptId: receiptId } });
      if (remaining === 0) {
        await tx.ledgerEntry.deleteMany({ where: { relatedDocumentType: "PaymentReceipt", relatedDocumentId: receiptId } });
        await tx.paymentReceipt.deleteMany({ where: { id: receiptId } });
      }
    }

    await tx.refund.deleteMany({ where: { orderId } });
    const lineIds = order.lines.map((l) => l.id);
    await tx.shipmentLine.deleteMany({ where: { orderLineId: { in: lineIds } } });
    await tx.shipment.deleteMany({ where: { orderId } });
    await tx.bundleAllocation.deleteMany({ where: { orderLineId: { in: lineIds } } });
    await tx.pickAllocation.deleteMany({ where: { orderLineId: { in: lineIds } } });
    await tx.reservation.deleteMany({ where: { orderLineId: { in: lineIds } } });
    await tx.salesOrderLine.deleteMany({ where: { orderId } });
    await tx.salesOrder.delete({ where: { id: orderId } });

    await tx.auditEvent.deleteMany({ where: { entityType: "SalesOrder", entityId: orderId } });
    await tx.auditEvent.deleteMany({ where: { entityType: "SalesOrderLine", entityId: { in: lineIds } } });
  });
}

/** Every cost layer in this lot's split tree (the root plus any grade-transfer descendants). */
async function collectCostLayerTree(tx: Prisma.TransactionClient, rootIds: string[]): Promise<string[]> {
  const all = new Set(rootIds);
  let frontier = rootIds;
  while (frontier.length > 0) {
    const children = await tx.costLayer.findMany({ where: { splitFromLayerId: { in: frontier } } });
    frontier = children.map((c) => c.id).filter((id) => !all.has(id));
    frontier.forEach((id) => all.add(id));
  }
  return [...all];
}

/** Refuses if any cost layer in the tree has been touched by anything other than its own receipt/grading. */
async function assertCostLayersUnused(tx: Prisma.TransactionClient, costLayerIds: string[]) {
  const [reservations, picks, returnLines, countLines, items, writeOffs] = await Promise.all([
    tx.reservation.count({ where: { costLayerId: { in: costLayerIds } } }),
    tx.pickAllocation.count({ where: { costLayerId: { in: costLayerIds } } }),
    tx.returnLine.count({ where: { costLayerId: { in: costLayerIds } } }),
    tx.stockCountLine.count({ where: { costLayerId: { in: costLayerIds } } }),
    tx.individualItem.count({ where: { sourceCostLayerId: { in: costLayerIds } } }),
    tx.stockMovement.count({ where: { costLayerId: { in: costLayerIds }, type: "write_off" } }),
  ]);
  if (reservations + picks + returnLines + countLines + items + writeOffs > 0) {
    throw new Error(
      "This stock has already been reserved, picked, returned, stock-counted, listed as an individual item, or written off elsewhere — delete or resolve those first before deleting this receipt.",
    );
  }
}

/** Permanently deletes one GRN line and everything it created (its lot, cost layers, stock state/movements, and any supplier-invoice line raised against it). */
async function deleteGRNLineCore(tx: Prisma.TransactionClient, grnLineId: string) {
  const line = await tx.gRNLine.findUniqueOrThrow({ where: { id: grnLineId }, include: { lots: true } });
  const rootCostLayerIds = (await tx.costLayer.findMany({ where: { lotId: { in: line.lots.map((l) => l.id) } } })).map((c) => c.id);
  const allCostLayerIds = await collectCostLayerTree(tx, rootCostLayerIds);
  await assertCostLayersUnused(tx, allCostLayerIds);

  const invoiceLines = await tx.supplierInvoiceLine.findMany({ where: { grnLineId } });
  const affectedInvoiceIds = [...new Set(invoiceLines.map((l) => l.invoiceId))];
  await tx.supplierInvoiceLine.deleteMany({ where: { grnLineId } });
  for (const invoiceId of affectedInvoiceIds) {
    const remaining = await tx.supplierInvoiceLine.count({ where: { invoiceId } });
    if (remaining === 0) await deleteSupplierInvoiceCore(tx, invoiceId);
  }

  await tx.stockMovement.deleteMany({ where: { costLayerId: { in: allCostLayerIds } } });
  await tx.stockState.deleteMany({ where: { costLayerId: { in: allCostLayerIds } } });
  await tx.landedCostAllocation.deleteMany({ where: { lotId: { in: line.lots.map((l) => l.id) } } });
  await tx.costLayer.deleteMany({ where: { id: { in: allCostLayerIds } } });
  await tx.lot.deleteMany({ where: { id: { in: line.lots.map((l) => l.id) } } });

  await tx.ledgerEntry.deleteMany({ where: { relatedDocumentType: "GRNLine", relatedDocumentId: { in: [grnLineId, `${grnLineId}-reversal`] } } });
  await tx.gRNLine.delete({ where: { id: grnLineId } });
  await tx.auditEvent.deleteMany({ where: { entityType: "GRNLine", entityId: grnLineId } });
}

/** Permanently deletes a GRN and everything it created (see deleteGRNLineCore per line). */
export async function deleteGRN(grnId: string) {
  return runSerializable(async (tx) => {
    const grn = await tx.gRN.findUniqueOrThrow({ where: { id: grnId }, include: { lines: true } });
    for (const line of grn.lines) {
      await deleteGRNLineCore(tx, line.id);
    }
    await tx.gRN.delete({ where: { id: grnId } });
    await tx.auditEvent.deleteMany({ where: { entityType: "GRN", entityId: grnId } });
  });
}

/** Permanently deletes a supplier invoice: its lines, its payments, and everything they posted. Safe to call standalone or as part of a GRN/PO cascade (already inside that transaction). */
async function deleteSupplierInvoiceCore(tx: Prisma.TransactionClient, invoiceId: string) {
  const payments = await tx.supplierPayment.findMany({ where: { invoiceId } });
  await tx.ledgerEntry.deleteMany({ where: { relatedDocumentType: "SupplierPayment", relatedDocumentId: { in: payments.map((p) => p.id) } } });
  await tx.ledgerEntry.deleteMany({ where: { relatedDocumentType: "SupplierInvoice", relatedDocumentId: invoiceId } });
  await tx.supplierPayment.deleteMany({ where: { invoiceId } });
  await tx.supplierInvoiceLine.deleteMany({ where: { invoiceId } });
  await tx.supplierInvoice.delete({ where: { id: invoiceId } });
  await tx.auditEvent.deleteMany({ where: { entityType: "SupplierInvoice", entityId: invoiceId } });
}

export async function deleteSupplierInvoice(invoiceId: string) {
  return runSerializable((tx) => deleteSupplierInvoiceCore(tx, invoiceId));
}

/** Permanently deletes a purchase order: any GRN lines received against it (and everything those created), its advances/credits, any invoices raised against it, its own lines, then itself. */
export async function deletePurchaseOrder(poId: string) {
  return runSerializable(async (tx) => {
    const po = await tx.purchaseOrder.findUniqueOrThrow({ where: { id: poId }, include: { lines: true } });
    const lineIds = po.lines.map((l) => l.id);

    const grnLines = await tx.gRNLine.findMany({ where: { poLineId: { in: lineIds } } });
    const affectedGrnIds = [...new Set(grnLines.map((l) => l.grnId))];
    for (const grnLine of grnLines) {
      await deleteGRNLineCore(tx, grnLine.id);
    }
    for (const grnId of affectedGrnIds) {
      const remaining = await tx.gRNLine.count({ where: { grnId } });
      if (remaining === 0) {
        await tx.gRN.delete({ where: { id: grnId } });
        await tx.auditEvent.deleteMany({ where: { entityType: "GRN", entityId: grnId } });
      }
    }

    const invoices = await tx.supplierInvoice.findMany({ where: { poId } });
    for (const invoice of invoices) {
      await deleteSupplierInvoiceCore(tx, invoice.id);
    }

    const advances = await tx.supplierAdvance.findMany({ where: { poId } });
    await tx.ledgerEntry.deleteMany({ where: { relatedDocumentType: "SupplierAdvance", relatedDocumentId: { in: advances.map((a) => a.id) } } });
    await tx.supplierAdvance.deleteMany({ where: { poId } });

    const credits = await tx.supplierCredit.findMany({ where: { poId } });
    await tx.ledgerEntry.deleteMany({ where: { relatedDocumentType: "SupplierCredit", relatedDocumentId: { in: credits.map((c) => c.id) } } });
    await tx.supplierCredit.deleteMany({ where: { poId } });

    await tx.purchaseOrderLine.deleteMany({ where: { poId } });
    await tx.purchaseOrder.delete({ where: { id: poId } });

    await tx.auditEvent.deleteMany({ where: { entityType: "PurchaseOrder", entityId: poId } });
    await tx.auditEvent.deleteMany({ where: { entityType: "PurchaseOrderLine", entityId: { in: lineIds } } });
  });
}

/** Posts a manual balancing adjustment directly against an account to correct its balance — a real, auditable ledger entry, not a direct edit of a derived number. */
export async function postManualAdjustment(params: {
  accountId: string;
  counterAccountId: string;
  direction: "debit" | "credit";
  amount: Decimal | number;
  currencyId: string;
  reason: string;
  actorUserId: string;
  // Caller-supplied (e.g. generated once when the form opens, reused across
  // retries of the same submission) — NOT derived from Date.now(), which
  // made every retry of an identical submission get a different id and slip
  // straight past postBalancedWithin's duplicate-posting guard.
  idempotencyKey: string;
}) {
  const amount = new Decimal(params.amount);
  const counterDirection = params.direction === "debit" ? "credit" : "debit";
  return runSerializable(async (tx) => {
    const adjustmentId = `manual-${params.idempotencyKey}`;
    const result = await postBalancedWithin(tx, {
      relatedDocumentType: "ManualAdjustment",
      relatedDocumentId: adjustmentId,
      actorUserId: params.actorUserId,
      entries: [
        { accountId: params.accountId, direction: params.direction, amount, currencyId: params.currencyId },
        { accountId: params.counterAccountId, direction: counterDirection, amount, currencyId: params.currencyId },
      ],
    });
    await tx.auditEvent.create({
      data: {
        actorUserId: params.actorUserId,
        action: "manual_ledger_adjustment",
        entityType: "Account",
        entityId: params.accountId,
        afterJson: { counterAccountId: params.counterAccountId, direction: params.direction, amount: amount.toString() },
        reason: params.reason,
      },
    });
    return result;
  });
}
