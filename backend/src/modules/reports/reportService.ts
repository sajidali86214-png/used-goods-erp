import { prisma } from "../../lib/prisma.js";
import { Decimal, sumDecimal } from "../../lib/money.js";
import { getAccountBalance } from "../finance/ledgerService.js";
import { computeOrderCostSummary } from "../sales/salesOrderService.js";
import { convertOrderAmountToPkr } from "../finance/currencyService.js";

/**
 * Operational dashboard: on-hand/reserved/available by state, across all
 * products (spec section 12). "Available" only applies to the saleable
 * state — other states (inspection/picking/repair/damaged/...) are shown
 * as plain on-hand totals since nothing is ever reserved against them.
 */
export async function getStockSummary() {
  const states = await prisma.stockState.findMany();
  const byState = new Map<string, { onHandQty: Decimal; reservedQty: Decimal }>();

  for (const s of states) {
    const bucket = byState.get(s.state) ?? { onHandQty: new Decimal(0), reservedQty: new Decimal(0) };
    bucket.onHandQty = bucket.onHandQty.plus(s.onHandQty);
    bucket.reservedQty = bucket.reservedQty.plus(s.reservedQty);
    byState.set(s.state, bucket);
  }

  return [...byState.entries()].map(([state, b]) => ({
    state,
    onHandQty: b.onHandQty,
    reservedQty: b.reservedQty,
    availableQty: state === "saleable" ? b.onHandQty.minus(b.reservedQty) : null,
  }));
}

/**
 * Unsold inventory value = sum(quantityRemaining * unitCost) across every
 * cost layer still owned by the business (spec section 12: "unsold
 * inventory value", distinguished from recognized sales / cash received).
 * Grouped by product for a lot-level drill-down.
 */
export async function getInventoryValuation() {
  const costLayers = await prisma.costLayer.findMany({ include: { lot: { include: { product: true } } } });

  const byProduct = new Map<string, { productId: string; skuCode: string; quantityRemaining: Decimal; value: Decimal }>();
  for (const cl of costLayers) {
    if (cl.quantityRemaining.isZero()) continue;
    const key = cl.lot.productId;
    const bucket =
      byProduct.get(key) ??
      { productId: key, skuCode: cl.lot.product.skuCode, quantityRemaining: new Decimal(0), value: new Decimal(0) };
    bucket.quantityRemaining = bucket.quantityRemaining.plus(cl.quantityRemaining);
    bucket.value = bucket.value.plus(cl.quantityRemaining.times(cl.unitCost));
    byProduct.set(key, bucket);
  }

  const lines = [...byProduct.values()];
  return { lines, totalValue: sumDecimal(lines.map((l) => l.value)) };
}

/**
 * Same unsold-inventory valuation as getInventoryValuation, grouped by
 * category instead of product — "how much of our money is tied up in
 * Bags vs Shoes", with each category's % contribution to the total, for
 * the dashboard's category-level inventory view.
 */
export async function getInventoryValueByCategory() {
  const costLayers = await prisma.costLayer.findMany({
    include: { lot: { include: { product: { include: { category: true } } } } },
  });

  const byCategory = new Map<string, { categoryId: string; categoryName: string; quantityRemaining: Decimal; value: Decimal }>();
  for (const cl of costLayers) {
    if (cl.quantityRemaining.isZero()) continue;
    const category = cl.lot.product.category;
    const key = category?.id ?? "uncategorized";
    const bucket =
      byCategory.get(key) ??
      { categoryId: key, categoryName: category?.name ?? "Uncategorized", quantityRemaining: new Decimal(0), value: new Decimal(0) };
    bucket.quantityRemaining = bucket.quantityRemaining.plus(cl.quantityRemaining);
    bucket.value = bucket.value.plus(cl.quantityRemaining.times(cl.unitCost));
    byCategory.set(key, bucket);
  }

  const totalValue = sumDecimal([...byCategory.values()].map((l) => l.value));
  const lines = [...byCategory.values()]
    .map((l) => ({
      ...l,
      contributionPct: totalValue.isZero() ? new Decimal(0) : l.value.times(100).div(totalValue).toDecimalPlaces(2),
    }))
    .sort((a, b) => b.value.minus(a.value).toNumber());

  return { lines, totalValue };
}

/**
 * Per-product stock levels across all grades/bins/states, for the main
 * inventory list view. Deliberately excludes unit cost — that stays behind
 * cost.view (see getInventoryValuation) — so a stock.count-only role (e.g.
 * a picker) can see quantities without seeing valuation.
 */
export async function getStockLevelsByProduct() {
  const states = await prisma.stockState.findMany({ include: { product: true } });
  const byProduct = new Map<
    string,
    { productId: string; skuCode: string; name: string; onHandQty: Decimal; reservedQty: Decimal; availableQty: Decimal }
  >();

  for (const s of states) {
    const key = s.productId;
    const bucket =
      byProduct.get(key) ??
      { productId: key, skuCode: s.product.skuCode, name: s.product.name, onHandQty: new Decimal(0), reservedQty: new Decimal(0), availableQty: new Decimal(0) };
    bucket.onHandQty = bucket.onHandQty.plus(s.onHandQty);
    bucket.reservedQty = bucket.reservedQty.plus(s.reservedQty);
    if (s.state === "saleable") bucket.availableQty = bucket.availableQty.plus(s.onHandQty.minus(s.reservedQty));
    byProduct.set(key, bucket);
  }

  return [...byProduct.values()]
    .filter((b) => b.onHandQty.greaterThan(0))
    .sort((a, b) => a.skuCode.localeCompare(b.skuCode));
}

/**
 * The main inventory list view, rebuilt around what the business actually
 * needs to see at a glance: on-hand vs available vs reserved vs still-in-
 * inspection, a grade breakdown (A/B/C/Ungraded/mixes) per product, and —
 * for cost.view only — average landed cost and total value. Supports the
 * same filters the screen offers (category/brand/grade/stock-status/
 * search), every filter defaulting to "match everything" so picking just
 * one doesn't require picking the rest.
 */
export async function getInventoryOverview(filters: {
  categoryId?: string;
  brandId?: string;
  gradeId?: string;
  lotId?: string;
  search?: string;
  stockStatus?: "available" | "awaiting_inspection" | "reserved";
  includeCost: boolean;
}) {
  const states = await prisma.stockState.findMany({
    where: {
      gradeId: filters.gradeId,
      ...(filters.lotId ? { costLayer: { lotId: filters.lotId } } : {}),
      product: {
        categoryId: filters.categoryId,
        brandId: filters.brandId,
        ...(filters.search
          ? { OR: [{ name: { contains: filters.search, mode: "insensitive" } }, { skuCode: { contains: filters.search, mode: "insensitive" } }] }
          : {}),
      },
      ...(filters.stockStatus === "awaiting_inspection" ? { state: "inspection" } : {}),
      ...(filters.stockStatus === "reserved" ? { reservedQty: { gt: 0 } } : {}),
    },
    include: {
      product: { include: { category: true, brand: true } },
      grade: true,
      costLayer: filters.includeCost,
    },
  });

  interface Bucket {
    productId: string;
    skuCode: string;
    name: string;
    categoryId: string | null;
    categoryName: string | null;
    brandId: string | null;
    brandName: string | null;
    onHandQty: Decimal;
    availableQty: Decimal;
    reservedQty: Decimal;
    inspectionQty: Decimal;
    repairQty: Decimal;
    damagedQty: Decimal;
    gradeQty: Map<string, Decimal>;
    costWeightedTotal: Decimal;
    costWeightedQty: Decimal;
  }
  const byProduct = new Map<string, Bucket>();

  for (const s of states) {
    const key = s.productId;
    const bucket =
      byProduct.get(key) ??
      ({
        productId: key,
        skuCode: s.product.skuCode,
        name: s.product.name,
        categoryId: s.product.categoryId,
        categoryName: s.product.category?.name ?? null,
        brandId: s.product.brandId,
        brandName: s.product.brand?.name ?? null,
        onHandQty: new Decimal(0),
        availableQty: new Decimal(0),
        reservedQty: new Decimal(0),
        inspectionQty: new Decimal(0),
        repairQty: new Decimal(0),
        damagedQty: new Decimal(0),
        gradeQty: new Map<string, Decimal>(),
        costWeightedTotal: new Decimal(0),
        costWeightedQty: new Decimal(0),
      } satisfies Bucket);

    bucket.onHandQty = bucket.onHandQty.plus(s.onHandQty);
    bucket.reservedQty = bucket.reservedQty.plus(s.reservedQty);
    if (s.state === "saleable") bucket.availableQty = bucket.availableQty.plus(s.onHandQty.minus(s.reservedQty));
    if (s.state === "inspection") bucket.inspectionQty = bucket.inspectionQty.plus(s.onHandQty);
    if (s.state === "repair") bucket.repairQty = bucket.repairQty.plus(s.onHandQty);
    if (s.state === "damaged") bucket.damagedQty = bucket.damagedQty.plus(s.onHandQty);

    const gradeCode = s.grade.code;
    bucket.gradeQty.set(gradeCode, (bucket.gradeQty.get(gradeCode) ?? new Decimal(0)).plus(s.onHandQty));

    if (filters.includeCost && s.costLayer) {
      bucket.costWeightedTotal = bucket.costWeightedTotal.plus(s.onHandQty.times(s.costLayer.unitCost));
      bucket.costWeightedQty = bucket.costWeightedQty.plus(s.onHandQty);
    }

    byProduct.set(key, bucket);
  }

  const rows = [...byProduct.values()]
    .filter((b) => b.onHandQty.greaterThan(0))
    .filter((b) => (filters.stockStatus === "available" ? b.availableQty.greaterThan(0) : true))
    .map((b) => ({
      productId: b.productId,
      skuCode: b.skuCode,
      name: b.name,
      categoryId: b.categoryId,
      categoryName: b.categoryName,
      brandId: b.brandId,
      brandName: b.brandName,
      onHandQty: b.onHandQty,
      availableQty: b.availableQty,
      reservedQty: b.reservedQty,
      inspectionQty: b.inspectionQty,
      repairQty: b.repairQty,
      damagedQty: b.damagedQty,
      gradeBreakdown: [...b.gradeQty.entries()].map(([gradeCode, qty]) => ({ gradeCode, qty })),
      avgUnitCost: filters.includeCost && b.costWeightedQty.greaterThan(0) ? b.costWeightedTotal.div(b.costWeightedQty) : null,
      totalValue: filters.includeCost ? b.costWeightedTotal : null,
    }))
    .sort((a, b) => a.skuCode.localeCompare(b.skuCode));

  const totals = {
    onHandQty: sumDecimal(rows.map((r) => r.onHandQty)),
    availableQty: sumDecimal(rows.map((r) => r.availableQty)),
    reservedQty: sumDecimal(rows.map((r) => r.reservedQty)),
    inspectionQty: sumDecimal(rows.map((r) => r.inspectionQty)),
    repairQty: sumDecimal(rows.map((r) => r.repairQty)),
    damagedQty: sumDecimal(rows.map((r) => r.damagedQty)),
    totalValue: filters.includeCost ? sumDecimal(rows.map((r) => r.totalValue ?? new Decimal(0))) : null,
  };

  return { rows, totals };
}

/** Grade/bin/state breakdown for a single product — the inventory detail drill-down. */
export async function getProductStockDetail(productId: string) {
  const product = await prisma.product.findUniqueOrThrow({ where: { id: productId } });
  const states = await prisma.stockState.findMany({
    where: { productId },
    include: { grade: true, bin: true },
  });

  const rows = states
    .filter((s) => s.onHandQty.greaterThan(0) || s.reservedQty.greaterThan(0))
    .map((s) => ({
      state: s.state,
      gradeId: s.gradeId,
      gradeCode: s.grade.code,
      binId: s.binId,
      binCode: s.bin.code,
      costLayerId: s.costLayerId,
      onHandQty: s.onHandQty,
      reservedQty: s.reservedQty,
      availableQty: s.state === "saleable" ? s.onHandQty.minus(s.reservedQty) : null,
    }));

  return { productId: product.id, skuCode: product.skuCode, name: product.name, rows };
}

/** Purchase orders with outstanding (ordered - received) quantity on any line. */
export async function getPendingReceipts() {
  const pos = await prisma.purchaseOrder.findMany({
    where: { status: { in: ["approved", "draft"] } },
    include: { lines: true, supplier: true },
  });

  const results = [];
  for (const po of pos) {
    const lineStatuses = [];
    for (const line of po.lines) {
      const grnLines = await prisma.gRNLine.findMany({ where: { poLineId: line.id } });
      const receivedQty = sumDecimal(grnLines.map((g) => g.receivedQty));
      const outstandingQty = line.orderedQty.minus(receivedQty);
      if (outstandingQty.greaterThan(0)) {
        lineStatuses.push({ lineId: line.id, productId: line.productId, outstandingQty });
      }
    }
    if (lineStatuses.length > 0) {
      results.push({ poId: po.id, poNumber: po.poNumber, supplierName: po.supplier.name, lines: lineStatuses });
    }
  }
  return results;
}

/**
 * Purchase orders where real money has already gone out (a supplier
 * advance) but stock is still outstanding on at least one line — the
 * "paid-but-unreceived" case spec section 8 calls out as its own dashboard
 * card, distinct from "POs with outstanding receipt" generally (which
 * includes POs nothing has been paid against yet).
 */
export async function getPaidButUnreceivedPurchases() {
  const pos = await prisma.purchaseOrder.findMany({
    where: { status: { in: ["approved", "draft"] } },
    include: { lines: true, supplier: true },
  });

  const results = [];
  for (const po of pos) {
    const advances = await prisma.supplierAdvance.findMany({ where: { poId: po.id } });
    const totalAdvance = sumDecimal(advances.map((a) => a.amount));
    if (totalAdvance.lessThanOrEqualTo(0)) continue;

    let outstandingQty = new Decimal(0);
    for (const line of po.lines) {
      const grnLines = await prisma.gRNLine.findMany({ where: { poLineId: line.id } });
      const receivedQty = sumDecimal(grnLines.map((g) => g.receivedQty));
      outstandingQty = outstandingQty.plus(line.orderedQty.minus(receivedQty));
    }
    if (outstandingQty.greaterThan(0)) {
      results.push({ poId: po.id, poNumber: po.poNumber, supplierName: po.supplier.name, totalAdvance, outstandingQty });
    }
  }
  return results;
}

/** Sales orders not yet fully dispatched/delivered. */
export async function getUnfulfilledOrders() {
  return prisma.salesOrder.findMany({
    where: {
      status: { in: ["draft", "confirmed", "partially_cancelled"] },
      fulfilmentStatus: { notIn: ["delivered"] },
    },
    include: { customer: true, lines: true },
  });
}

/** Count of sales orders by fulfilmentStatus — spec section 8's "dispatched/delivered summary". */
export async function getFulfilmentSummary() {
  const orders = await prisma.salesOrder.groupBy({ by: ["fulfilmentStatus"], _count: { _all: true } });
  const counts: Record<string, number> = {};
  for (const o of orders) counts[o.fulfilmentStatus] = o._count._all;
  return counts;
}

/** Return requests not yet resolved. */
export async function getPendingReturns() {
  return prisma.returnRequest.findMany({
    where: { status: { not: "resolved" } },
    include: { lines: true, order: { include: { customer: true } } },
  });
}

/** Refunds requested/partially refunded but not yet fully paid out. */
export async function getPendingRefunds() {
  return prisma.refund.findMany({ where: { status: { in: ["pending", "partially_refunded"] } } });
}

/**
 * Stock aging: for each product, how long its oldest still-owned cost layer
 * has been sitting (days since that layer was created), plus the total
 * quantity still remaining across all its layers (any state) and its value.
 * Spec section 12 lists "stock aging" as an operational report.
 */
export async function getStockAging() {
  const costLayers = await prisma.costLayer.findMany({
    where: { quantityRemaining: { gt: 0 } },
    include: { lot: { include: { product: true } } },
  });

  const now = Date.now();
  const byProduct = new Map<
    string,
    { productId: string; skuCode: string; oldestAgeDays: number; quantityRemaining: Decimal; value: Decimal }
  >();

  for (const cl of costLayers) {
    const ageDays = Math.floor((now - cl.createdAt.getTime()) / (1000 * 60 * 60 * 24));
    const key = cl.lot.productId;
    const bucket =
      byProduct.get(key) ??
      { productId: key, skuCode: cl.lot.product.skuCode, oldestAgeDays: 0, quantityRemaining: new Decimal(0), value: new Decimal(0) };
    bucket.oldestAgeDays = Math.max(bucket.oldestAgeDays, ageDays);
    bucket.quantityRemaining = bucket.quantityRemaining.plus(cl.quantityRemaining);
    bucket.value = bucket.value.plus(cl.quantityRemaining.times(cl.unitCost));
    byProduct.set(key, bucket);
  }

  return [...byProduct.values()].sort((a, b) => b.oldestAgeDays - a.oldestAgeDays);
}

/**
 * Per-supplier: total advances paid, how much of that is still unapplied
 * to an invoice, and how many purchase orders still have outstanding
 * (ordered - received) quantity. Spec section 12: "supplier performance".
 */
export async function getSupplierBalances() {
  const suppliers = await prisma.supplier.findMany({ where: { isActive: true } });
  const results = [];

  for (const supplier of suppliers) {
    const advances = await prisma.supplierAdvance.findMany({ where: { supplierId: supplier.id } });
    const invoices = await prisma.supplierInvoice.findMany({ where: { supplierId: supplier.id } });
    const credits = await prisma.supplierCredit.findMany({ where: { supplierId: supplier.id } });
    const totalAdvancesPaid = sumDecimal(advances.map((a) => a.amount));
    const totalMatched = sumDecimal(invoices.map((i) => i.matchedAdvance));
    const totalCredited = sumDecimal(credits.map((c) => c.amount));
    const unappliedAdvance = totalAdvancesPaid.minus(totalMatched).plus(totalCredited);

    // AP visibility: an approved invoice's outstanding balance is its
    // amount, less whatever's matched against a prepaid advance, less
    // whatever's actually been paid in cash against it directly (same
    // formula as supplierInvoiceService.ts's getInvoiceOutstanding).
    const approvedInvoices = invoices.filter((i) => i.approvalStatus === "approved");
    const payments = await prisma.supplierPayment.findMany({ where: { supplierId: supplier.id, invoiceId: { not: null } } });
    const paidByInvoiceId = new Map<string, Decimal>();
    for (const p of payments) {
      paidByInvoiceId.set(p.invoiceId!, (paidByInvoiceId.get(p.invoiceId!) ?? new Decimal(0)).plus(p.amount));
    }
    const outstandingFor = (i: (typeof approvedInvoices)[number]) =>
      i.amount.minus(i.matchedAdvance).minus(paidByInvoiceId.get(i.id) ?? new Decimal(0));
    const invoicedUnpaid = sumDecimal(approvedInvoices.map(outstandingFor));
    const now = new Date();
    const overdueAmount = sumDecimal(
      approvedInvoices
        .filter((i) => !i.isDisputed && i.dueDate && i.dueDate < now && outstandingFor(i).greaterThan(0))
        .map(outstandingFor),
    );
    const grnLinesForSupplier = await prisma.gRNLine.findMany({
      where: { grn: { supplierId: supplier.id } },
      include: { invoiceLines: true },
    });
    const uninvoicedCount = grnLinesForSupplier.filter((g) => g.invoiceLines.length === 0).length;

    const openPos = await prisma.purchaseOrder.findMany({
      where: { supplierId: supplier.id, status: { in: ["draft", "approved"] } },
      include: { lines: true },
    });
    let openPoCount = 0;
    for (const po of openPos) {
      let hasOutstanding = false;
      for (const line of po.lines) {
        const grnLines = await prisma.gRNLine.findMany({ where: { poLineId: line.id } });
        const receivedQty = sumDecimal(grnLines.map((g) => g.receivedQty));
        if (line.orderedQty.minus(receivedQty).greaterThan(0)) hasOutstanding = true;
      }
      if (hasOutstanding) openPoCount += 1;
    }

    if (
      totalAdvancesPaid.greaterThan(0) ||
      totalCredited.greaterThan(0) ||
      openPoCount > 0 ||
      invoicedUnpaid.greaterThan(0) ||
      uninvoicedCount > 0
    ) {
      results.push({
        supplierId: supplier.id,
        supplierName: supplier.name,
        totalAdvancesPaid,
        unappliedAdvance,
        openPoCount,
        invoicedUnpaid,
        uninvoicedCount,
        overdueAmount,
      });
    }
  }

  return results;
}

/**
 * Chronological supplier statement: each advance paid and each credit
 * received (both increase the unapplied-advance balance) and each invoice
 * match (reduces it), running balance alongside — spec section 12's
 * "supplier statement". The running balance (`closingUnappliedAdvance`)
 * only covers the advance/invoice-match/credit flow; direct cash payments
 * against an invoice settle Accounts Payable, not the unapplied-advance
 * balance, so they're logged as informational zero-amount events below
 * (same treatment as `invoice_approved`), not folded into the running total.
 */
export async function getSupplierStatement(supplierId: string) {
  const supplier = await prisma.supplier.findUniqueOrThrow({ where: { id: supplierId } });
  const advances = await prisma.supplierAdvance.findMany({ where: { supplierId }, include: { po: true } });
  const invoices = await prisma.supplierInvoice.findMany({ where: { supplierId, matchedAdvance: { gt: 0 } }, include: { po: true } });
  const credits = await prisma.supplierCredit.findMany({ where: { supplierId }, include: { po: true } });
  const approvedInvoices = await prisma.supplierInvoice.findMany({
    where: { supplierId, approvalStatus: "approved" },
    include: { po: true },
  });
  const payments = await prisma.supplierPayment.findMany({ where: { supplierId }, include: { invoice: { include: { po: true } } } });

  const events = [
    ...advances.map((a) => ({
      date: a.paidAt,
      type: "advance_paid" as const,
      description: `Advance paid${a.po ? ` against ${a.po.poNumber}` : ""}${a.reference ? ` (${a.reference})` : ""}`,
      amount: a.amount,
    })),
    ...invoices.map((i) => ({
      date: i.invoiceDate,
      type: "invoice_matched" as const,
      description: `Invoice${i.po ? ` for ${i.po.poNumber}` : ""} matched against advance`,
      amount: i.matchedAdvance.negated(),
    })),
    ...credits.map((c) => ({
      date: c.receivedAt,
      type: "credit_received" as const,
      description: `Credit received${c.po ? ` against ${c.po.poNumber}` : ""} — ${c.reason}`,
      amount: c.amount,
    })),
    // Settles Accounts Payable, not the unapplied-advance balance — logged
    // informationally at zero amount, same treatment as invoice_approved.
    ...approvedInvoices.map((i) => ({
      date: i.approvedAt ?? i.invoiceDate,
      type: "invoice_approved" as const,
      description: `Invoice${i.po ? ` for ${i.po.poNumber}` : ""} approved — ${i.amount.toString()} now payable`,
      amount: new Decimal(0),
    })),
    ...payments.map((p) => ({
      date: p.paidAt,
      type: "invoice_paid" as const,
      description: `Paid${p.invoice?.po ? ` against ${p.invoice.po.poNumber}` : ""} — ${p.amount.toString()}${p.reference ? ` (${p.reference})` : ""}`,
      amount: new Decimal(0),
    })),
  ].sort((a, b) => a.date.getTime() - b.date.getTime());

  let runningBalance = new Decimal(0);
  const lines = events.map((e) => {
    runningBalance = runningBalance.plus(e.amount);
    return { ...e, runningBalance };
  });

  return { supplierId: supplier.id, supplierName: supplier.name, lines, closingUnappliedAdvance: runningBalance };
}

/**
 * Per-customer: booked order value — net of each order's discount, shipping,
 * and commission (what the customer is actually expected to pay, matching
 * computeOrderCostSummary's netTotal — not bundle-allocation-aware, a
 * documented simplification) vs. amount actually received via
 * PaymentAllocation, giving an outstanding balance. Spec section 12:
 * "customer balances".
 */
export async function getCustomerBalances() {
  const customers = await prisma.customer.findMany({ where: { isActive: true } });
  const pkr = await prisma.currency.findUniqueOrThrow({ where: { code: "PKR" } });
  const results = [];

  for (const customer of customers) {
    const orders = await prisma.salesOrder.findMany({
      where: { customerId: customer.id, fulfilmentStatus: { not: "cancelled" } },
      include: { lines: true },
    });
    if (orders.length === 0) continue;

    // Each order's netTotal is in its own currency — converted to PKR via
    // its own locked rate before summing, never added raw (a GBP order's
    // number is not interchangeable with a PKR order's). An order with no
    // rate locked yet is excluded from bookedValue and counted separately,
    // rather than silently treated as if its total were already PKR.
    let bookedValue = new Decimal(0);
    let needsExchangeRateCount = 0;
    for (const order of orders) {
      const netTotal = computeOrderCostSummary(order).netTotal;
      const netTotalPkr = await convertOrderAmountToPkr({
        currencyId: order.currencyId,
        exchangeRateSnapshotId: order.exchangeRateSnapshotId,
        amount: netTotal,
        pkrCurrencyId: pkr.id,
      });
      if (netTotalPkr === null) {
        needsExchangeRateCount += 1;
        continue;
      }
      bookedValue = bookedValue.plus(netTotalPkr);
    }

    const ordersNeedingAllocationLookup = orders.filter((o) => o.paymentReceivedAmount === null);
    const allocations = await prisma.paymentAllocation.findMany({
      where: { orderId: { in: ordersNeedingAllocationLookup.map((o) => o.id) } },
    });
    let received = new Decimal(0);
    for (const order of orders) {
      if (order.paymentReceivedAmount !== null) {
        received = received.plus(order.paymentReceivedAmount);
      } else {
        received = received.plus(sumDecimal(allocations.filter((a) => a.orderId === order.id).map((a) => a.amount)));
      }
    }

    if (bookedValue.greaterThan(0) || received.greaterThan(0) || needsExchangeRateCount > 0) {
      results.push({
        customerId: customer.id,
        customerName: customer.name,
        bookedValue,
        received,
        outstanding: bookedValue.minus(received),
        needsExchangeRateCount,
      });
    }
  }

  return results;
}

/**
 * Chronological customer statement: each order booked (increases what they
 * owe) and each real payment received (decreases it), running balance
 * alongside — spec section 12's "customer statement". Uses the same
 * manual-override-first precedence as getOrderPaymentSummary so a
 * quick-popup-recorded order doesn't double-count here either.
 */
export async function getCustomerStatement(customerId: string) {
  const customer = await prisma.customer.findUniqueOrThrow({ where: { id: customerId } });
  const orders = await prisma.salesOrder.findMany({ where: { customerId, fulfilmentStatus: { not: "cancelled" } }, include: { lines: true } });
  const pkr = await prisma.currency.findUniqueOrThrow({ where: { code: "PKR" } });

  const allocations = await prisma.paymentAllocation.findMany({
    where: { orderId: { in: orders.filter((o) => o.paymentReceivedAmount === null).map((o) => o.id) } },
    include: { paymentReceipt: true },
  });

  const events: { date: Date; type: "order_booked" | "payment_received"; description: string; amount: Decimal }[] = [];
  for (const order of orders) {
    const netTotal = computeOrderCostSummary(order).netTotal;
    const netTotalPkr = await convertOrderAmountToPkr({
      currencyId: order.currencyId,
      exchangeRateSnapshotId: order.exchangeRateSnapshotId,
      amount: netTotal,
      pkrCurrencyId: pkr.id,
    });
    if (netTotalPkr === null) {
      // No rate locked yet — logged so it's visible in the chronology, but
      // excluded from the running balance rather than adding its raw
      // foreign-currency number as if it were already PKR.
      events.push({
        date: order.createdAt,
        type: "order_booked",
        description: `Order ${order.orderNumber} booked — needs an exchange rate set before it counts toward the balance`,
        amount: new Decimal(0),
      });
    } else if (netTotalPkr.greaterThan(0)) {
      events.push({ date: order.createdAt, type: "order_booked", description: `Order ${order.orderNumber} booked`, amount: netTotalPkr });
    }
    if (order.paymentReceivedAmount !== null && order.paymentReceivedAmount.greaterThan(0)) {
      events.push({
        date: order.createdAt,
        type: "payment_received",
        description: `Payment recorded against ${order.orderNumber} (quick entry)`,
        amount: order.paymentReceivedAmount.negated(),
      });
    } else {
      for (const a of allocations.filter((a) => a.orderId === order.id)) {
        events.push({
          date: a.paymentReceipt.receivedAt,
          type: "payment_received",
          description: `Payment received against ${order.orderNumber}${a.paymentReceipt.bankReference ? ` (${a.paymentReceipt.bankReference})` : ""}`,
          amount: a.amount.negated(),
        });
      }
    }
  }
  events.sort((a, b) => a.date.getTime() - b.date.getTime());

  let runningBalance = new Decimal(0);
  const lines = events.map((e) => {
    runningBalance = runningBalance.plus(e.amount);
    return { ...e, runningBalance };
  });

  return { customerId: customer.id, customerName: customer.name, lines, closingOutstanding: runningBalance };
}

async function sumEntriesForAccountCode(code: string, params: { from?: Date; to?: Date }) {
  const account = await prisma.account.findFirstOrThrow({ where: { code } });
  const entries = await prisma.ledgerEntry.findMany({
    where: {
      accountId: account.id,
      postedAt: { gte: params.from, lte: params.to },
    },
  });
  const debits = sumDecimal(entries.filter((e) => e.direction === "debit").map((e) => e.amount));
  const credits = sumDecimal(entries.filter((e) => e.direction === "credit").map((e) => e.amount));
  return { debits, credits };
}

/**
 * Posted operating expenses for a period, grouped by category — e.g.
 * salaries, commuting, fuel. Reads only posted ledger entries (Expense rows
 * that were actually posted via postExpense), same "posted records only"
 * rule as getFinancialSummary, so draft/unposted expenses never show here.
 */
export async function getExpensesByCategory(params: { from?: Date; to?: Date }) {
  const operatingExpenses = await prisma.account.findFirstOrThrow({ where: { code: "OPERATING_EXPENSES" } });
  const entries = await prisma.ledgerEntry.findMany({
    where: {
      accountId: operatingExpenses.id,
      direction: "debit",
      relatedDocumentType: "Expense",
      postedAt: { gte: params.from, lte: params.to },
    },
  });

  const expenseIds = entries.map((e) => e.relatedDocumentId);
  const expenses = await prisma.expense.findMany({ where: { id: { in: expenseIds } } });
  const categoryIds = [...new Set(expenses.map((e) => e.categoryId))];
  const categories = await prisma.expenseCategory.findMany({ where: { id: { in: categoryIds } } });
  const labelById = new Map(categories.map((c) => [c.id, c.label]));
  const amountByExpenseId = new Map(entries.map((e) => [e.relatedDocumentId, e.amount]));

  const byCategory = new Map<string, Decimal>();
  for (const expense of expenses) {
    const amount = amountByExpenseId.get(expense.id) ?? expense.amount;
    byCategory.set(expense.categoryId, (byCategory.get(expense.categoryId) ?? new Decimal(0)).plus(amount));
  }

  const lines = [...byCategory.entries()].map(([categoryId, total]) => ({
    categoryId,
    label: labelById.get(categoryId) ?? "Uncategorized",
    total,
  }));
  lines.sort((a, b) => b.total.minus(a.total).toNumber());

  return { lines, total: sumDecimal(lines.map((l) => l.total)) };
}

/**
 * Financial dashboard, PKR only (spec section 12) for the given date range:
 * net sales, COGS, gross profit, operating expenses, operating result,
 * receivables, supplier advances outstanding, and unsold inventory value.
 * Sales/COGS/opex read only posted ledger entries, never order totals.
 *
 * Receivables is the one exception, by design: it's "the amount of orders
 * pending in unpaid status" (sum of getCustomerBalances' per-customer
 * outstanding), not the ACCOUNTS_RECEIVABLE ledger account balance. The
 * ledger balance is a timing-dependent double-entry figure — it only
 * reflects posted dispatch-revenue debits and posted receipt credits, so a
 * fully-paid order whose dispatch was posted today (common for a historical
 * backlog being caught up) shows as still "receivable" there even though no
 * customer actually owes anything. getCustomerBalances compares booked
 * order value directly against real payments received, which is what an
 * owner actually means by "who still owes me money" — confirmed wrong in
 * exactly this way in production (ledger balance showed 10,300 outstanding
 * immediately after two fully-paid historical orders were dispatched, while
 * every customer's real outstanding balance was correctly 0 or unchanged).
 */
export async function getFinancialSummary(params: { from?: Date; to?: Date }) {
  const [sales, returns, cogs, opex, bankCharges] = await Promise.all([
    sumEntriesForAccountCode("SALES_REVENUE", params),
    sumEntriesForAccountCode("SALES_RETURNS", params),
    sumEntriesForAccountCode("COGS", params),
    sumEntriesForAccountCode("OPERATING_EXPENSES", params),
    sumEntriesForAccountCode("BANK_CHARGES", params),
  ]);

  const grossSales = sales.credits;
  const netSales = grossSales.minus(returns.debits);
  const totalCogs = cogs.debits;
  const grossProfit = netSales.minus(totalCogs);
  const totalOpex = opex.debits.plus(bankCharges.debits);
  const operatingResult = grossProfit.minus(totalOpex);

  const supplierAdvancesAccount = await prisma.account.findFirstOrThrow({ where: { code: "SUPPLIER_ADVANCES" } });
  const customerBalances = await getCustomerBalances();
  const receivables = sumDecimal(customerBalances.map((c) => new Decimal(c.outstanding)));
  const supplierAdvancesOutstanding = await getAccountBalance(supplierAdvancesAccount.id);

  const inventoryValuation = await getInventoryValuation();

  return {
    periodFrom: params.from ?? null,
    periodTo: params.to ?? null,
    grossSales,
    netSales,
    cogs: totalCogs,
    grossProfit,
    operatingExpenses: totalOpex,
    operatingResult,
    receivables,
    supplierAdvancesOutstanding,
    unsoldInventoryValue: inventoryValuation.totalValue,
  };
}

/** Weighted-average landed unit cost per product, from each product's own root (non-split) cost layers — the actual cost basis received, not a current remaining-stock snapshot that goes blank once a product sells out. */
async function averageUnitCostByProduct(): Promise<Map<string, Decimal>> {
  const layers = await prisma.costLayer.findMany({
    where: { splitFromLayerId: null },
    include: { lot: { select: { productId: true } } },
  });
  const totals = new Map<string, { qty: Decimal; cost: Decimal }>();
  for (const layer of layers) {
    const bucket = totals.get(layer.lot.productId) ?? { qty: new Decimal(0), cost: new Decimal(0) };
    bucket.qty = bucket.qty.plus(layer.quantityOriginal);
    bucket.cost = bucket.cost.plus(layer.quantityOriginal.times(layer.unitCost));
    totals.set(layer.lot.productId, bucket);
  }
  const result = new Map<string, Decimal>();
  for (const [productId, { qty, cost }] of totals) {
    if (qty.greaterThan(0)) result.set(productId, cost.div(qty));
  }
  return result;
}

/**
 * The "I received an order worth X, here's what came out of it" view —
 * deliberately different from getFinancialSummary, which only recognizes
 * revenue/COGS once a line is actually dispatched. This one is booked-order
 * value: every sales order line counts immediately at its own gross
 * (quantity × price, before discount), then discount/shipping/commission/
 * returns are peeled off step by step, matching how the business actually
 * thinks about a sale rather than when the ledger recognizes it. COGS here
 * is an ESTIMATE (each line's quantity × that product's average landed
 * cost) since an undispatched line has no real cost layer consumed yet —
 * this is forecast margin on bookings, not realized/ledger profit.
 */
export async function getSalesMarginSummary(params: { from?: Date; to?: Date }) {
  const pkr = await prisma.currency.findUniqueOrThrow({ where: { code: "PKR" } });
  const orders = await prisma.salesOrder.findMany({
    // `status` itself is never actually written past draft/confirmed by any
    // current code path — the real "this order is cancelled" signal is
    // fulfilmentStatus, set by the quick-cancel popup and by cancelOrder().
    where: { fulfilmentStatus: { not: "cancelled" }, createdAt: { gte: params.from, lte: params.to } },
    include: { lines: true },
  });
  const avgCostByProduct = await averageUnitCostByProduct();

  let grossSales = new Decimal(0);
  let discount = new Decimal(0);
  let shipping = new Decimal(0);
  let commission = new Decimal(0);
  let returns = new Decimal(0);
  let cogs = new Decimal(0);
  let needsExchangeRateCount = 0;

  for (const order of orders) {
    const summary = computeOrderCostSummary(order);
    const grossLineTotal = summary.subtotal.plus(summary.discountTotal); // discount added back: subtotal is already net of it
    // amount=1 is a trick to get the plain rate multiplier out of the same
    // tested helper everywhere else uses — PKR gives back 1, a locked
    // non-PKR snapshot gives back its rate, no snapshot gives back null.
    const rate = await convertOrderAmountToPkr({
      currencyId: order.currencyId,
      exchangeRateSnapshotId: order.exchangeRateSnapshotId,
      amount: new Decimal(1),
      pkrCurrencyId: pkr.id,
    });
    if (rate === null) {
      needsExchangeRateCount += 1;
      continue;
    }

    grossSales = grossSales.plus(grossLineTotal.times(rate));
    discount = discount.plus(summary.discountTotal.times(rate));
    shipping = shipping.plus(summary.shippingTotal.times(rate));
    commission = commission.plus(summary.commissionAmount.times(rate));
    returns = returns.plus((order.refundAmount ?? new Decimal(0)).times(rate));

    // COGS is always PKR already (landed cost is locked in PKR at receipt), so it's never rate-converted.
    for (const line of order.lines) {
      const avgCost = avgCostByProduct.get(line.productId) ?? new Decimal(0);
      cogs = cogs.plus(line.quantity.times(avgCost));
    }
  }

  const netSales = grossSales.minus(discount).minus(shipping).minus(commission).minus(returns);
  const grossMargin = netSales.minus(cogs);
  const gm1Percent = netSales.greaterThan(0) ? grossMargin.div(netSales).times(100) : new Decimal(0);

  const opex = await sumEntriesForAccountCode("OPERATING_EXPENSES", params);
  const bankCharges = await sumEntriesForAccountCode("BANK_CHARGES", params);
  const expenses = opex.debits.plus(bankCharges.debits);
  const netMargin = grossMargin.minus(expenses);
  const netMarginPercent = netSales.greaterThan(0) ? netMargin.div(netSales).times(100) : new Decimal(0);

  const pct = (amount: Decimal) => (grossSales.greaterThan(0) ? amount.div(grossSales).times(100) : new Decimal(0));

  return {
    periodFrom: params.from ?? null,
    periodTo: params.to ?? null,
    needsExchangeRateCount,
    grossSales,
    discount,
    discountPercent: pct(discount),
    shipping,
    shippingPercent: pct(shipping),
    commission,
    commissionPercent: pct(commission),
    returns,
    returnsPercent: pct(returns),
    netSales,
    cogs,
    cogsPercent: pct(cogs),
    grossMargin,
    gm1Percent,
    expenses,
    expensesPercent: netSales.greaterThan(0) ? expenses.div(netSales).times(100) : new Decimal(0),
    netMargin,
    netMarginPercent,
  };
}
