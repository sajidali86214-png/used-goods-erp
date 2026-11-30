import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/prisma.js";
import { seedReferenceData } from "./helpers.js";
import { createPurchaseOrder, approvePurchaseOrder } from "../src/modules/purchasing/purchaseOrderService.js";
import { createGRN } from "../src/modules/purchasing/grnService.js";
import { receiveToInspection } from "../src/modules/stock/stockService.js";
import { createSupplierInvoiceFromGrn } from "../src/modules/purchasing/supplierInvoiceService.js";

afterAll(async () => {
  await prisma.$disconnect();
});

describe("one-click supplier invoice creation from a GRN", () => {
  it("prices each line at its PO unit price when the GRN line is PO-linked", async () => {
    const { currency, bin, product, user } = await seedReferenceData();
    const supplier = await prisma.supplier.create({ data: { name: `Supplier-${randomUUID()}`, defaultCurrencyId: currency.id } });

    const po = await createPurchaseOrder({
      supplierId: supplier.id,
      currencyId: currency.id,
      lines: [{ productId: product.id, orderedQty: 10, unitPrice: 250 }],
    });
    await approvePurchaseOrder(po.id);
    const grn = await createGRN({
      supplierId: supplier.id,
      receiptDate: new Date(),
      receivingUserId: user.id,
      lines: [{ poLineId: po.lines[0]!.id, productId: product.id, receivedQty: 10 }],
    });
    await receiveToInspection({
      grnLineId: grn.lines[0]!.id,
      productId: product.id,
      originalCurrencyId: currency.id,
      sourceUnitPrice: 250,
      exchangeRate: 1,
      quantity: 10,
      binId: bin.id,
      lotCode: `LOT-${randomUUID()}`,
      actorUserId: user.id,
    });

    const invoice = await createSupplierInvoiceFromGrn({ grnId: grn.id, actorUserId: user.id });
    expect(invoice.amount.toNumber()).toBe(2500); // 10 * 250
    expect(invoice.poId).toBe(po.id);
    expect(invoice.lines).toHaveLength(1);
    expect(invoice.lines[0]!.unitPrice.toNumber()).toBe(250);
  });

  it("falls back to the lot's recorded purchase price for a direct receipt with no PO line", async () => {
    const { currency, bin, product, user } = await seedReferenceData();
    const supplier = await prisma.supplier.create({ data: { name: `Supplier-${randomUUID()}`, defaultCurrencyId: currency.id } });

    const grn = await createGRN({
      supplierId: supplier.id,
      receiptDate: new Date(),
      receivingUserId: user.id,
      lines: [{ productId: product.id, receivedQty: 4 }],
    });
    await receiveToInspection({
      grnLineId: grn.lines[0]!.id,
      productId: product.id,
      originalCurrencyId: currency.id,
      sourceUnitPrice: 175,
      exchangeRate: 1,
      quantity: 4,
      binId: bin.id,
      lotCode: `LOT-${randomUUID()}`,
      actorUserId: user.id,
    });

    const invoice = await createSupplierInvoiceFromGrn({ grnId: grn.id, actorUserId: user.id });
    expect(invoice.amount.toNumber()).toBe(700); // 4 * 175
    expect(invoice.poId).toBeNull();
  });

  it("rejects creating a second invoice once every line is already invoiced", async () => {
    const { currency, bin, product, user } = await seedReferenceData();
    const supplier = await prisma.supplier.create({ data: { name: `Supplier-${randomUUID()}`, defaultCurrencyId: currency.id } });

    const grn = await createGRN({
      supplierId: supplier.id,
      receiptDate: new Date(),
      receivingUserId: user.id,
      lines: [{ productId: product.id, receivedQty: 2 }],
    });
    await receiveToInspection({
      grnLineId: grn.lines[0]!.id,
      productId: product.id,
      originalCurrencyId: currency.id,
      sourceUnitPrice: 50,
      exchangeRate: 1,
      quantity: 2,
      binId: bin.id,
      lotCode: `LOT-${randomUUID()}`,
      actorUserId: user.id,
    });

    await createSupplierInvoiceFromGrn({ grnId: grn.id, actorUserId: user.id });
    await expect(createSupplierInvoiceFromGrn({ grnId: grn.id, actorUserId: user.id })).rejects.toThrow(/already been invoiced/);
  });
});
