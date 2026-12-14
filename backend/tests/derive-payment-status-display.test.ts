import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/prisma.js";
import { seedSalesReferenceData } from "./salesHelpers.js";
import { createDraftOrder, derivePaymentStatusDisplay } from "../src/modules/sales/salesOrderService.js";
import { recordSalesOrderPayment } from "../src/modules/finance/paymentService.js";
import { createRefund, markRefundPaid } from "../src/modules/sales/refundService.js";
import { postRefund } from "../src/modules/finance/ledgerService.js";

afterAll(async () => {
  await prisma.$disconnect();
});

describe("derivePaymentStatusDisplay — the base label plus the refund lifecycle layered on top", () => {
  it("Unpaid, then Partially Paid, then Paid, following real payments only", async () => {
    const { product, currency, user, channel, customer } = await seedSalesReferenceData();
    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 2, unitPrice: 100 }], // 200 total
    });
    expect(await derivePaymentStatusDisplay(order)).toBe("Unpaid");

    const bank = await prisma.account.create({ data: { label: `Pay-Bank-${randomUUID()}`, currencyId: currency.id, kind: "bank" } });
    const { order: afterFirst } = await recordSalesOrderPayment({ orderId: order.id, amount: 80, receivedAt: new Date(), destinationAccountId: bank.id, actorUserId: user.id });
    expect(await derivePaymentStatusDisplay(afterFirst)).toBe("Partially Paid");

    const { order: afterSecond } = await recordSalesOrderPayment({ orderId: order.id, amount: 120, receivedAt: new Date(), destinationAccountId: bank.id, actorUserId: user.id });
    expect(await derivePaymentStatusDisplay(afterSecond)).toBe("Paid");
  });

  it("Refund Pending, then Partially Refunded, then Refunded", async () => {
    const { product, currency, user, channel, customer } = await seedSalesReferenceData();
    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 1, unitPrice: 100 }],
    });
    const bank = await prisma.account.create({ data: { label: `Pay-Bank-${randomUUID()}`, currencyId: currency.id, kind: "bank" } });
    const { order: paidOrder } = await recordSalesOrderPayment({ orderId: order.id, amount: 100, receivedAt: new Date(), destinationAccountId: bank.id, actorUserId: user.id });
    expect(await derivePaymentStatusDisplay(paidOrder)).toBe("Paid");

    const refund = await createRefund({ orderId: order.id, amount: 40, currencyId: currency.id });
    expect(await derivePaymentStatusDisplay(paidOrder)).toBe("Refund Pending");

    await markRefundPaid(refund.id, bank.id);
    await postRefund(refund.id, user.id);
    expect(await derivePaymentStatusDisplay(paidOrder)).toBe("Partially Refunded");

    const secondRefund = await createRefund({ orderId: order.id, amount: 60, currencyId: currency.id });
    await markRefundPaid(secondRefund.id, bank.id);
    await postRefund(secondRefund.id, user.id);
    expect(await derivePaymentStatusDisplay(paidOrder)).toBe("Refunded");
  });
});
