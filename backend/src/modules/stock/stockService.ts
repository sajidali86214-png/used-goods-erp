import type { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { runSerializable } from "../../lib/transaction.js";
import { Decimal, sumDecimal, assertEqual, assertNonNegative } from "../../lib/money.js";
import { controlAccount, postBalancedWithin, pkrCurrency } from "../finance/ledgerService.js";

interface ReceiveToInspectionInput {
  grnLineId?: string; // omit for opening-stock lots with no GRN (spec section 3.2)
  productId: string;
  gradeId?: string; // known grade mix at receipt (e.g. supplier-sorted AB/C bales) — defaults to Ungraded/Inspection
  supplierId?: string;
  originalCurrencyId: string;
  sourceUnitPrice: Decimal | number;
  exchangeRate: Decimal | number; // PKR per 1 unit of originalCurrencyId, locked now
  landedFreightTotal?: Decimal | number; // apportioned across this GRN's lines elsewhere; this is this line's share
  quantity: Decimal | number;
  binId: string;
  lotCode: string;
  actorUserId: string;
}

/**
 * Creates a Lot + its initial CostLayer from a GRN line, and records the
 * receiving movement. Landed cost = (price*qty + freight)/qty, fixed on the
 * cost layer at creation (spec section 6.4 worked example).
 *
 * If the receiver already knows the grade (a supplier-sorted AB/C bale,
 * entered at receiving time), the stock lands directly in "saleable" —
 * there's nothing left to inspect, so it shouldn't sit idle waiting for a
 * second manual step. Only an unspecified grade (true UNGRADED) goes to
 * "inspection", where it actually needs a human grading decision before
 * it can be sold.
 */
export async function receiveToInspection(input: ReceiveToInspectionInput) {
  return runSerializable(async (tx) => {
    const receiptGrade = input.gradeId
      ? await tx.grade.findUniqueOrThrow({ where: { id: input.gradeId } })
      : await tx.grade.findFirstOrThrow({ where: { code: "UNGRADED" } });
    const destinationState = input.gradeId ? "saleable" : "inspection";

    const qty = new Decimal(input.quantity);
    const unitPrice = new Decimal(input.sourceUnitPrice);
    const freight = new Decimal(input.landedFreightTotal ?? 0);
    const landedUnitCost = unitPrice.plus(freight.div(qty));

    const lot = await tx.lot.create({
      data: {
        lotCode: input.lotCode,
        grnLineId: input.grnLineId,
        supplierId: input.supplierId,
        productId: input.productId,
        originalCurrencyId: input.originalCurrencyId,
        sourceUnitPrice: unitPrice,
        exchangeRate: new Decimal(input.exchangeRate),
      },
    });

    if (!freight.isZero()) {
      await tx.landedCostAllocation.create({
        data: {
          lotId: lot.id,
          costType: "freight",
          amount: freight,
          currencyId: input.originalCurrencyId,
          approvedByUserId: input.actorUserId,
        },
      });
    }

    const costLayer = await tx.costLayer.create({
      data: {
        lotId: lot.id,
        gradeId: receiptGrade.id,
        binId: input.binId,
        quantityOriginal: qty,
        quantityRemaining: qty,
        unitCost: landedUnitCost,
      },
    });

    // GRNI (Goods Received Not Invoiced): receiving stock against a real GRN
    // line recognizes the inventory asset immediately — Dr Inventory / Cr
    // GRNI, a clearing liability that becomes real Accounts Payable once the
    // matching supplier invoice is approved (ledgerService.ts's
    // postSupplierInvoiceApproval). Opening-stock receipts (no grnLineId)
    // skip this — there's no supplier invoice to eventually clear it against.
    if (input.grnLineId) {
      const pkr = await pkrCurrency(tx);
      const inventory = await controlAccount(tx, "INVENTORY");
      const grni = await controlAccount(tx, "GRNI");
      const totalCost = landedUnitCost.times(qty);
      await postBalancedWithin(tx, {
        relatedDocumentType: "GRNLine",
        relatedDocumentId: input.grnLineId,
        actorUserId: input.actorUserId,
        entries: [
          { accountId: inventory.id, direction: "debit", amount: totalCost, currencyId: pkr.id },
          { accountId: grni.id, direction: "credit", amount: totalCost, currencyId: pkr.id },
        ],
      });
    }

    await tx.stockMovement.create({
      data: {
        type: destinationState === "saleable" ? "receive_to_saleable" : "receive_to_inspection",
        productId: input.productId,
        gradeId: receiptGrade.id,
        binId: input.binId,
        costLayerId: costLayer.id,
        quantity: qty,
        relatedDocumentType: input.grnLineId ? "GRNLine" : "OpeningStock",
        relatedDocumentId: input.grnLineId ?? lot.id,
        actorUserId: input.actorUserId,
      },
    });

    await upsertStockState(tx, {
      productId: input.productId,
      gradeId: receiptGrade.id,
      binId: input.binId,
      costLayerId: costLayer.id,
      state: destinationState,
      onHandDelta: qty,
    });

    return { lot, costLayer };
  });
}

interface GradeSplit {
  gradeId: string;
  binId: string;
  quantity: Decimal | number;
}

interface GradeTransferInput {
  sourceCostLayerId: string;
  splits: GradeSplit[];
  actorUserId: string;
  sourceState?: string; // defaults to "inspection" — the state the source quantity is being decremented from
  destinationState?: string; // defaults to "saleable"
  allowPartialSource?: boolean; // docs/07-fleek-flow-fixes.md Fix 4 — lets splits total less than the source state's on-hand quantity, leaving the rest in place, instead of requiring the whole batch be graded in one call
}

/**
 * Splits a cost layer's remaining quantity across one or more grade/bin
 * destinations at the SAME unit cost. Acceptance test #1: quantity and total
 * cost are conserved; grading alone never changes unit cost.
 *
 * Pass `tx` to run inside a caller's own transaction (docs/07-fleek-flow-
 * fixes.md Fix 2) instead of opening a separate one of its own — omit it for
 * a standalone call, which keeps today's self-contained behavior.
 */
export async function gradeTransfer(input: GradeTransferInput, outerTx?: Prisma.TransactionClient) {
  const body = async (tx: Prisma.TransactionClient) => {
    const source = await tx.costLayer.findUniqueOrThrow({
      where: { id: input.sourceCostLayerId },
      include: { lot: true },
    });
    const productId = source.lot.productId;

    const splitQuantities = input.splits.map((s) => new Decimal(s.quantity));
    const totalSplit = sumDecimal(splitQuantities);

    // Conserve against the SOURCE STATE's own on-hand quantity, not the cost
    // layer's overall quantityRemaining — the two only coincide for a
    // freshly-received lot, where "inspection" (the default sourceState) is
    // the layer's only state. A "returning_from_fleek" source can share its
    // cost layer with untouched "saleable" stock from the same lot, so
    // conserving against the whole layer would wrongly block (or wrongly
    // allow) a partial transfer of just the returning portion.
    const sourceState = input.sourceState ?? "inspection";
    const sourceStateRow = await tx.stockState.findUniqueOrThrow({
      where: {
        productId_gradeId_binId_costLayerId_state: {
          productId,
          gradeId: source.gradeId,
          binId: source.binId,
          costLayerId: source.id,
          state: sourceState,
        },
      },
    });
    if (input.allowPartialSource) {
      if (totalSplit.greaterThan(sourceStateRow.onHandQty)) {
        throw new Error(
          `Cannot transfer ${totalSplit.toString()} — only ${sourceStateRow.onHandQty.toString()} available in this "${sourceState}" batch`,
        );
      }
    } else {
      assertEqual(
        totalSplit,
        sourceStateRow.onHandQty,
        `Grading transfer must conserve the full "${sourceState}" on-hand quantity`,
      );
    }

    const remainingAfter = source.quantityRemaining.minus(totalSplit);
    assertNonNegative(remainingAfter, "Source cost layer would go negative");

    await tx.costLayer.update({
      where: { id: source.id },
      data: { quantityRemaining: remainingAfter },
    });

    await tx.stockMovement.create({
      data: {
        type: "grading_transfer",
        productId,
        gradeId: source.gradeId,
        binId: source.binId,
        costLayerId: source.id,
        quantity: totalSplit,
        relatedDocumentType: "CostLayer",
        relatedDocumentId: source.id,
        actorUserId: input.actorUserId,
      },
    });

    await upsertStockState(tx, {
      productId,
      gradeId: source.gradeId,
      binId: source.binId,
      costLayerId: source.id,
      state: sourceState,
      onHandDelta: totalSplit.negated(),
    });

    const destinationState = input.destinationState ?? "saleable";
    const created = [];

    for (let i = 0; i < input.splits.length; i++) {
      const split = input.splits[i]!;
      const qty = splitQuantities[i]!;

      const newLayer = await tx.costLayer.create({
        data: {
          lotId: source.lotId,
          gradeId: split.gradeId,
          binId: split.binId,
          quantityOriginal: qty,
          quantityRemaining: qty,
          unitCost: source.unitCost, // conserved — grading never changes cost
          splitFromLayerId: source.id,
        },
      });

      await tx.stockMovement.create({
        data: {
          type: "grading_transfer",
          productId,
          gradeId: split.gradeId,
          binId: split.binId,
          costLayerId: newLayer.id,
          quantity: qty,
          relatedDocumentType: "CostLayer",
          relatedDocumentId: source.id,
          actorUserId: input.actorUserId,
        },
      });

      await upsertStockState(tx, {
        productId,
        gradeId: split.gradeId,
        binId: split.binId,
        costLayerId: newLayer.id,
        state: destinationState,
        onHandDelta: qty,
      });

      created.push(newLayer);
    }

    return { source: { id: source.id, quantityRemaining: remainingAfter }, created };
  };
  return outerTx ? body(outerTx) : runSerializable(body);
}

interface ReceiveDispatchedStockBackInput {
  costLayerId: string;
  quantity: Decimal | number;
  destinationState: string;
  actorUserId: string;
  relatedDocumentType: string;
  relatedDocumentId: string;
}

/**
 * Brings already-dispatched stock back onto the books, at its original cost
 * layer — used when pieces physically return with no ReturnRequest/customer
 * claim behind them (docs/06-fleek-order-flow.md: Fleek QC-rejected pieces,
 * or an order cancelled after dispatch). dispatchPickAllocation's dispatch
 * step is destructive — it decrements CostLayer.quantityRemaining with no
 * surviving StockState row — so there is nothing to "transfer" the way
 * gradeTransfer does; this reverses that decrement and creates/increments a
 * StockState row at destinationState instead. Mirrors the stock half of
 * returnService.ts's receiveReturnLine, minus the ReturnRequest/claim
 * bookkeeping that doesn't apply here.
 */
export async function receiveDispatchedStockBack(
  input: ReceiveDispatchedStockBackInput,
  outerTx?: Prisma.TransactionClient,
) {
  const body = async (tx: Prisma.TransactionClient) => {
    const qty = new Decimal(input.quantity);
    const costLayer = await tx.costLayer.findUniqueOrThrow({
      where: { id: input.costLayerId },
      include: { lot: true },
    });
    const productId = costLayer.lot.productId;

    await tx.costLayer.update({
      where: { id: costLayer.id },
      data: { quantityRemaining: costLayer.quantityRemaining.plus(qty) },
    });

    await upsertStockState(tx, {
      productId,
      gradeId: costLayer.gradeId,
      binId: costLayer.binId,
      costLayerId: costLayer.id,
      state: input.destinationState,
      onHandDelta: qty,
    });

    await tx.stockMovement.create({
      data: {
        type: "receive_dispatched_stock_back",
        productId,
        gradeId: costLayer.gradeId,
        binId: costLayer.binId,
        costLayerId: costLayer.id,
        quantity: qty,
        relatedDocumentType: input.relatedDocumentType,
        relatedDocumentId: input.relatedDocumentId,
        actorUserId: input.actorUserId,
      },
    });

    return { costLayerId: costLayer.id, gradeId: costLayer.gradeId, binId: costLayer.binId };
  };
  return outerTx ? body(outerTx) : runSerializable(body);
}

interface WriteOffInput {
  costLayerId: string;
  state: string;
  quantity: Decimal | number;
  actorUserId: string;
  reason: string;
}

/** Posts a write-off/adjustment movement. Never allows on-hand to go negative. */
export async function writeOff(input: WriteOffInput) {
  return runSerializable(async (tx) => {
    const costLayer = await tx.costLayer.findUniqueOrThrow({
      where: { id: input.costLayerId },
      include: { lot: true },
    });
    const productId = costLayer.lot.productId;
    const qty = new Decimal(input.quantity);

    const remainingAfter = costLayer.quantityRemaining.minus(qty);
    assertNonNegative(remainingAfter, "Write-off would take cost layer below zero");

    await tx.costLayer.update({
      where: { id: costLayer.id },
      data: { quantityRemaining: remainingAfter },
    });

    await tx.stockMovement.create({
      data: {
        type: "write_off",
        productId,
        gradeId: costLayer.gradeId,
        binId: costLayer.binId,
        costLayerId: costLayer.id,
        quantity: qty,
        relatedDocumentType: "WriteOffReason",
        relatedDocumentId: randomUUID(),
        actorUserId: input.actorUserId,
      },
    });

    await upsertStockState(tx, {
      productId,
      gradeId: costLayer.gradeId,
      binId: costLayer.binId,
      costLayerId: costLayer.id,
      state: input.state,
      onHandDelta: qty.negated(),
    });

    return { costLayerId: costLayer.id, quantityRemaining: remainingAfter };
  });
}

async function upsertStockState(
  tx: Prisma.TransactionClient,
  params: {
    productId: string;
    gradeId: string;
    binId: string;
    costLayerId: string;
    state: string;
    onHandDelta: Decimal;
  },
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

  if (!existing) {
    const onHandQty = params.onHandDelta;
    assertNonNegative(onHandQty, "New stock state cannot start negative");
    return tx.stockState.create({
      data: {
        productId: params.productId,
        gradeId: params.gradeId,
        binId: params.binId,
        costLayerId: params.costLayerId,
        state: params.state,
        onHandQty,
      },
    });
  }

  const onHandQty = existing.onHandQty.plus(params.onHandDelta);
  assertNonNegative(onHandQty, "Stock state on-hand quantity cannot go negative");

  return tx.stockState.update({
    where: { id: existing.id },
    data: { onHandQty, version: { increment: 1 } },
  });
}
