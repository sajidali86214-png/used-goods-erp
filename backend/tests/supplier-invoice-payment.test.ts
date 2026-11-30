import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/prisma.js";
import { seedReferenceData } from "./helpers.js";
import { createPurchaseOrder, approvePurchaseOrder } from "../src/modules/purchasing/purchaseOrderService.js";
import { createGRN } from "../src/modules/purchasing/grnService.js";
import {
  createSupplierInvoice,
  approveSupplierInvoice,
  recordSupplierInvoicePayment,
  getInvoiceOutstanding,
} from "../src/modules/purchasing/supplierInvoiceService.js";
import { postSupplierPayment } from "../src/modules/finance/ledgerService.js";

afterAll(async () => {
  await prisma.$disconnect();
});

async function setUpApprovedInvoice(user: { id: string }, product: { id: string }, currency: { id: string }, unitPrice: number, qty: number) {
  const supplier = await prisma.supplier.create({ data: { name: `Supplier-${randomUUID()}`, defaultCurrencyId: currency.id } });
  const po = await createPurchaseOrder({
    supplierId: supplier.id,
    currencyId: currency.id,
    lines: [{ productId: product.id, orderedQty: qty, unitPrice }],
  });
  await approvePurchaseOrder(po.id);
  const grn = await createGRN({
    supplierId: supplier.id,
    receiptDate: new Date(),
    receivingUserId: user.id,
    lines: [{ poLineId: po.lines[0]!.id, productId: product.id, receivedQty: qty }],
  });
  const invoice = await createSupplierInvoice({
    supplierId: supplier.id,
    poId: po.id,
    currencyId: currency.id,
    invoiceDate: new Date(),
    lines: [{ grnLineId: grn.lines[0]!.id, quantity: qty, unitPrice }],
    actorUserId: user.id,
  });
  await approveSupplierInvoice(invoice.id, user.id);
  return invoice;
}

async function bankAccount(currencyId: string) {
  return prisma.account.create({ data: { label: `Bank-${randomUUID()}`, currencyId, kind: "bank" } });
}

describe("paying an approved supplier invoice settles Accounts Payable", () => {
  it("a full payment posts Dr Accounts Payable / Cr the paying account and zeroes the outstanding balance", async () => {
    const { currency, product, user } = await seedReferenceData();
    const invoice = await setUpApprovedInvoice(user, product, currency, 100, 10); // 1000 total
    const bank = await bankAccount(currency.id);

    const payment = await recordSupplierInvoicePayment({
      invoiceId: invoice.id,
      amount: 1000,
      paidAt: new Date(),
      paymentMethodAccountId: bank.id,
    });
    await postSupplierPayment(payment.id, user.id);

    const entries = await prisma.ledgerEntry.findMany({
      where: { relatedDocumentType: "SupplierPayment", relatedDocumentId: payment.id },
      include: { account: true },
    });
    expect(entries).toHaveLength(2);
    const apEntry = entries.find((e) => e.account.code === "ACCOUNTS_PAYABLE");
    const bankEntry = entries.find((e) => e.account.id === bank.id);
    expect(apEntry!.direction).toBe("debit");
    expect(bankEntry!.direction).toBe("credit");
    expect(apEntry!.amount.toNumber()).toBe(1000);

    const outstanding = await getInvoiceOutstanding(invoice.id);
    expect(outstanding.toNumber()).toBe(0);
  });

  it("supports two partial payments that together clear the invoice", async () => {
    const { currency, product, user } = await seedReferenceData();
    const invoice = await setUpApprovedInvoice(user, product, currency, 50, 20); // 1000 total
    const bank = await bankAccount(currency.id);

    const first = await recordSupplierInvoicePayment({ invoiceId: invoice.id, amount: 400, paidAt: new Date(), paymentMethodAccountId: bank.id });
    await postSupplierPayment(first.id, user.id);
    expect((await getInvoiceOutstanding(invoice.id)).toNumber()).toBe(600);

    const second = await recordSupplierInvoicePayment({ invoiceId: invoice.id, amount: 600, paidAt: new Date(), paymentMethodAccountId: bank.id });
    await postSupplierPayment(second.id, user.id);
    expect((await getInvoiceOutstanding(invoice.id)).toNumber()).toBe(0);
  });

  it("rejects a payment larger than what's still outstanding", async () => {
    const { currency, product, user } = await seedReferenceData();
    const invoice = await setUpApprovedInvoice(user, product, currency, 100, 5); // 500 total
    const bank = await bankAccount(currency.id);

    await expect(
      recordSupplierInvoicePayment({ invoiceId: invoice.id, amount: 501, paidAt: new Date(), paymentMethodAccountId: bank.id }),
    ).rejects.toThrow(/exceeds the outstanding balance/);
  });

  it("rejects paying an invoice that hasn't been approved yet", async () => {
    const { currency, product, user } = await seedReferenceData();
    const supplier = await prisma.supplier.create({ data: { name: `Supplier-${randomUUID()}`, defaultCurrencyId: currency.id } });
    const po = await createPurchaseOrder({ supplierId: supplier.id, currencyId: currency.id, lines: [{ productId: product.id, orderedQty: 3, unitPrice: 100 }] });
    await approvePurchaseOrder(po.id);
    const grn = await createGRN({
      supplierId: supplier.id,
      receiptDate: new Date(),
      receivingUserId: user.id,
      lines: [{ poLineId: po.lines[0]!.id, productId: product.id, receivedQty: 3 }],
    });
    const invoice = await createSupplierInvoice({
      supplierId: supplier.id,
      poId: po.id,
      currencyId: currency.id,
      invoiceDate: new Date(),
      lines: [{ grnLineId: grn.lines[0]!.id, quantity: 3, unitPrice: 100 }],
      actorUserId: user.id,
    });
    const bank = await bankAccount(currency.id);

    await expect(
      recordSupplierInvoicePayment({ invoiceId: invoice.id, amount: 300, paidAt: new Date(), paymentMethodAccountId: bank.id }),
    ).rejects.toThrow(/approve it first/);
  });
});
