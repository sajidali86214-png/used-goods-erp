import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/prisma.js";
import { Decimal } from "../src/lib/money.js";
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
  recordPostDeliveryRefund,
} from "../src/modules/sales/fleekFlowService.js";

afterAll(async () => {
  await prisma.$disconnect();
});

async function gbpCurrency() {
  return prisma.currency.upsert({ where: { code: "GBP" }, update: {}, create: { code: "GBP", symbol: "£" } });
}

async function fleekChannel() {
  const existing = await prisma.salesChannel.findFirst({ where: { code: "fleek-worked-example" } });
  if (existing) return existing;
  return prisma.salesChannel.create({
    data: { code: "fleek-worked-example", label: "Fleek (test)", flowType: "fleek", refundWindowDays: 30 },
  });
}

describe("Fleek order flow worked example (docs/06-fleek-order-flow.md Part E)", () => {
  it("partial QC, a payout, a post-delivery refund, and a separate cancellation all net FLEEK_RECEIVABLE back to zero", async () => {
    const { bin, currency: pkr, gradeByCode, user, customer } = await seedSalesReferenceData();
    const channel = await fleekChannel();
    const gbp = await gbpCurrency();
    const gradeA = gradeByCode.get("A")!;

    const receivingAccount = await prisma.account.create({ data: { label: `Payoneer-${randomUUID()}`, currencyId: gbp.id, kind: "bank" } });
    const rate = await lockExchangeRate({ fromCurrencyId: gbp.id, toCurrencyId: pkr.id, rate: 375, source: "test-fleek-worked-example" });

    const fleekReceivable = await prisma.account.findFirstOrThrow({ where: { code: "FLEEK_RECEIVABLE" } });
    const balanceStart = await getAccountBalance(fleekReceivable.id);

    // --- Order A: 10 pcs @ £20 (value £200), 15% commission locked at acceptance (£30), partial QC (7 kept / 3 rejected) ---
    const productA = (await seedSalesReferenceData()).product;
    await receiveSaleable({ productId: productA.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeA.id, unitPrice: 100, quantity: 10, actorUserId: user.id });

    const orderA = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: gbp.id,
      exchangeRateSnapshotId: rate.id,
      commissionType: "percentage",
      commissionValue: 15,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: productA.id, quantity: 10, unitPrice: 20 }],
    });
    await confirmOrder(orderA.id);

    const { order: acceptedA } = await acceptFleekOrder(orderA.id, user.id);
    expect(acceptedA.originalOrderValue!.toNumber()).toBe(200);
    expect(acceptedA.commissionAmountLocked!.toNumber()).toBe(30);

    await dispatchFleekOrder(orderA.id, user.id);
    const lineA = (await prisma.salesOrderLine.findMany({ where: { orderId: orderA.id } }))[0]!;

    const salesRevenue = await prisma.account.findFirstOrThrow({ where: { code: "SALES_REVENUE" } });
    const commissionAccount = await prisma.account.findFirstOrThrow({ where: { code: "MARKETPLACE_COMMISSION" } });
    const revenueBefore = await getAccountBalance(salesRevenue.id);
    const commissionBefore = await getAccountBalance(commissionAccount.id);

    const qc = await recordQcResult(orderA.id, [{ orderLineId: lineA.id, keptQty: 7 }], user.id);
    expect(qc.qcResult).toBe("partly_approved");
    expect(qc.order.stage).toBe("awaiting_payout");

    // Kept value £140 at rate 375 = 52,500 PKR; commission stays the FULL locked £30 (11,250 PKR) even though only 7/10 kept.
    expect((await getAccountBalance(salesRevenue.id)).minus(revenueBefore).toNumber()).toBe(52500);
    expect((await getAccountBalance(commissionAccount.id)).minus(commissionBefore).toNumber()).toBe(11250);

    // 3 rejected pieces are sitting in returning_from_fleek; receive them back to saleable at original cost/grade.
    await receiveReturnedPieces(orderA.id, [{ orderLineId: lineA.id, grades: [{ gradeId: gradeA.id, binId: bin.id, qty: 3 }] }], user.id);
    const saleableStates = await prisma.stockState.findMany({ where: { productId: productA.id, state: "saleable", gradeId: gradeA.id } });
    const saleableTotal = saleableStates.reduce((sum, s) => sum.plus(s.onHandQty), new Decimal(0));
    expect(saleableTotal.toNumber()).toBe(3); // the 3 rejected pieces, now back as saleable stock
    const returningStates = await prisma.stockState.findMany({ where: { productId: productA.id, state: "returning_from_fleek" } });
    const returningTotal = returningStates.reduce((sum, s) => sum.plus(s.onHandQty), new Decimal(0));
    expect(returningTotal.toNumber()).toBe(0);

    // Payout 1: £110 order settlement (140 kept value - 30 commission) minus £14 actual shipping = £96.
    const payout1 = await recordFleekPayout(
      {
        payoutDate: new Date(),
        amountGbp: 96,
        receivingAccountId: receivingAccount.id,
        lines: [
          { orderId: orderA.id, type: "order_settlement", amountGbp: 110 },
          { orderId: orderA.id, type: "shipping", amountGbp: -14 },
        ],
      },
      user.id,
    );
    expect(payout1.amountGbp.toNumber()).toBe(96);
    const orderAAfterPayout = await prisma.salesOrder.findUniqueOrThrow({ where: { id: orderA.id } });
    expect(orderAAfterPayout.stage).toBe("in_transit");
    expect(orderAAfterPayout.actualShipping?.toNumber()).toBe(14);

    await markDelivered(orderA.id, new Date(), user.id);
    const { refund } = await recordPostDeliveryRefund(
      orderA.id,
      { amountGbp: 20, stockComingBack: false, reason: "customer complaint after delivery" },
      user.id,
    );
    expect(refund.settledBy).toBe("fleek_deduction");
    expect(refund.status).toBe("pending");

    // --- Order B: cancelled with a £5 fee, no commission, stock released back to saleable ---
    const productB = (await seedSalesReferenceData()).product;
    await receiveSaleable({ productId: productB.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeA.id, unitPrice: 100, quantity: 4, actorUserId: user.id });
    const orderB = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: gbp.id,
      exchangeRateSnapshotId: rate.id,
      commissionType: "percentage",
      commissionValue: 15,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: productB.id, quantity: 4, unitPrice: 20 }],
    });
    await confirmOrder(orderB.id);
    await acceptFleekOrder(orderB.id, user.id);

    const marketplaceFees = await prisma.account.findFirstOrThrow({ where: { code: "MARKETPLACE_FEES" } });
    const feesBefore = await getAccountBalance(marketplaceFees.id);
    const cancelledB = await cancelFleekOrder(orderB.id, { feeGbp: 5, reason: "customer changed their mind" }, user.id);
    expect(cancelledB.stage).toBe("cancelled");
    expect((await getAccountBalance(marketplaceFees.id)).minus(feesBefore).toNumber()).toBe(5 * 375);

    // --- Order C: a small, fully-approved order — pairs with A's refund deduction and B's fee in a second payout ---
    const productC = (await seedSalesReferenceData()).product;
    await receiveSaleable({ productId: productC.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeA.id, unitPrice: 100, quantity: 2, actorUserId: user.id });
    const orderC = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: gbp.id,
      exchangeRateSnapshotId: rate.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: productC.id, quantity: 2, unitPrice: 20 }],
    });
    await confirmOrder(orderC.id);
    await acceptFleekOrder(orderC.id, user.id);
    await dispatchFleekOrder(orderC.id, user.id);
    const lineC = (await prisma.salesOrderLine.findMany({ where: { orderId: orderC.id } }))[0]!;
    const qcC = await recordQcResult(orderC.id, [{ orderLineId: lineC.id, keptQty: 2 }], user.id);
    expect(qcC.qcResult).toBe("all_approved");

    // Payout 2: Order C's £40 settlement, minus Order A's £20 refund deduction, minus Order B's £5 cancellation fee = £15.
    await recordFleekPayout(
      {
        payoutDate: new Date(),
        amountGbp: 15,
        receivingAccountId: receivingAccount.id,
        lines: [
          { orderId: orderC.id, type: "order_settlement", amountGbp: 40 },
          { orderId: orderA.id, type: "refund_deduction", amountGbp: -20 },
          { orderId: orderB.id, type: "cancellation_fee", amountGbp: -5 },
        ],
      },
      user.id,
    );

    const refundedA = await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } });
    expect(refundedA.status).toBe("refunded");

    const balanceEnd = await getAccountBalance(fleekReceivable.id);
    expect(balanceEnd.minus(balanceStart).toNumber()).toBe(0);
  });
});
