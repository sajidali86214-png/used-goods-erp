import { prisma } from "../../lib/prisma.js";
import { Decimal, sumDecimal } from "../../lib/money.js";
import { runSerializable } from "../../lib/transaction.js";
import { postSupplierInvoiceApproval } from "../finance/ledgerService.js";

interface CreateInvoiceLineInput {
  grnLineId: string;
  quantity: Decimal | number;
  unitPrice: Decimal | number;
}

// Small absolute tolerance, not a percentage — this is the three-way match's
// only judgment call, and an exact-equality check would flag harmless
// rounding as a variance on every single invoice.
const VARIANCE_TOLERANCE = new Decimal("0.01");

/**
 * Three-way match: each line must trace to a specific received GRN line
 * (what actually arrived), optionally compared against that GRN line's own
 * PO line (what was ordered, if any — a direct receipt has none). A mismatch
 * in quantity or price never blocks creation — it just flags `hasVariance`
 * and records why on the line, so the invoice can still be entered and held
 * for a more deliberate approval (spec section 4).
 */
export async function createSupplierInvoice(params: {
  supplierId: string;
  poId?: string;
  currencyId: string;
  invoiceDate: Date;
  dueDate?: Date;
  lines: CreateInvoiceLineInput[];
  actorUserId: string;
}) {
  return runSerializable(async (tx) => {
    let hasVariance = false;
    const lineData = [];

    for (const line of params.lines) {
      const grnLine = await tx.gRNLine.findUniqueOrThrow({
        where: { id: line.grnLineId },
        include: { poLine: true },
      });
      const quantity = new Decimal(line.quantity);
      const unitPrice = new Decimal(line.unitPrice);
      const amount = quantity.times(unitPrice);

      const mismatches: string[] = [];
      if (quantity.minus(grnLine.receivedQty).abs().greaterThan(VARIANCE_TOLERANCE)) {
        mismatches.push(`Invoiced quantity ${quantity.toString()} differs from received quantity ${grnLine.receivedQty.toString()}`);
      }
      if (grnLine.poLine && unitPrice.minus(grnLine.poLine.unitPrice).abs().greaterThan(VARIANCE_TOLERANCE)) {
        mismatches.push(`Invoiced unit price ${unitPrice.toString()} differs from PO unit price ${grnLine.poLine.unitPrice.toString()}`);
      }
      if (mismatches.length > 0) hasVariance = true;

      lineData.push({
        grnLineId: line.grnLineId,
        quantity,
        unitPrice,
        amount,
        varianceNotes: mismatches.length > 0 ? mismatches.join("; ") : undefined,
      });
    }

    const amount = sumDecimal(lineData.map((l) => l.amount));

    return tx.supplierInvoice.create({
      data: {
        supplierId: params.supplierId,
        poId: params.poId,
        currencyId: params.currencyId,
        amount,
        invoiceDate: params.invoiceDate,
        dueDate: params.dueDate,
        hasVariance,
        lines: { create: lineData },
      },
      include: { lines: true },
    });
  });
}

/**
 * Converts the receipt-time GRNI liability into real Accounts Payable
 * (ledgerService.ts's postSupplierInvoiceApproval). A disputed invoice must
 * be cleared of its dispute first — approving it would recognize a payable
 * for an amount the business has already flagged as wrong.
 */
export async function approveSupplierInvoice(invoiceId: string, actorUserId: string) {
  const invoice = await prisma.supplierInvoice.findUniqueOrThrow({ where: { id: invoiceId } });
  if (invoice.approvalStatus !== "pending_approval") {
    throw new Error(`Cannot approve an invoice with approvalStatus "${invoice.approvalStatus}"`);
  }
  if (invoice.isDisputed) {
    throw new Error("Cannot approve a disputed invoice — resolve the dispute first");
  }

  await postSupplierInvoiceApproval(invoice.id, actorUserId);

  return prisma.supplierInvoice.update({
    where: { id: invoice.id },
    data: { approvalStatus: "approved", approvedByUserId: actorUserId, approvedAt: new Date() },
  });
}

/** Blocks approval until cleared — there's no "un-dispute" route yet since nothing has asked for one. */
export async function disputeSupplierInvoice(invoiceId: string, reason: string, actorUserId: string) {
  return runSerializable(async (tx) => {
    const invoice = await tx.supplierInvoice.update({
      where: { id: invoiceId },
      data: { isDisputed: true },
    });

    await tx.auditEvent.create({
      data: {
        entityType: "SupplierInvoice",
        entityId: invoice.id,
        action: "dispute_invoice",
        actorUserId,
        reason,
      },
    });

    return invoice;
  });
}

/**
 * How much of an approved invoice is still actually owed in cash: the
 * invoice amount, less whatever's already been matched against a prepaid
 * advance, less whatever's already been paid directly against it. Shared by
 * the payment guard below and reportService.ts's AP visibility, so both
 * agree on what "outstanding" means.
 */
export async function getInvoiceOutstanding(invoiceId: string) {
  const invoice = await prisma.supplierInvoice.findUniqueOrThrow({
    where: { id: invoiceId },
    include: { payments: true },
  });
  const alreadyPaid = sumDecimal(invoice.payments.map((p) => p.amount));
  return invoice.amount.minus(invoice.matchedAdvance).minus(alreadyPaid);
}

/**
 * Records a direct cash payment against an approved invoice's Accounts
 * Payable — never more than what's actually still outstanding (amount,
 * less any matched advance, less any prior payment). Doesn't post to the
 * ledger itself; the route calls ledgerService.ts's `postSupplierPayment`
 * right after, same split as recordSupplierAdvance/postSupplierAdvance.
 */
export async function recordSupplierInvoicePayment(params: {
  invoiceId: string;
  amount: Decimal | number;
  paidAt: Date;
  paymentMethodAccountId: string;
  reference?: string;
  receiptMediaAssetId?: string;
}) {
  const invoice = await prisma.supplierInvoice.findUniqueOrThrow({ where: { id: params.invoiceId } });
  if (invoice.approvalStatus !== "approved") {
    throw new Error(`Cannot pay an invoice with approvalStatus "${invoice.approvalStatus}" — approve it first`);
  }
  if (invoice.isDisputed) {
    throw new Error("Cannot pay a disputed invoice — resolve the dispute first");
  }

  const amount = new Decimal(params.amount);
  const outstanding = await getInvoiceOutstanding(invoice.id);
  if (amount.greaterThan(outstanding)) {
    throw new Error(`Payment ${amount.toString()} exceeds the outstanding balance ${outstanding.toString()} for this invoice`);
  }

  return prisma.supplierPayment.create({
    data: {
      supplierId: invoice.supplierId,
      invoiceId: invoice.id,
      amount,
      currencyId: invoice.currencyId,
      paidAt: params.paidAt,
      paymentMethodAccountId: params.paymentMethodAccountId,
      reference: params.reference,
      receiptMediaAssetId: params.receiptMediaAssetId,
    },
  });
}

/** Feeds the "new invoice" form: the GRN lines on this PO that no invoice line has been raised against yet. */
export async function getUninvoicedGrnLines(poId: string) {
  const po = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: poId }, include: { lines: true } });
  const poLineIds = po.lines.map((l) => l.id);
  if (poLineIds.length === 0) return [];

  const grnLines = await prisma.gRNLine.findMany({
    where: { poLineId: { in: poLineIds } },
    include: { product: true, grade: true, poLine: true, invoiceLines: true },
    orderBy: { id: "asc" },
  });

  return grnLines.filter((g) => g.invoiceLines.length === 0);
}

/**
 * One-click invoice creation straight from a GRN: every line on it that
 * hasn't been invoiced yet becomes an invoice line, priced at its PO's unit
 * price when it has one, falling back to the price actually paid for that
 * line's lot (Lot.sourceUnitPrice — always present, PO-linked or not) when
 * it doesn't. Delegates the actual creation (and its three-way match) to
 * createSupplierInvoice so there's one source of truth for that logic.
 */
export async function createSupplierInvoiceFromGrn(params: { grnId: string; invoiceDate?: Date; dueDate?: Date; actorUserId: string }) {
  const grn = await prisma.gRN.findUniqueOrThrow({
    where: { id: params.grnId },
    include: {
      supplier: true,
      lines: { include: { poLine: { include: { po: true } }, invoiceLines: true, lots: true, product: true } },
    },
  });

  const uninvoiced = grn.lines.filter((l) => l.invoiceLines.length === 0);
  if (uninvoiced.length === 0) {
    throw new Error("Every line on this GRN has already been invoiced");
  }

  const lines = uninvoiced.map((line) => {
    const unitPrice = line.poLine?.unitPrice ?? line.lots[0]?.sourceUnitPrice;
    if (unitPrice === undefined) {
      throw new Error(`${line.product.skuCode}: no PO price and no recorded purchase price to invoice this line at`);
    }
    return { grnLineId: line.id, quantity: line.receivedQty, unitPrice };
  });

  // A GRN normally carries lines from a single PO (or none); when it does,
  // that becomes the invoice's PO — informational linkage only, not used
  // for pricing beyond what's already resolved per line above.
  const poIds = new Set(uninvoiced.map((l) => l.poLine?.poId).filter((id): id is string => !!id));
  const poId = poIds.size === 1 ? [...poIds][0] : undefined;

  return createSupplierInvoice({
    supplierId: grn.supplierId,
    poId,
    currencyId: grn.supplier.defaultCurrencyId,
    invoiceDate: params.invoiceDate ?? new Date(),
    dueDate: params.dueDate,
    lines,
    actorUserId: params.actorUserId,
  });
}
