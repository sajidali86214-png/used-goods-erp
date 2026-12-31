import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/prisma.js";
import { receiveSaleable, seedSalesReferenceData } from "./salesHelpers.js";
import { createDraftOrder, confirmOrder } from "../src/modules/sales/salesOrderService.js";
import { lockExchangeRate } from "../src/modules/finance/currencyService.js";
import { getAccountBalance } from "../src/modules/finance/ledgerService.js";
import {
  acceptFleekOrder,
  dispatchFleekOrder,
  recordQcResult,
  receiveReturnedPieces,
  recordFleekPayout,
  cancelFleekOrder,
  markDelivered,
  autoCloseFleekOrders,
  recordPostDeliveryRefund,
} from "../src/modules/sales/fleekFlowService.js";

afterAll(async () => {
  await prisma.$disconnect();
});

async function gbpCurrency() {
  return prisma.currency.upsert({ where: { code: "GBP" }, update: {}, create: { code: "GBP", symbol: "£" } });
}

async function fleekChannel(refundWindowDays = 30) {
  const existing = await prisma.salesChannel.findFirst({ where: { code: "fleek-stage-rules" } });
  if (existing) return existing;
  return prisma.salesChannel.create({
    data: { code: "fleek-stage-rules", label: "Fleek (test)", flowType: "fleek", refundWindowDays },
  });
}

async function setupAcceptedOrder(params: { quantity: number; unitPrice: number; rate: number; bundleType?: "custom" | "direct" }) {
  const { bin, currency: pkr, gradeByCode, user, customer } = await seedSalesReferenceData();
  const channel = await fleekChannel();
  const gbp = await gbpCurrency();
  const gradeA = gradeByCode.get("A")!;
  const rate = await lockExchangeRate({ fromCurrencyId: gbp.id, toCurrencyId: pkr.id, rate: params.rate, source: "test" });

  const product = (await seedSalesReferenceData()).product;
  await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeA.id, unitPrice: 100, quantity: params.quantity, actorUserId: user.id });

  const order = await createDraftOrder({
    channelId: channel.id,
    customerId: customer.id,
    currencyId: gbp.id,
    exchangeRateSnapshotId: rate.id,
    bundleType: params.bundleType,
    actorUserId: user.id,
    actorHasPriceOverride: false,
    lines: [{ productId: product.id, quantity: params.quantity, unitPrice: params.unitPrice }],
  });
  await confirmOrder(order.id);
  await acceptFleekOrder(order.id, user.id);

  return { order, product, bin, gradeA, user, gbp, pkr };
}

describe("Fleek flow: stage rules, full rejection, cancellation after dispatch, payout validation, auto-close", () => {
  it("a full QC rejection posts no revenue and no commission, moves all pieces to returning, and cancels the order", async () => {
    const { order, user } = await setupAcceptedOrder({ quantity: 5, unitPrice: 20, rate: 375 });
    await dispatchFleekOrder(order.id, user.id);
    const line = (await prisma.salesOrderLine.findMany({ where: { orderId: order.id } }))[0]!;

    const salesRevenue = await prisma.account.findFirstOrThrow({ where: { code: "SALES_REVENUE" } });
    const revenueBefore = await getAccountBalance(salesRevenue.id);

    const qc = await recordQcResult(order.id, [{ orderLineId: line.id, keptQty: 0 }], user.id);
    expect(qc.qcResult).toBe("rejected");
    expect(qc.order.stage).toBe("cancelled");
    expect((await getAccountBalance(salesRevenue.id)).minus(revenueBefore).toNumber()).toBe(0);

    const returningStates = await prisma.stockState.findMany({ where: { productId: line.productId, state: "returning_from_fleek" } });
    expect(returningStates.reduce((sum, s) => sum + s.onHandQty.toNumber(), 0)).toBe(5);
  });

  it("charging a cancellation fee after a full QC rejection can't be done twice", async () => {
    const { order, user } = await setupAcceptedOrder({ quantity: 2, unitPrice: 20, rate: 375 });
    await dispatchFleekOrder(order.id, user.id);
    const line = (await prisma.salesOrderLine.findMany({ where: { orderId: order.id } }))[0]!;
    await recordQcResult(order.id, [{ orderLineId: line.id, keptQty: 0 }], user.id); // full rejection -> already "cancelled"

    const marketplaceFees = await prisma.account.findFirstOrThrow({ where: { code: "MARKETPLACE_FEES" } });
    const feesBefore = await getAccountBalance(marketplaceFees.id);

    await cancelFleekOrder(order.id, { feeGbp: 3, reason: "fleek charged a fee for the full rejection" }, user.id);
    expect((await getAccountBalance(marketplaceFees.id)).minus(feesBefore).toNumber()).toBe(3 * 375);

    await expect(
      cancelFleekOrder(order.id, { feeGbp: 3, reason: "retry" }, user.id),
    ).rejects.toThrow(/already cancelled/);
    expect((await getAccountBalance(marketplaceFees.id)).minus(feesBefore).toNumber()).toBe(3 * 375); // unchanged — not charged twice
  });

  it("cancelling a dispatched order moves the dispatched pieces to returning, posts the fee, and never posts commission", async () => {
    const { order, user, product } = await setupAcceptedOrder({ quantity: 4, unitPrice: 20, rate: 375 });
    await dispatchFleekOrder(order.id, user.id);

    const commissionAccount = await prisma.account.findFirstOrThrow({ where: { code: "MARKETPLACE_COMMISSION" } });
    const commissionBefore = await getAccountBalance(commissionAccount.id);
    const marketplaceFees = await prisma.account.findFirstOrThrow({ where: { code: "MARKETPLACE_FEES" } });
    const feesBefore = await getAccountBalance(marketplaceFees.id);

    const cancelled = await cancelFleekOrder(order.id, { feeGbp: 3, reason: "fleek rejected the whole shipment" }, user.id);
    expect(cancelled.stage).toBe("cancelled");
    expect((await getAccountBalance(commissionAccount.id)).minus(commissionBefore).toNumber()).toBe(0);
    expect((await getAccountBalance(marketplaceFees.id)).minus(feesBefore).toNumber()).toBe(3 * 375);

    const returningStates = await prisma.stockState.findMany({ where: { productId: product.id, state: "returning_from_fleek" } });
    expect(returningStates.reduce((sum, s) => sum + s.onHandQty.toNumber(), 0)).toBe(4);
  });

  it("rejects a payout whose lines don't sum to the stated amount, with the exact difference in the message", async () => {
    const { order, user } = await setupAcceptedOrder({ quantity: 2, unitPrice: 20, rate: 375 });
    await dispatchFleekOrder(order.id, user.id);
    const line = (await prisma.salesOrderLine.findMany({ where: { orderId: order.id } }))[0]!;
    await recordQcResult(order.id, [{ orderLineId: line.id, keptQty: 2 }], user.id);

    const gbp = await gbpCurrency();
    const receivingAccount = await prisma.account.create({ data: { label: `Payoneer-${randomUUID()}`, currencyId: gbp.id, kind: "bank" } });

    await expect(
      recordFleekPayout(
        {
          payoutDate: new Date(),
          amountGbp: 40,
          receivingAccountId: receivingAccount.id,
          lines: [{ orderId: order.id, type: "order_settlement", amountGbp: 35 }], // short by 5
        },
        user.id,
      ),
    ).rejects.toThrow(/difference 5/);
  });

  it("rejects QC on an order still at 'accepted' (not yet dispatched) with a clear stage error", async () => {
    const { order, user } = await setupAcceptedOrder({ quantity: 1, unitPrice: 20, rate: 375 });
    const line = (await prisma.salesOrderLine.findMany({ where: { orderId: order.id } }))[0]!;
    await expect(recordQcResult(order.id, [{ orderLineId: line.id, keptQty: 1 }], user.id)).rejects.toThrow(/no longer at stage "dispatched"/);
  });

  it("rejects dispatching the same order twice", async () => {
    const { order, user } = await setupAcceptedOrder({ quantity: 1, unitPrice: 20, rate: 375 });
    await dispatchFleekOrder(order.id, user.id);
    await expect(dispatchFleekOrder(order.id, user.id)).rejects.toThrow(/no longer at stage "accepted"/);
  });

  it("auto-closes a delivered order past its refund window with nothing open, but not one with a pending refund", async () => {
    const past = await setupAcceptedOrder({ quantity: 1, unitPrice: 10, rate: 375 });
    await dispatchFleekOrder(past.order.id, past.user.id);
    const pastLine = (await prisma.salesOrderLine.findMany({ where: { orderId: past.order.id } }))[0]!;
    await recordQcResult(past.order.id, [{ orderLineId: pastLine.id, keptQty: 1 }], past.user.id);
    const gbp = await gbpCurrency();
    const receivingAccount = await prisma.account.create({ data: { label: `Payoneer-${randomUUID()}`, currencyId: gbp.id, kind: "bank" } });
    await recordFleekPayout(
      { payoutDate: new Date(), amountGbp: 10, receivingAccountId: receivingAccount.id, lines: [{ orderId: past.order.id, type: "order_settlement", amountGbp: 10 }] },
      past.user.id,
    );
    const longAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    await markDelivered(past.order.id, longAgo, past.user.id);

    const withRefund = await setupAcceptedOrder({ quantity: 1, unitPrice: 10, rate: 375 });
    await dispatchFleekOrder(withRefund.order.id, withRefund.user.id);
    const refundLine = (await prisma.salesOrderLine.findMany({ where: { orderId: withRefund.order.id } }))[0]!;
    await recordQcResult(withRefund.order.id, [{ orderLineId: refundLine.id, keptQty: 1 }], withRefund.user.id);
    const receivingAccount2 = await prisma.account.create({ data: { label: `Payoneer-${randomUUID()}`, currencyId: gbp.id, kind: "bank" } });
    await recordFleekPayout(
      { payoutDate: new Date(), amountGbp: 10, receivingAccountId: receivingAccount2.id, lines: [{ orderId: withRefund.order.id, type: "order_settlement", amountGbp: 10 }] },
      withRefund.user.id,
    );
    await markDelivered(withRefund.order.id, longAgo, withRefund.user.id);
    await prisma.refund.create({ data: { orderId: withRefund.order.id, amount: 1, currencyId: gbp.id, settledBy: "fleek_deduction", status: "pending" } });

    const { closed } = await autoCloseFleekOrders(past.user.id);
    expect(closed).toContain(past.order.id);
    expect(closed).not.toContain(withRefund.order.id);

    const closedOrder = await prisma.salesOrder.findUniqueOrThrow({ where: { id: past.order.id } });
    expect(closedOrder.stage).toBe("closed");
    const openOrder = await prisma.salesOrder.findUniqueOrThrow({ where: { id: withRefund.order.id } });
    expect(openOrder.stage).toBe("delivered");
  });

  it("cancelling an order still at 'accepted' releases its reservation back to saleable stock, with no commission posted", async () => {
    const { order, user, product } = await setupAcceptedOrder({ quantity: 4, unitPrice: 20, rate: 375 });

    const commissionAccount = await prisma.account.findFirstOrThrow({ where: { code: "MARKETPLACE_COMMISSION" } });
    const commissionBefore = await getAccountBalance(commissionAccount.id);

    const cancelled = await cancelFleekOrder(order.id, { reason: "customer changed their mind" }, user.id);
    expect(cancelled.stage).toBe("cancelled");
    expect((await getAccountBalance(commissionAccount.id)).minus(commissionBefore).toNumber()).toBe(0);

    const saleableStates = await prisma.stockState.findMany({ where: { productId: product.id, state: "saleable" } });
    expect(saleableStates.reduce((sum, s) => sum + s.onHandQty.toNumber(), 0)).toBe(4);
    const reservations = await prisma.reservation.findMany({ where: { orderLine: { orderId: order.id } } });
    expect(reservations.every((r) => r.status === "released")).toBe(true);
  });

  it("receiving rejected pieces back in two separate batches still accounts for all of them, with saleable stock value unchanged", async () => {
    // Two distinct stock receipts -> two distinct cost layers, so a full QC
    // rejection moves two separate batches into returning_from_fleek, and
    // they must be received back one batch at a time (the same mechanism
    // Part E's worked example uses for a single batch).
    const { bin, currency: pkr, gradeByCode, user, customer } = await seedSalesReferenceData();
    const channel = await fleekChannel();
    const gbp = await gbpCurrency();
    const gradeA = gradeByCode.get("A")!;
    const rate = await lockExchangeRate({ fromCurrencyId: gbp.id, toCurrencyId: pkr.id, rate: 375, source: "test" });
    const product = (await seedSalesReferenceData()).product;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeA.id, unitPrice: 100, quantity: 2, actorUserId: user.id });
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeA.id, unitPrice: 90, quantity: 3, actorUserId: user.id });

    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: gbp.id,
      exchangeRateSnapshotId: rate.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 5, unitPrice: 20 }],
    });
    await confirmOrder(order.id);
    await acceptFleekOrder(order.id, user.id);
    await dispatchFleekOrder(order.id, user.id);
    const line = (await prisma.salesOrderLine.findMany({ where: { orderId: order.id } }))[0]!;
    await recordQcResult(order.id, [{ orderLineId: line.id, keptQty: 0 }], user.id); // full rejection -> both cost layers moved to returning

    // Received back one whole cost-layer batch at a time, in the same
    // oldest-batch-first order receiveReturnedPieces itself drains by.
    const returningBefore = await prisma.stockState.findMany({
      where: { productId: product.id, state: "returning_from_fleek", onHandQty: { gt: 0 } },
      include: { costLayer: true },
      orderBy: { costLayer: { createdAt: "asc" } },
    });
    expect(returningBefore.length).toBe(2); // two separate batches, one per cost layer

    await receiveReturnedPieces(order.id, [{ orderLineId: line.id, grades: [{ gradeId: gradeA.id, binId: bin.id, qty: returningBefore[0]!.onHandQty.toNumber() }] }], user.id);
    await receiveReturnedPieces(order.id, [{ orderLineId: line.id, grades: [{ gradeId: gradeA.id, binId: bin.id, qty: returningBefore[1]!.onHandQty.toNumber() }] }], user.id);

    const returningAfter = await prisma.stockState.findMany({ where: { productId: product.id, state: "returning_from_fleek" } });
    expect(returningAfter.reduce((sum, s) => sum + s.onHandQty.toNumber(), 0)).toBe(0);
    const saleableStates = await prisma.stockState.findMany({ where: { productId: product.id, state: "saleable", gradeId: gradeA.id } });
    expect(saleableStates.reduce((sum, s) => sum + s.onHandQty.toNumber(), 0)).toBe(5); // all 5 rejected pieces, now back as saleable

    // A third attempt to receive more than what's left outstanding is rejected.
    await expect(
      receiveReturnedPieces(order.id, [{ orderLineId: line.id, grades: [{ gradeId: gradeA.id, binId: bin.id, qty: 1 }] }], user.id),
    ).rejects.toThrow(/still outstanding/);
  });

  it("a direct bundle never posts shipping — recordFleekPayout rejects a shipping line against one", async () => {
    const { order, user } = await setupAcceptedOrder({ quantity: 2, unitPrice: 20, rate: 375, bundleType: "direct" });
    await dispatchFleekOrder(order.id, user.id);
    const line = (await prisma.salesOrderLine.findMany({ where: { orderId: order.id } }))[0]!;
    await recordQcResult(order.id, [{ orderLineId: line.id, keptQty: 2 }], user.id);

    const gbp = await gbpCurrency();
    const receivingAccount = await prisma.account.create({ data: { label: `Payoneer-${randomUUID()}`, currencyId: gbp.id, kind: "bank" } });
    const shippingExpense = await prisma.account.findFirstOrThrow({ where: { code: "SHIPPING_EXPENSE" } });
    const shippingBefore = await getAccountBalance(shippingExpense.id);

    await expect(
      recordFleekPayout(
        {
          payoutDate: new Date(),
          amountGbp: 38,
          receivingAccountId: receivingAccount.id,
          lines: [
            { orderId: order.id, type: "order_settlement", amountGbp: 40 },
            { orderId: order.id, type: "shipping", amountGbp: -2 },
          ],
        },
        user.id,
      ),
    ).rejects.toThrow(/direct bundle/);

    expect((await getAccountBalance(shippingExpense.id)).minus(shippingBefore).toNumber()).toBe(0);
    const unchanged = await prisma.salesOrder.findUniqueOrThrow({ where: { id: order.id } });
    expect(unchanged.stage).toBe("awaiting_payout"); // the whole payout call rolled back, settlement line included
  });

  it("an order booked at one rate and paid out at a different rate posts the gap to FX_GAIN_LOSS, and the PKR ledger stays balanced", async () => {
    const { order, user, gbp, pkr } = await setupAcceptedOrder({ quantity: 2, unitPrice: 20, rate: 350 });
    await dispatchFleekOrder(order.id, user.id);
    const line = (await prisma.salesOrderLine.findMany({ where: { orderId: order.id } }))[0]!;
    await recordQcResult(order.id, [{ orderLineId: line.id, keptQty: 2 }], user.id); // kept value £40, booked at 350 = 14,000 PKR

    const receivingAccount = await prisma.account.create({ data: { label: `Payoneer-${randomUUID()}`, currencyId: gbp.id, kind: "bank" } });
    await lockExchangeRate({ fromCurrencyId: gbp.id, toCurrencyId: pkr.id, rate: 355, source: "test-payout-rate" });

    const fxGainLoss = await prisma.account.findFirstOrThrow({ where: { code: "FX_GAIN_LOSS" } });
    const fxBefore = await getAccountBalance(fxGainLoss.id);

    await recordFleekPayout(
      { payoutDate: new Date(), amountGbp: 40, receivingAccountId: receivingAccount.id, lines: [{ orderId: order.id, type: "order_settlement", amountGbp: 40 }] },
      user.id,
    );

    // Cash in at 355 (14,200 PKR) vs. booked at 350 (14,000 PKR) — a 200 PKR gain, credited to FX_GAIN_LOSS.
    expect((await getAccountBalance(fxGainLoss.id)).minus(fxBefore).toNumber()).toBe(-200);

    const ledgerEntries = await prisma.ledgerEntry.findMany({ where: { relatedDocumentType: "FleekPayout" } });
    const debits = ledgerEntries.filter((e) => e.direction === "debit").reduce((sum, e) => sum + e.amount.toNumber(), 0);
    const credits = ledgerEntries.filter((e) => e.direction === "credit").reduce((sum, e) => sum + e.amount.toNumber(), 0);
    expect(debits).toBe(credits);
  });

  // docs/07-fleek-flow-fixes.md Fix 2: every Fleek action runs in one
  // transaction now, so a failure partway through rolls back everything —
  // including steps (the stock move, the QC/refund record) that used to
  // commit on their own before this fix.
  it("a forced failure during QC's ledger posting rolls back the stock move and QC record too, leaving the order untouched", async () => {
    const { order, user, product } = await setupAcceptedOrder({ quantity: 3, unitPrice: 20, rate: 375 });
    await dispatchFleekOrder(order.id, user.id);
    const line = (await prisma.salesOrderLine.findMany({ where: { orderId: order.id } }))[0]!;

    // Force the ledger-posting phase to fail by removing the order's locked exchange rate.
    await prisma.salesOrder.update({ where: { id: order.id }, data: { exchangeRateSnapshotId: null } });

    await expect(recordQcResult(order.id, [{ orderLineId: line.id, keptQty: 2 }], user.id)).rejects.toThrow(/exchange rate locked/);

    const unchanged = await prisma.salesOrder.findUniqueOrThrow({ where: { id: order.id } });
    expect(unchanged.stage).toBe("dispatched");
    expect(unchanged.qcResult).toBeNull();

    const qcLines = await prisma.qcResultLine.findMany({ where: { orderId: order.id } });
    expect(qcLines.length).toBe(0);

    const returningStates = await prisma.stockState.findMany({ where: { productId: product.id, state: "returning_from_fleek" } });
    expect(returningStates.reduce((sum, s) => sum + s.onHandQty.toNumber(), 0)).toBe(0);
  });

  it("calling recordQcResult twice at the same time on the same order lets exactly one succeed", async () => {
    const { order, user } = await setupAcceptedOrder({ quantity: 4, unitPrice: 20, rate: 375 });
    await dispatchFleekOrder(order.id, user.id);
    const line = (await prisma.salesOrderLine.findMany({ where: { orderId: order.id } }))[0]!;

    const results = await Promise.allSettled([
      recordQcResult(order.id, [{ orderLineId: line.id, keptQty: 4 }], user.id),
      recordQcResult(order.id, [{ orderLineId: line.id, keptQty: 4 }], user.id),
    ]);
    expect(results.filter((r) => r.status === "fulfilled").length).toBe(1);
    expect(results.filter((r) => r.status === "rejected").length).toBe(1);

    const qcLines = await prisma.qcResultLine.findMany({ where: { orderId: order.id } });
    expect(qcLines.length).toBe(1);
  });

  it("a forced failure while posting a cancellation fee rolls back the stock reversal too, leaving the order dispatched", async () => {
    const { order, user, product } = await setupAcceptedOrder({ quantity: 3, unitPrice: 20, rate: 375 });
    await dispatchFleekOrder(order.id, user.id);

    await prisma.salesOrder.update({ where: { id: order.id }, data: { exchangeRateSnapshotId: null } });

    await expect(cancelFleekOrder(order.id, { feeGbp: 2, reason: "forced failure test" }, user.id)).rejects.toThrow(/exchange rate locked/);

    const unchanged = await prisma.salesOrder.findUniqueOrThrow({ where: { id: order.id } });
    expect(unchanged.stage).toBe("dispatched");

    const returningStates = await prisma.stockState.findMany({ where: { productId: product.id, state: "returning_from_fleek" } });
    expect(returningStates.reduce((sum, s) => sum + s.onHandQty.toNumber(), 0)).toBe(0);
  });

  it("calling cancelFleekOrder twice at the same time on the same dispatched order lets exactly one succeed", async () => {
    const { order, user } = await setupAcceptedOrder({ quantity: 3, unitPrice: 20, rate: 375 });
    await dispatchFleekOrder(order.id, user.id);

    const results = await Promise.allSettled([
      cancelFleekOrder(order.id, { reason: "race A" }, user.id),
      cancelFleekOrder(order.id, { reason: "race B" }, user.id),
    ]);
    expect(results.filter((r) => r.status === "fulfilled").length).toBe(1);
    expect(results.filter((r) => r.status === "rejected").length).toBe(1);
  });

  it("a forced failure while posting a post-delivery refund rolls back the refund record too, leaving nothing pending", async () => {
    const { order, user, gbp } = await setupAcceptedOrder({ quantity: 1, unitPrice: 10, rate: 375 });
    await dispatchFleekOrder(order.id, user.id);
    const line = (await prisma.salesOrderLine.findMany({ where: { orderId: order.id } }))[0]!;
    await recordQcResult(order.id, [{ orderLineId: line.id, keptQty: 1 }], user.id);
    const receivingAccount = await prisma.account.create({ data: { label: `Payoneer-${randomUUID()}`, currencyId: gbp.id, kind: "bank" } });
    await recordFleekPayout(
      { payoutDate: new Date(), amountGbp: 10, receivingAccountId: receivingAccount.id, lines: [{ orderId: order.id, type: "order_settlement", amountGbp: 10 }] },
      user.id,
    );
    await markDelivered(order.id, new Date(), user.id);

    await prisma.salesOrder.update({ where: { id: order.id }, data: { exchangeRateSnapshotId: null } });

    await expect(
      recordPostDeliveryRefund(order.id, { amountGbp: 5, stockComingBack: false, reason: "forced failure test" }, user.id),
    ).rejects.toThrow(/exchange rate locked/);

    const refunds = await prisma.refund.findMany({ where: { orderId: order.id } });
    expect(refunds.length).toBe(0);
  });
});
