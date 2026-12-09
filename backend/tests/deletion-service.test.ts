import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/prisma.js";
import { seedReferenceData } from "./helpers.js";
import { receiveSaleable, seedSalesReferenceData } from "./salesHelpers.js";
import { createDraftOrder } from "../src/modules/sales/salesOrderService.js";
import { suggestAllocation, reserveStock } from "../src/modules/sales/reservationService.js";
import { pickFromReservation } from "../src/modules/sales/pickingService.js";
import { dispatchPickAllocation } from "../src/modules/sales/dispatchService.js";
import { cancelReservedOrPickedQuantity } from "../src/modules/sales/cancellationService.js";
import { postSaleDispatch, getAccountBalance } from "../src/modules/finance/ledgerService.js";
import { recordCustomerReceipt } from "../src/modules/finance/paymentService.js";
import { lockExchangeRate } from "../src/modules/finance/currencyService.js";
import { createPurchaseOrder, approvePurchaseOrder } from "../src/modules/purchasing/purchaseOrderService.js";
import { createGRN } from "../src/modules/purchasing/grnService.js";
import { receiveToInspection } from "../src/modules/stock/stockService.js";
import { createSupplierInvoice, approveSupplierInvoice, recordSupplierInvoicePayment } from "../src/modules/purchasing/supplierInvoiceService.js";
import { postSupplierPayment } from "../src/modules/finance/ledgerService.js";
import {
  deleteSalesOrder,
  deleteGRN,
  deletePurchaseOrder,
  deleteSupplierInvoice,
  postManualAdjustment,
} from "../src/modules/admin/deletionService.js";

afterAll(async () => {
  await prisma.$disconnect();
});

describe("deleteSalesOrder", () => {
  it("deletes a merely-reserved (unpicked) order and fully releases its reservation", async () => {
    const { bin, product, currency, gradeByCode, user, channel, customer } = await seedSalesReferenceData();
    const gradeA = gradeByCode.get("A")!;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: currency.id, gradeId: gradeA.id, unitPrice: 50, quantity: 8, actorUserId: user.id });

    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 8, unitPrice: 100 }],
    });
    const line = order.lines[0]!;
    const { candidates } = await suggestAllocation({ productId: product.id, quantity: 8 });
    const candidate = candidates[0]!;
    await reserveStock({ orderLineId: line.id, costLayerId: candidate.costLayerId, gradeId: candidate.gradeId, binId: candidate.binId, quantity: candidate.quantity });

    const stateBefore = await prisma.stockState.findFirstOrThrow({ where: { costLayerId: candidate.costLayerId, state: "saleable" } });
    expect(stateBefore.reservedQty.toNumber()).toBe(8);

    await deleteSalesOrder(order.id);

    const deleted = await prisma.salesOrder.findUnique({ where: { id: order.id } });
    expect(deleted).toBeNull();
    const stateAfter = await prisma.stockState.findFirstOrThrow({ where: { costLayerId: candidate.costLayerId, state: "saleable" } });
    expect(stateAfter.reservedQty.toNumber()).toBe(0);
    expect(stateAfter.onHandQty.toNumber()).toBe(8);
  });

  it("deletes a fully dispatched, paid order — restores the cost layer's remaining quantity and removes its ledger entries", async () => {
    const { bin, product, currency, gradeByCode, user, channel, customer } = await seedSalesReferenceData();
    const gradeA = gradeByCode.get("A")!;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: currency.id, gradeId: gradeA.id, unitPrice: 100, quantity: 6, actorUserId: user.id });

    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 6, unitPrice: 300 }],
    });
    const line = order.lines[0]!;
    const { candidates } = await suggestAllocation({ productId: product.id, quantity: 6 });
    const candidate = candidates[0]!;
    await reserveStock({ orderLineId: line.id, costLayerId: candidate.costLayerId, gradeId: candidate.gradeId, binId: candidate.binId, quantity: candidate.quantity });
    const pick = await pickFromReservation({ orderLineId: line.id, costLayerId: candidate.costLayerId, gradeId: candidate.gradeId, binId: candidate.binId, quantity: candidate.quantity, pickerUserId: user.id });
    const { shipmentLine } = await dispatchPickAllocation({ pickAllocationId: pick.id, quantity: 6, actorUserId: user.id });
    await postSaleDispatch(shipmentLine.id, user.id);

    const rate = await lockExchangeRate({ fromCurrencyId: currency.id, toCurrencyId: currency.id, rate: 1, source: "test" });
    const account = await prisma.account.create({ data: { label: `Del-Bank-${randomUUID()}`, currencyId: currency.id, kind: "bank" } });
    const receipt = await recordCustomerReceipt({
      currencyId: currency.id,
      amount: 1800,
      receivedAt: new Date(),
      destinationAccountId: account.id,
      exchangeRateSnapshotId: rate.id,
      allocations: [{ orderId: order.id, amount: 1800 }],
    });

    const costLayerBefore = await prisma.costLayer.findUniqueOrThrow({ where: { id: candidate.costLayerId } });
    expect(costLayerBefore.quantityRemaining.toNumber()).toBe(0);

    await deleteSalesOrder(order.id);

    const costLayerAfter = await prisma.costLayer.findUniqueOrThrow({ where: { id: candidate.costLayerId } });
    expect(costLayerAfter.quantityRemaining.toNumber()).toBe(6);

    const ledgerEntries = await prisma.ledgerEntry.findMany({ where: { relatedDocumentType: "ShipmentLine", relatedDocumentId: shipmentLine.id } });
    expect(ledgerEntries).toHaveLength(0);
    expect(await prisma.paymentReceipt.findUnique({ where: { id: receipt.id } })).toBeNull();
    expect(await prisma.salesOrder.findUnique({ where: { id: order.id } })).toBeNull();
  });

  it("refuses to delete an order with a cancelled quantity", async () => {
    const { bin, product, currency, gradeByCode, user, channel, customer } = await seedSalesReferenceData();
    const gradeA = gradeByCode.get("A")!;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: currency.id, gradeId: gradeA.id, unitPrice: 20, quantity: 4, actorUserId: user.id });

    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 4, unitPrice: 40 }],
    });
    const line = order.lines[0]!;
    const { candidates } = await suggestAllocation({ productId: product.id, quantity: 4 });
    const candidate = candidates[0]!;
    const reservation = await reserveStock({ orderLineId: line.id, costLayerId: candidate.costLayerId, gradeId: candidate.gradeId, binId: candidate.binId, quantity: candidate.quantity });
    await cancelReservedOrPickedQuantity({ reservationId: reservation.id, quantity: 4, reason: "customer changed mind", actorUserId: user.id });

    await expect(deleteSalesOrder(order.id)).rejects.toThrow(/cancelled quantities/);
  });
});

describe("deleteGRN", () => {
  it("deletes a direct-receipt GRN — removes its stock and GRNI ledger entries", async () => {
    const { bin, product, currency, user } = await seedReferenceData();
    const supplier = await prisma.supplier.create({ data: { name: `Supplier-${randomUUID()}`, defaultCurrencyId: currency.id } });

    const grn = await createGRN({ supplierId: supplier.id, receiptDate: new Date(), receivingUserId: user.id, lines: [{ productId: product.id, receivedQty: 5 }] });
    await receiveToInspection({
      grnLineId: grn.lines[0]!.id,
      productId: product.id,
      originalCurrencyId: currency.id,
      sourceUnitPrice: 40,
      exchangeRate: 1,
      quantity: 5,
      binId: bin.id,
      lotCode: `LOT-${randomUUID()}`,
      actorUserId: user.id,
    });

    const entriesBefore = await prisma.ledgerEntry.findMany({ where: { relatedDocumentType: "GRNLine", relatedDocumentId: grn.lines[0]!.id } });
    expect(entriesBefore).toHaveLength(2);

    await deleteGRN(grn.id);

    expect(await prisma.gRN.findUnique({ where: { id: grn.id } })).toBeNull();
    expect(await prisma.lot.findMany({ where: { grnId: grn.id } })).toEqual([]);
    const entriesAfter = await prisma.ledgerEntry.findMany({ where: { relatedDocumentType: "GRNLine", relatedDocumentId: grn.lines[0]!.id } });
    expect(entriesAfter).toHaveLength(0);
  });

  it("refuses to delete a GRN whose stock has already been picked for a sales order", async () => {
    const { bin, product, currency, gradeByCode, user, channel, customer } = await seedSalesReferenceData();
    const supplier = await prisma.supplier.create({ data: { name: `Supplier-${randomUUID()}`, defaultCurrencyId: currency.id } });
    const gradeA = gradeByCode.get("A")!;

    const costLayer = await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: currency.id, gradeId: gradeA.id, unitPrice: 30, quantity: 3, actorUserId: user.id });
    // receiveSaleable doesn't take a GRN line, so simulate the "in use" condition directly via a reservation against this cost layer.
    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 3, unitPrice: 60 }],
    });
    await reserveStock({ orderLineId: order.lines[0]!.id, costLayerId: costLayer.id, gradeId: gradeA.id, binId: bin.id, quantity: 3 });

    const grn = await createGRN({ supplierId: supplier.id, receiptDate: new Date(), receivingUserId: user.id, lines: [{ productId: product.id, receivedQty: 1 }] });
    const { lot } = await receiveToInspection({
      grnLineId: grn.lines[0]!.id,
      productId: product.id,
      originalCurrencyId: currency.id,
      sourceUnitPrice: 30,
      exchangeRate: 1,
      quantity: 1,
      binId: bin.id,
      lotCode: `LOT-${randomUUID()}`,
      actorUserId: user.id,
    });
    // Re-point the reservation at THIS grn's own cost layer to simulate "already in use".
    const grnCostLayer = await prisma.costLayer.findFirstOrThrow({ where: { lotId: lot.id } });
    await prisma.reservation.create({
      data: { orderLineId: order.lines[0]!.id, costLayerId: grnCostLayer.id, gradeId: grnCostLayer.gradeId, binId: grnCostLayer.binId, quantity: 1, status: "provisional" },
    });

    await expect(deleteGRN(grn.id)).rejects.toThrow(/already been reserved/);
  });
});

describe("deletePurchaseOrder and deleteSupplierInvoice", () => {
  it("deletes a purchase order together with its GRN and approved, paid supplier invoice", async () => {
    const { currency, product, user } = await seedReferenceData();
    const supplier = await prisma.supplier.create({ data: { name: `Supplier-${randomUUID()}`, defaultCurrencyId: currency.id } });

    const po = await createPurchaseOrder({ supplierId: supplier.id, currencyId: currency.id, lines: [{ productId: product.id, orderedQty: 5, unitPrice: 200 }] });
    await approvePurchaseOrder(po.id);
    const grn = await createGRN({ supplierId: supplier.id, receiptDate: new Date(), receivingUserId: user.id, lines: [{ poLineId: po.lines[0]!.id, productId: product.id, receivedQty: 5 }] });
    const invoice = await createSupplierInvoice({
      supplierId: supplier.id,
      poId: po.id,
      currencyId: currency.id,
      invoiceDate: new Date(),
      lines: [{ grnLineId: grn.lines[0]!.id, quantity: 5, unitPrice: 200 }],
      actorUserId: user.id,
    });
    await approveSupplierInvoice(invoice.id, user.id);
    const bank = await prisma.account.create({ data: { label: `PO-Bank-${randomUUID()}`, currencyId: currency.id, kind: "bank" } });
    const payment = await recordSupplierInvoicePayment({ invoiceId: invoice.id, amount: 1000, paidAt: new Date(), paymentMethodAccountId: bank.id });
    await postSupplierPayment(payment.id, user.id);

    await deletePurchaseOrder(po.id);

    expect(await prisma.purchaseOrder.findUnique({ where: { id: po.id } })).toBeNull();
    expect(await prisma.gRN.findUnique({ where: { id: grn.id } })).toBeNull();
    expect(await prisma.supplierInvoice.findUnique({ where: { id: invoice.id } })).toBeNull();
    expect(await prisma.supplierPayment.findMany({ where: { invoiceId: invoice.id } })).toEqual([]);
    expect(await prisma.ledgerEntry.findMany({ where: { relatedDocumentType: "SupplierInvoice", relatedDocumentId: invoice.id } })).toEqual([]);
  });

  it("deletes a standalone paid supplier invoice on its own", async () => {
    const { currency, product, user } = await seedReferenceData();
    const supplier = await prisma.supplier.create({ data: { name: `Supplier-${randomUUID()}`, defaultCurrencyId: currency.id } });
    const po = await createPurchaseOrder({ supplierId: supplier.id, currencyId: currency.id, lines: [{ productId: product.id, orderedQty: 2, unitPrice: 150 }] });
    await approvePurchaseOrder(po.id);
    const grn = await createGRN({ supplierId: supplier.id, receiptDate: new Date(), receivingUserId: user.id, lines: [{ poLineId: po.lines[0]!.id, productId: product.id, receivedQty: 2 }] });
    const invoice = await createSupplierInvoice({
      supplierId: supplier.id,
      poId: po.id,
      currencyId: currency.id,
      invoiceDate: new Date(),
      lines: [{ grnLineId: grn.lines[0]!.id, quantity: 2, unitPrice: 150 }],
      actorUserId: user.id,
    });
    await approveSupplierInvoice(invoice.id, user.id);

    await deleteSupplierInvoice(invoice.id);

    expect(await prisma.supplierInvoice.findUnique({ where: { id: invoice.id } })).toBeNull();
    // The GRN and PO survive — only the invoice was asked to be deleted.
    expect(await prisma.gRN.findUnique({ where: { id: grn.id } })).not.toBeNull();
  });
});

describe("postManualAdjustment", () => {
  it("posts a balanced correction entry and moves both accounts' balances", async () => {
    const { currency } = await seedReferenceData();
    const a = await prisma.account.create({ data: { label: `Adj-A-${randomUUID()}`, currencyId: currency.id, kind: "bank" } });
    const b = await prisma.account.create({ data: { label: `Adj-B-${randomUUID()}`, currencyId: currency.id, kind: "bank" } });
    const user = await prisma.user.create({ data: { name: "Adjuster", email: `adj-${randomUUID()}@example.com`, passwordHash: "x" } });

    await postManualAdjustment({
      accountId: a.id,
      counterAccountId: b.id,
      direction: "debit",
      amount: 500,
      currencyId: currency.id,
      reason: "Correcting an opening balance typo",
      actorUserId: user.id,
      idempotencyKey: randomUUID(),
    });

    expect((await getAccountBalance(a.id)).toNumber()).toBe(500);
    expect((await getAccountBalance(b.id)).toNumber()).toBe(-500);
    const audit = await prisma.auditEvent.findFirst({ where: { action: "manual_ledger_adjustment", entityId: a.id } });
    expect(audit).toBeDefined();
    expect(audit!.reason).toBe("Correcting an opening balance typo");
  });
});
