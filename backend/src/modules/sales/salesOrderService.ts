import { prisma } from "../../lib/prisma.js";
import { Decimal, sumDecimal } from "../../lib/money.js";
import { generateSequentialNumber } from "../../lib/sequentialNumber.js";
import { convertOrderAmountToPkr } from "../finance/currencyService.js";
import { totalDispatchedForLine } from "./dispatchService.js";

export async function generateOrderNumber(): Promise<string> {
  return generateSequentialNumber({
    prefix: "SO",
    countExisting: () => prisma.salesOrder.count(),
    exists: async (candidate) => !!(await prisma.salesOrder.findFirst({ where: { orderNumber: candidate } })),
  });
}

interface CreateOrderLineInput {
  productId: string;
  quantity: Decimal | number;
  gradeRequirementType?: "none" | "allowed_set" | "exact_composition";
  allowedGradeIds?: string[];
  exactGradeQuantities?: Record<string, number>;
  unitPrice?: Decimal | number;
  priceOverrideReason?: string;
  discountType?: "percentage" | "fixed";
  discountValue?: Decimal | number;
}

interface CreateOrderInput {
  channelId: string;
  externalOrderId?: string;
  customerId: string;
  currencyId: string;
  // Required for a non-PKR order (locked by the route via lockExchangeRate
  // before calling here) — null for a PKR order, which needs no conversion.
  exchangeRateSnapshotId?: string | null;
  salespersonUserId?: string;
  shippingPerUnit?: Decimal | number;
  commissionType?: "percentage" | "fixed";
  commissionValue?: Decimal | number;
  // Fleek-only (docs/06-fleek-order-flow.md Part F2): custom bundle shows an
  // estimated shipping cost pre-payout; direct bundle never involves our
  // books (customer pays Fleek directly) and has none.
  bundleType?: "custom" | "direct";
  estimatedShipping?: Decimal | number;
  lines: CreateOrderLineInput[];
  actorUserId: string;
  actorHasPriceOverride: boolean;
}

interface OrderWithLinesForCostSummary {
  shippingPerUnit: Decimal | null;
  commissionType: string | null;
  commissionValue: Decimal | null;
  lines: {
    quantity: Decimal;
    unitPrice: Decimal | null;
    discount: Decimal | null;
    discountType: string | null;
    discountValue: Decimal | null;
  }[];
}

/** A line's discount amount: discountType/discountValue (% or fixed) takes precedence over the legacy flat `discount` field. */
function lineDiscountAmount(line: OrderWithLinesForCostSummary["lines"][number]): Decimal {
  const gross = (line.unitPrice ?? new Decimal(0)).times(line.quantity);
  if (line.discountType === "percentage" && line.discountValue) {
    return gross.times(line.discountValue).dividedBy(100);
  }
  if (line.discountType === "fixed" && line.discountValue) {
    return line.discountValue;
  }
  return line.discount ?? new Decimal(0);
}

/**
 * Derived, display-only totals for a sales order: shipping scales with the
 * total piece count across lines (shippingPerUnit * total quantity), and
 * commission is either a % of the line subtotal or a flat amount. This is
 * separate from the ledger/COGS/profitability engine — it does not post
 * anywhere, it only surfaces what the order is expected to cost/net.
 */
export function computeOrderCostSummary(order: OrderWithLinesForCostSummary) {
  const totalQuantity = order.lines.reduce((sum, l) => sum.plus(l.quantity), new Decimal(0));
  const discountTotal = order.lines.reduce((sum, l) => sum.plus(lineDiscountAmount(l)), new Decimal(0));
  const subtotal = order.lines.reduce(
    (sum, l) => sum.plus((l.unitPrice ?? new Decimal(0)).times(l.quantity)).minus(lineDiscountAmount(l)),
    new Decimal(0),
  );
  const shippingTotal = order.shippingPerUnit ? order.shippingPerUnit.times(totalQuantity) : new Decimal(0);
  // Commission base is the order amount net of shipping — (total amount - shipping) * commission%.
  const commissionBase = subtotal.minus(shippingTotal);
  let commissionAmount = new Decimal(0);
  if (order.commissionType === "percentage" && order.commissionValue) {
    commissionAmount = commissionBase.times(order.commissionValue).dividedBy(100);
  } else if (order.commissionType === "fixed" && order.commissionValue) {
    commissionAmount = order.commissionValue;
  }
  const netTotal = subtotal.minus(shippingTotal).minus(commissionAmount);
  return { totalQuantity, discountTotal, subtotal, shippingTotal, commissionBase, commissionAmount, netTotal };
}

/**
 * The price actually realized per unit once a line discount is applied — a
 * percentage discount scales the unit price directly; a fixed discount is a
 * whole-line amount, so it's spread evenly across the line's quantity first.
 * Comparing THIS (not the gross unitPrice) against a product's minPrice is
 * what a minimum-price floor is supposed to protect — a line priced at
 * minPrice with a 20% discount bolted on afterward sells below the floor
 * just as surely as typing a lower unitPrice would.
 */
export function netUnitPriceAfterDiscount(
  unitPrice: Decimal,
  quantity: Decimal,
  discountType: string | null | undefined,
  discountValue: Decimal | null | undefined,
): Decimal {
  if (discountType === "percentage" && discountValue) {
    return unitPrice.times(new Decimal(1).minus(discountValue.dividedBy(100)));
  }
  if (discountType === "fixed" && discountValue && quantity.greaterThan(0)) {
    return unitPrice.minus(discountValue.dividedBy(quantity));
  }
  return unitPrice;
}

/**
 * Creates a draft sales order with its lines. Grade requirement types per
 * spec section 7.2. Any line priced below the product's configured
 * `minPrice` (after its own discount — see netUnitPriceAfterDiscount) is a
 * price override: it requires both the `price.override` permission (checked
 * here, not just hidden in the UI) and a reason, which is recorded as an
 * audit event — matching the permission matrix's "discounts below limits"
 * distinction between Manager/Owner and Seller.
 */
export async function createDraftOrder(input: CreateOrderInput) {
  const overridesNeeded: { lineIndex: number; productId: string; unitPrice: Decimal; minPrice: Decimal; reason?: string }[] = [];

  for (let i = 0; i < input.lines.length; i++) {
    const line = input.lines[i]!;
    if (line.unitPrice === undefined) continue;
    const product = await prisma.product.findUniqueOrThrow({ where: { id: line.productId } });
    if (product.minPrice === null) continue;
    const netUnitPrice = netUnitPriceAfterDiscount(
      new Decimal(line.unitPrice),
      new Decimal(line.quantity),
      line.discountType,
      line.discountValue !== undefined ? new Decimal(line.discountValue) : undefined,
    );
    if (netUnitPrice.lessThan(product.minPrice)) {
      overridesNeeded.push({ lineIndex: i, productId: line.productId, unitPrice: netUnitPrice, minPrice: product.minPrice, reason: line.priceOverrideReason });
    }
  }

  if (overridesNeeded.length > 0 && !input.actorHasPriceOverride) {
    throw new Error("One or more lines are priced below the product's minimum price — requires price.override permission");
  }
  const missingReason = overridesNeeded.find((o) => !o.reason);
  if (missingReason) {
    throw new Error(`Line ${missingReason.lineIndex + 1} is priced below minimum and needs a priceOverrideReason`);
  }

  if (input.externalOrderId) {
    const duplicate = await prisma.salesOrder.findFirst({
      where: { channelId: input.channelId, externalOrderId: input.externalOrderId },
    });
    if (duplicate) {
      throw new Error(`This platform order ID is already entered as ${duplicate.orderNumber}`);
    }
  }

  const orderNumber = await generateOrderNumber();
  const order = await prisma.salesOrder.create({
    data: {
      orderNumber,
      channelId: input.channelId,
      externalOrderId: input.externalOrderId,
      customerId: input.customerId,
      currencyId: input.currencyId,
      exchangeRateSnapshotId: input.exchangeRateSnapshotId ?? undefined,
      salespersonUserId: input.salespersonUserId,
      shippingPerUnit: input.shippingPerUnit !== undefined ? new Decimal(input.shippingPerUnit) : undefined,
      commissionType: input.commissionType,
      commissionValue: input.commissionValue !== undefined ? new Decimal(input.commissionValue) : undefined,
      bundleType: input.bundleType,
      estimatedShipping: input.estimatedShipping !== undefined ? new Decimal(input.estimatedShipping) : undefined,
      status: "draft",
      lines: {
        create: input.lines.map((line) => ({
          productId: line.productId,
          quantity: new Decimal(line.quantity),
          gradeRequirementType: line.gradeRequirementType ?? "none",
          allowedGradeIds: line.allowedGradeIds ?? [],
          exactGradeQuantities: line.exactGradeQuantities ?? undefined,
          unitPrice: line.unitPrice !== undefined ? new Decimal(line.unitPrice) : undefined,
          discountType: line.discountType,
          discountValue: line.discountValue !== undefined ? new Decimal(line.discountValue) : undefined,
        })),
      },
    },
    include: { lines: true },
  });

  for (const override of overridesNeeded) {
    const createdLine = order.lines[override.lineIndex]!;
    await prisma.auditEvent.create({
      data: {
        actorUserId: input.actorUserId,
        action: "price_override",
        entityType: "SalesOrderLine",
        entityId: createdLine.id,
        beforeJson: { minPrice: override.minPrice.toString() },
        afterJson: { unitPrice: override.unitPrice.toString() },
        reason: override.reason,
      },
    });
  }

  return order;
}

export async function confirmOrder(orderId: string) {
  return prisma.salesOrder.update({ where: { id: orderId }, data: { status: "confirmed" } });
}

/**
 * Free-form manual status update — no transition rules enforced (e.g. you
 * can mark an order delivered without payment having been recorded yet).
 * Lets staff keep the order's QC/payment/fulfilment labels in sync with
 * reality, including the quick popup amounts (payment received, return
 * pieces/refund, cancellation amount), without going through the detailed
 * reserve/pick/dispatch/finance flow.
 */
export async function updateOrderStatus(
  orderId: string,
  params: {
    qcStatus?: string;
    paymentStatus?: string;
    fulfilmentStatus?: string;
    paymentReceivedAmount?: Decimal | number;
    returnedQuantity?: Decimal | number;
    refundAmount?: Decimal | number;
    cancellationAmount?: Decimal | number;
  },
) {
  return prisma.salesOrder.update({
    where: { id: orderId },
    data: {
      qcStatus: params.qcStatus,
      paymentStatus: params.paymentStatus,
      fulfilmentStatus: params.fulfilmentStatus,
      paymentReceivedAmount: params.paymentReceivedAmount !== undefined ? new Decimal(params.paymentReceivedAmount) : undefined,
      returnedQuantity: params.returnedQuantity !== undefined ? new Decimal(params.returnedQuantity) : undefined,
      refundAmount: params.refundAmount !== undefined ? new Decimal(params.refundAmount) : undefined,
      cancellationAmount: params.cancellationAmount !== undefined ? new Decimal(params.cancellationAmount) : undefined,
    },
  });
}

/**
 * amountDue/outstanding are PKR — payments are always recorded in PKR
 * (recordSalesOrderPayment locks a trivial PKR->PKR rate even for a PKR
 * order), so comparing them against a foreign-currency netTotal directly
 * was exactly the bug this fixes (a $100 order and a Rs 100 order used to
 * look identical here). nativeAmountDue/nativeCurrencyId are the order's
 * own-currency total, kept for display ("what the customer agreed to in
 * their currency"). needsExchangeRate is true for a non-PKR order with no
 * rate locked yet — amountDue/outstanding are null in that case rather than
 * silently treating the native total as if it were already PKR; the caller
 * must get a rate set (PATCH /sales/orders/:id/exchange-rate) before
 * recording a payment or counting this order in any PKR total.
 */
export async function getOrderPaymentSummary(orderId: string) {
  const order = await prisma.salesOrder.findUniqueOrThrow({ where: { id: orderId }, include: { lines: true } });
  const { netTotal } = computeOrderCostSummary(order);
  let amountReceived = order.paymentReceivedAmount;
  if (amountReceived === null) {
    const allocations = await prisma.paymentAllocation.findMany({ where: { orderId } });
    amountReceived = allocations.reduce((sum, a) => sum.plus(a.amount), new Decimal(0));
  }

  const pkr = await prisma.currency.findUniqueOrThrow({ where: { code: "PKR" } });
  const pkrNetTotal = await convertOrderAmountToPkr({
    currencyId: order.currencyId,
    exchangeRateSnapshotId: order.exchangeRateSnapshotId,
    amount: netTotal,
    pkrCurrencyId: pkr.id,
  });

  return {
    nativeAmountDue: netTotal,
    nativeCurrencyId: order.currencyId,
    needsExchangeRate: pkrNetTotal === null,
    amountDue: pkrNetTotal,
    amountReceived,
    outstanding: pkrNetTotal === null ? null : pkrNetTotal.minus(amountReceived),
  };
}

/**
 * Sets (or replaces) the exchange rate an order converts through to PKR.
 * Only while the order is still editable (assertOrderIsEditable — same rule
 * as every other order edit): once a payment has actually been received
 * against it, the figures it was charged against must stay fixed.
 */
export async function setOrderExchangeRate(orderId: string, exchangeRateSnapshotId: string) {
  await assertOrderIsEditable(orderId);
  return prisma.salesOrder.update({ where: { id: orderId }, data: { exchangeRateSnapshotId } });
}

/**
 * An order can be amended freely up until money has actually been received
 * against it — once paymentStatus leaves "unpaid", the figures customers
 * were charged against need to stay fixed, so edits are blocked from here on.
 */
async function assertOrderIsEditable(orderId: string) {
  const order = await prisma.salesOrder.findUniqueOrThrow({ where: { id: orderId } });
  if (order.paymentStatus !== "unpaid") {
    throw new Error(`Order ${order.orderNumber} can no longer be edited — payment has already been received against it`);
  }
  return order;
}

export async function updateOrder(
  orderId: string,
  params: {
    customerId?: string;
    channelId?: string;
    externalOrderId?: string;
    salespersonUserId?: string;
    notes?: string;
    shippingPerUnit?: Decimal | number;
    commissionType?: "percentage" | "fixed" | null;
    commissionValue?: Decimal | number;
  },
) {
  await assertOrderIsEditable(orderId);
  return prisma.salesOrder.update({
    where: { id: orderId },
    data: {
      customerId: params.customerId,
      channelId: params.channelId,
      externalOrderId: params.externalOrderId,
      salespersonUserId: params.salespersonUserId,
      notes: params.notes,
      shippingPerUnit: params.shippingPerUnit !== undefined ? new Decimal(params.shippingPerUnit) : undefined,
      commissionType: params.commissionType,
      commissionValue: params.commissionValue !== undefined ? new Decimal(params.commissionValue) : undefined,
    },
    include: { lines: true },
  });
}

export async function updateOrderLine(
  lineId: string,
  params: {
    quantity?: Decimal | number;
    unitPrice?: Decimal | number;
    discount?: Decimal | number;
    discountType?: "percentage" | "fixed" | null;
    discountValue?: Decimal | number;
    taxesFees?: Decimal | number;
    priceOverrideReason?: string;
  },
  actor: { actorUserId: string; actorHasPriceOverride: boolean },
) {
  const line = await prisma.salesOrderLine.findUniqueOrThrow({ where: { id: lineId } });
  await assertOrderIsEditable(line.orderId);

  // Same minPrice floor createDraftOrder enforces at creation — an edit that
  // drops a line's post-discount price below it needs the same permission
  // and audit trail, not a silent way around the check.
  const effectiveUnitPrice = params.unitPrice !== undefined ? new Decimal(params.unitPrice) : line.unitPrice;
  if (effectiveUnitPrice !== null) {
    const product = await prisma.product.findUniqueOrThrow({ where: { id: line.productId } });
    if (product.minPrice !== null) {
      const effectiveQuantity = params.quantity !== undefined ? new Decimal(params.quantity) : line.quantity;
      const effectiveDiscountType = params.discountType !== undefined ? params.discountType : line.discountType;
      const effectiveDiscountValue = params.discountValue !== undefined ? new Decimal(params.discountValue) : line.discountValue;
      const netUnitPrice = netUnitPriceAfterDiscount(effectiveUnitPrice, effectiveQuantity, effectiveDiscountType, effectiveDiscountValue);

      if (netUnitPrice.lessThan(product.minPrice)) {
        if (!actor.actorHasPriceOverride) {
          throw new Error("This line is priced below the product's minimum price — requires price.override permission");
        }
        if (!params.priceOverrideReason) {
          throw new Error("Line is priced below minimum and needs a priceOverrideReason");
        }
        await prisma.auditEvent.create({
          data: {
            actorUserId: actor.actorUserId,
            action: "price_override",
            entityType: "SalesOrderLine",
            entityId: lineId,
            beforeJson: { minPrice: product.minPrice.toString() },
            afterJson: { unitPrice: netUnitPrice.toString() },
            reason: params.priceOverrideReason,
          },
        });
      }
    }
  }

  return prisma.salesOrderLine.update({
    where: { id: lineId },
    data: {
      quantity: params.quantity !== undefined ? new Decimal(params.quantity) : undefined,
      unitPrice: params.unitPrice !== undefined ? new Decimal(params.unitPrice) : undefined,
      discount: params.discount !== undefined ? new Decimal(params.discount) : undefined,
      discountType: params.discountType,
      discountValue: params.discountValue !== undefined ? new Decimal(params.discountValue) : undefined,
      taxesFees: params.taxesFees !== undefined ? new Decimal(params.taxesFees) : undefined,
    },
  });
}

/**
 * Amends a restricted-grade order line to allow an additional grade, with a
 * required audit trail (spec section 7.2: "block disallowed grades unless
 * the requirement is formally amended with an audit trail").
 */
export async function amendGradeRequirement(params: {
  orderLineId: string;
  addAllowedGradeId: string;
  actorUserId: string;
  reason: string;
}) {
  const line = await prisma.salesOrderLine.findUniqueOrThrow({ where: { id: params.orderLineId } });

  if (line.gradeRequirementType !== "allowed_set") {
    throw new Error("amendGradeRequirement only applies to allowed_set grade requirements");
  }

  const updated = await prisma.salesOrderLine.update({
    where: { id: params.orderLineId },
    data: { allowedGradeIds: { push: params.addAllowedGradeId } },
  });

  await prisma.auditEvent.create({
    data: {
      actorUserId: params.actorUserId,
      action: "amend_grade_requirement",
      entityType: "SalesOrderLine",
      entityId: params.orderLineId,
      beforeJson: { allowedGradeIds: line.allowedGradeIds },
      afterJson: { allowedGradeIds: updated.allowedGradeIds },
      reason: params.reason,
    },
  });

  return updated;
}

export type OrderStatusLabel = "Draft" | "Booked" | "Processing" | "Partially Fulfilled" | "Fulfilled" | "Cancelled" | "Closed";
export type DeliveryProgressLabel = "Not Started" | "QC Pending" | "Ready to Dispatch" | "Partially Delivered" | "Delivered";
export type PaymentStatusDisplay = "Unpaid" | "Partially Paid" | "Paid" | "Refund Pending" | "Partially Refunded" | "Refunded";

interface OrderForDerivedStatus {
  id: string;
  status: string;
  qcStatus: string;
  paymentStatus: string;
  lines: { id: string; quantity: Decimal }[];
}

/**
 * The ONE primary order status, always computed fresh from real
 * transactions — never a free-form label a user can set to anything.
 * Draft/Booked reuse the existing (previously dead past "confirmed")
 * SalesOrder.status field; everything else is derived from actual dispatch
 * (ShipmentLine, via the existing totalDispatchedForLine) and cancellation
 * (Cancellation.qty — a fee-only row has qty=0 and contributes nothing)
 * data. A later return never changes this: per spec, a return's own
 * progress lives only in the Returns module, not here.
 */
export async function deriveOrderStatus(order: OrderForDerivedStatus): Promise<OrderStatusLabel> {
  if (order.status === "draft") return "Draft";

  const lineIds = order.lines.map((l) => l.id);
  const totalOrdered = sumDecimal(order.lines.map((l) => l.quantity));
  const dispatchedPerLine = await Promise.all(order.lines.map((l) => totalDispatchedForLine(l.id)));
  const totalDispatched = sumDecimal(dispatchedPerLine);
  const cancellations = lineIds.length > 0 ? await prisma.cancellation.findMany({ where: { orderLineId: { in: lineIds } } }) : [];
  const totalCancelled = sumDecimal(cancellations.map((c) => c.qty));
  const outstanding = totalOrdered.minus(totalDispatched).minus(totalCancelled);

  if (outstanding.lessThanOrEqualTo(0)) {
    if (totalDispatched.lessThanOrEqualTo(0)) return "Cancelled"; // nothing ever shipped
    if (totalCancelled.greaterThan(0)) return "Closed"; // some shipped, the rest was cancelled — preserves delivered history
    return "Fulfilled";
  }
  if (totalDispatched.greaterThan(0)) return "Partially Fulfilled";
  const activeReservation =
    lineIds.length > 0
      ? await prisma.reservation.findFirst({ where: { orderLineId: { in: lineIds }, status: { not: "released" }, quantity: { gt: 0 } } })
      : null;
  return activeReservation ? "Processing" : "Booked"; // confirmed, nothing allocated yet (e.g. stock wasn't available at auto-reserve time)
}

/** "X of Y pieces delivered" plus the informational pre-dispatch state — nothing here is ever stored, only computed from ShipmentLine totals and the order's own qcStatus label. */
export async function deriveDeliveryProgress(
  order: OrderForDerivedStatus,
): Promise<{ state: DeliveryProgressLabel; deliveredQuantity: Decimal; totalQuantity: Decimal }> {
  const totalQuantity = sumDecimal(order.lines.map((l) => l.quantity));
  const dispatchedPerLine = await Promise.all(order.lines.map((l) => totalDispatchedForLine(l.id)));
  const deliveredQuantity = sumDecimal(dispatchedPerLine);

  let state: DeliveryProgressLabel;
  if (order.status === "draft") {
    state = "Not Started";
  } else if (totalQuantity.greaterThan(0) && deliveredQuantity.greaterThanOrEqualTo(totalQuantity)) {
    state = "Delivered";
  } else if (deliveredQuantity.greaterThan(0)) {
    state = "Partially Delivered";
  } else {
    // A rejected QC needs the same human attention as a pending one — there's
    // no separate "QC Rejected" state in the requested list, so it folds in here.
    state = order.qcStatus === "approved" ? "Ready to Dispatch" : "QC Pending";
  }

  return { state, deliveredQuantity, totalQuantity };
}

/**
 * Layers the refund lifecycle on top of the base paid/partially_paid/unpaid
 * label, which recordSalesOrderPayment already derives correctly from real
 * PaymentAllocation sums (Phase 1) — this function never second-guesses
 * that part, it only adds Refund Pending/Partially Refunded/Refunded.
 */
export async function derivePaymentStatusDisplay(order: { id: string; paymentStatus: string }): Promise<PaymentStatusDisplay> {
  const refunds = await prisma.refund.findMany({ where: { orderId: order.id } });
  if (refunds.some((r) => r.status === "pending")) return "Refund Pending";

  const totalRefunded = sumDecimal(refunds.filter((r) => r.status === "refunded").map((r) => r.amount));
  if (totalRefunded.greaterThan(0)) {
    const { amountReceived } = await getOrderPaymentSummary(order.id);
    return totalRefunded.greaterThanOrEqualTo(amountReceived) ? "Refunded" : "Partially Refunded";
  }

  if (order.paymentStatus === "paid") return "Paid";
  if (order.paymentStatus === "partially_paid") return "Partially Paid";
  return "Unpaid";
}

/** Attaches all three derived indicators to an order for an API response — same spot computeOrderCostSummary's costSummary is already attached. */
export async function attachDerivedStatus<T extends OrderForDerivedStatus>(
  order: T,
): Promise<T & { orderStatus: OrderStatusLabel; deliveryProgress: { state: DeliveryProgressLabel; deliveredQuantity: Decimal; totalQuantity: Decimal }; paymentStatusDisplay: PaymentStatusDisplay }> {
  const [orderStatus, deliveryProgress, paymentStatusDisplay] = await Promise.all([
    deriveOrderStatus(order),
    deriveDeliveryProgress(order),
    derivePaymentStatusDisplay(order),
  ]);
  return { ...order, orderStatus, deliveryProgress, paymentStatusDisplay };
}

export type OrderTab = "accepted" | "dispatched" | "awaiting_payout" | "in_transit" | "delivered" | "cancelled" | "closed";

/**
 * One tab taxonomy for every channel (the owner's call — a single Sales
 * Orders list, not a separate Fleek page): a Fleek order's own stage engine
 * (fleekFlowService.ts) IS the tab directly. Every other channel has no
 * such engine, so its tab is derived from the same orderStatus everything
 * else on this page already uses — Draft/Booked fold into "accepted"
 * (nothing's moved yet), Processing/Partially Fulfilled into "dispatched",
 * Fulfilled into "delivered". A non-Fleek order never lands in
 * "awaiting_payout" or "in_transit" — those are Fleek-specific waiting
 * states with no equivalent elsewhere.
 */
export async function deriveOrderTab(order: OrderForDerivedStatus & { stage: string }, channelFlowType: string): Promise<OrderTab> {
  if (channelFlowType === "fleek") {
    return order.stage as OrderTab;
  }
  switch (await deriveOrderStatus(order)) {
    case "Draft":
    case "Booked":
      return "accepted";
    case "Processing":
    case "Partially Fulfilled":
      return "dispatched";
    case "Fulfilled":
      return "delivered";
    case "Cancelled":
      return "cancelled";
    case "Closed":
      return "closed";
  }
}

/**
 * docs/07-fleek-flow-fixes.md Fix 7: keeps SalesOrder.stage up to date for
 * every order, not only Fleek ones (which fleekFlowService.ts already owns
 * outright — this is a no-op for those), so the order list can filter and
 * paginate in the database instead of re-deriving every order's tab on
 * every page view. Call this after any event that can change a non-Fleek
 * order's tab: a dispatch, or a cancellation.
 */
export async function recomputeOrderStage(orderId: string): Promise<void> {
  const order = await prisma.salesOrder.findUnique({ where: { id: orderId }, include: { lines: true } });
  if (!order) return;
  const channel = await prisma.salesChannel.findUnique({ where: { id: order.channelId } });
  if (channel?.flowType === "fleek") return; // fleekFlowService.ts is the sole writer of `stage` for these
  const tab = await deriveOrderTab(order, channel?.flowType ?? "simple");
  if (tab !== order.stage) {
    await prisma.salesOrder.update({ where: { id: orderId }, data: { stage: tab } });
  }
}
