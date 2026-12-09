import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/prisma.js";
import { seedSalesReferenceData } from "./salesHelpers.js";
import { createDraftOrder } from "../src/modules/sales/salesOrderService.js";
import { createRefund, markRefundPaid } from "../src/modules/sales/refundService.js";
import { postRefund } from "../src/modules/finance/ledgerService.js";

afterAll(async () => {
  await prisma.$disconnect();
});

describe("marking a refund paid now actually posts to the ledger (route composes markRefundPaid + postRefund, same as every other create-then-post flow)", () => {
  it("posts Dr Sales Returns / Cr the paying account once marked paid", async () => {
    const { currency, product, user, channel, customer } = await seedSalesReferenceData();
    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 2, unitPrice: 100 }],
    });
    const bank = await prisma.account.create({ data: { label: `Refund-Bank-${randomUUID()}`, currencyId: currency.id, kind: "bank" } });

    const refund = await createRefund({ orderId: order.id, amount: 75, currencyId: currency.id });
    await markRefundPaid(refund.id, bank.id);
    await postRefund(refund.id, user.id);

    const entries = await prisma.ledgerEntry.findMany({
      where: { relatedDocumentType: "Refund", relatedDocumentId: refund.id },
      include: { account: true },
    });
    expect(entries).toHaveLength(2);
    const salesReturnsEntry = entries.find((e) => e.account.code === "SALES_RETURNS");
    const bankEntry = entries.find((e) => e.account.id === bank.id);
    expect(salesReturnsEntry!.direction).toBe("debit");
    expect(bankEntry!.direction).toBe("credit");
    expect(salesReturnsEntry!.amount.toNumber()).toBe(75);
  });

  it("rejects posting the same refund twice rather than double-posting on a retried request", async () => {
    const { currency, product, user, channel, customer } = await seedSalesReferenceData();
    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 1, unitPrice: 100 }],
    });
    const bank = await prisma.account.create({ data: { label: `Refund-Bank-${randomUUID()}`, currencyId: currency.id, kind: "bank" } });

    const refund = await createRefund({ orderId: order.id, amount: 40, currencyId: currency.id });
    await markRefundPaid(refund.id, bank.id);
    await postRefund(refund.id, user.id);

    await expect(postRefund(refund.id, user.id)).rejects.toThrow(/already been posted/);
  });
});
