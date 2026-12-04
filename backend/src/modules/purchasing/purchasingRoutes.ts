import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requirePermission } from "../../middleware/rbac.js";
import {
  createPurchaseOrder,
  approvePurchaseOrder,
  recordSupplierAdvance,
  recordSupplierCredit,
  getPurchaseOrderStatus,
  matchInvoiceToAdvance,
  updatePurchaseOrder,
  updatePurchaseOrderLine,
  amendPurchaseOrderLine,
  getPurchaseOrderAmendments,
} from "./purchaseOrderService.js";
import { createGRN } from "./grnService.js";
import { reverseGrnLineReceipt } from "./grnCorrectionService.js";
import { renderPurchaseOrderPdf } from "./poDocumentService.js";
import { postSupplierAdvance, postSupplierCredit, postSupplierPayment } from "../finance/ledgerService.js";
import {
  createSupplierInvoice,
  createSupplierInvoiceFromGrn,
  approveSupplierInvoice,
  disputeSupplierInvoice,
  recordSupplierInvoicePayment,
  getUninvoicedGrnLines,
} from "./supplierInvoiceService.js";
import { deleteGRN, deletePurchaseOrder, deleteSupplierInvoice } from "../admin/deletionService.js";
import { mediaUrl } from "../media/storage.js";

/** receiptMediaAssetId is a plain reference (no Prisma relation), so attaching a viewable URL needs its own batch lookup rather than an `include`. */
async function attachPaymentReceiptUrls<T extends { payments: { receiptMediaAssetId: string | null }[] }>(invoices: T[]): Promise<T[]> {
  const ids = [...new Set(invoices.flatMap((i) => i.payments.map((p) => p.receiptMediaAssetId)).filter((id): id is string => !!id))];
  if (ids.length === 0) return invoices;
  const assets = await prisma.mediaAsset.findMany({ where: { id: { in: ids } } });
  const urlById = new Map(assets.map((a) => [a.id, mediaUrl(a.storageKey)]));
  return invoices.map((i) => ({
    ...i,
    payments: i.payments.map((p) => ({ ...p, receiptUrl: p.receiptMediaAssetId ? (urlById.get(p.receiptMediaAssetId) ?? null) : null })),
  }));
}
import { prisma } from "../../lib/prisma.js";

const createPOSchema = z.object({
  supplierId: z.string().uuid(),
  currencyId: z.string().uuid(),
  expectedReceiptDate: z.coerce.date().optional(),
  terms: z.string().optional(),
  notes: z.string().optional(),
  lines: z
    .array(
      z.object({
        productId: z.string().uuid(),
        gradeId: z.string().uuid().optional(),
        orderedQty: z.number().positive(),
        unitPrice: z.number().nonnegative(),
        discount: z.number().nonnegative().optional(),
        additionalCosts: z.number().nonnegative().optional(),
      }),
    )
    .min(1),
});

const advanceSchema = z.object({
  supplierId: z.string().uuid(),
  poId: z.string().uuid().optional(),
  currencyId: z.string().uuid(),
  amount: z.number().positive(),
  paidAt: z.coerce.date(),
  paymentMethodAccountId: z.string().min(1),
  reference: z.string().optional(),
});

const supplierCreditSchema = z.object({
  supplierId: z.string().uuid(),
  poId: z.string().uuid().optional(),
  currencyId: z.string().uuid(),
  amount: z.number().positive(),
  receivedAt: z.coerce.date(),
  receivingAccountId: z.string().uuid(),
  reason: z.string().min(1),
});

const createGRNSchema = z.object({
  supplierId: z.string().uuid(),
  receiptDate: z.coerce.date(),
  deliveryReference: z.string().optional(),
  notes: z.string().optional(),
  lines: z
    .array(
      z.object({
        poLineId: z.string().uuid().optional(),
        productId: z.string().uuid(),
        gradeId: z.string().uuid().optional(),
        receivedQty: z.number().positive(),
        rejectedQty: z.number().nonnegative().optional(),
        inspectionNotes: z.string().optional(),
      }),
    )
    .min(1),
});

const matchInvoiceSchema = z.object({
  invoiceId: z.string().uuid(),
  matchedAmount: z.number().positive(),
});

const updatePOSchema = z.object({
  expectedReceiptDate: z.coerce.date().optional(),
  terms: z.string().optional(),
  notes: z.string().optional(),
});

const updatePOLineSchema = z.object({
  productId: z.string().uuid().optional(),
  gradeId: z.string().uuid().nullable().optional(),
  orderedQty: z.number().positive().optional(),
  unitPrice: z.number().nonnegative().optional(),
  discount: z.number().nonnegative().optional(),
  additionalCosts: z.number().nonnegative().optional(),
});

const amendPOLineSchema = z.object({
  orderedQty: z.number().positive().optional(),
  unitPrice: z.number().nonnegative().optional(),
  reason: z.string().min(1),
});

const reverseGrnLineSchema = z.object({
  reason: z.string().min(1),
});

const createInvoiceSchema = z.object({
  supplierId: z.string().uuid(),
  poId: z.string().uuid().optional(),
  currencyId: z.string().uuid(),
  invoiceDate: z.coerce.date(),
  dueDate: z.coerce.date().optional(),
  lines: z
    .array(
      z.object({
        grnLineId: z.string().uuid(),
        quantity: z.number().positive(),
        unitPrice: z.number().nonnegative(),
      }),
    )
    .min(1),
});

const disputeInvoiceSchema = z.object({
  reason: z.string().min(1),
});

const createInvoiceFromGrnSchema = z.object({
  invoiceDate: z.coerce.date().optional(),
  dueDate: z.coerce.date().optional(),
});

const payInvoiceSchema = z.object({
  amount: z.number().positive(),
  paidAt: z.coerce.date(),
  paymentMethodAccountId: z.string().min(1),
  reference: z.string().optional(),
  receiptMediaAssetId: z.string().optional(),
});

export async function purchasingRoutes(app: FastifyInstance) {
  app.get(
    "/purchasing/orders",
    { preHandler: requirePermission("stock.receive") },
    async () =>
      prisma.purchaseOrder.findMany({
        include: { supplier: true, lines: { include: { grade: true } } },
        orderBy: { createdAt: "desc" },
        take: 200,
      }),
  );

  app.get(
    "/purchasing/orders/:id",
    { preHandler: requirePermission("stock.receive") },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const po = await prisma.purchaseOrder.findUnique({
        where: { id },
        include: { supplier: true, lines: { include: { product: true, grade: true } } },
      });
      if (!po) return reply.code(404).send({ error: "not_found" });
      return po;
    },
  );

  app.get(
    "/purchasing/grns",
    { preHandler: requirePermission("stock.receive") },
    async () => prisma.gRN.findMany({ include: { supplier: true, lines: true }, orderBy: { createdAt: "desc" }, take: 200 }),
  );

  app.get(
    "/purchasing/grns/:id",
    { preHandler: requirePermission("stock.receive") },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const grn = await prisma.gRN.findUnique({
        where: { id },
        include: {
          supplier: true,
          lines: {
            include: {
              product: true,
              grade: true,
              poLine: { include: { po: true } },
              lots: { include: { costLayers: { include: { grade: true }, where: { quantityRemaining: { gt: 0 } } } } },
              invoiceLines: { select: { id: true } },
            },
          },
        },
      });
      if (!grn) return reply.code(404).send({ error: "not_found" });
      return grn;
    },
  );

  app.post(
    "/purchasing/orders",
    { preHandler: requirePermission("stock.receive") },
    async (request, reply) => {
      const body = createPOSchema.parse(request.body);
      const po = await createPurchaseOrder(body);
      return reply.code(201).send(po);
    },
  );

  app.get(
    "/purchasing/orders/:id/pdf",
    { preHandler: requirePermission("stock.receive") },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const po = await prisma.purchaseOrder.findUnique({ where: { id } });
      if (!po) return reply.code(404).send({ error: "not_found" });
      const pdf = await renderPurchaseOrderPdf(id);
      return reply
        .header("Content-Type", "application/pdf")
        .header("Content-Disposition", `attachment; filename="${po.poNumber}.pdf"`)
        .send(pdf);
    },
  );

  app.post(
    "/purchasing/orders/:id/approve",
    { preHandler: requirePermission("stock.receive") },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const po = await approvePurchaseOrder(id);
      return reply.send(po);
    },
  );

  app.get(
    "/purchasing/orders/:id/status",
    { preHandler: requirePermission("stock.receive") },
    async (request) => {
      const { id } = request.params as { id: string };
      return getPurchaseOrderStatus(id);
    },
  );

  app.patch(
    "/purchasing/orders/:id",
    { preHandler: requirePermission("stock.receive") },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = updatePOSchema.parse(request.body);
      try {
        return await updatePurchaseOrder(id, body);
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : "could_not_update" });
      }
    },
  );

  app.patch(
    "/purchasing/orders/:poId/lines/:lineId",
    { preHandler: requirePermission("stock.receive") },
    async (request, reply) => {
      const { lineId } = request.params as { poId: string; lineId: string };
      const body = updatePOLineSchema.parse(request.body);
      try {
        return await updatePurchaseOrderLine(lineId, body);
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : "could_not_update" });
      }
    },
  );

  app.post(
    "/purchasing/orders/:poId/lines/:lineId/amend",
    { preHandler: requirePermission("stock.receive") },
    async (request, reply) => {
      const { lineId } = request.params as { poId: string; lineId: string };
      const body = amendPOLineSchema.parse(request.body);
      const line = await amendPurchaseOrderLine({ lineId, ...body, actorUserId: request.authUser!.id });
      return reply.send(line);
    },
  );

  app.get(
    "/purchasing/orders/:id/amendments",
    { preHandler: requirePermission("stock.receive") },
    async (request) => {
      const { id } = request.params as { id: string };
      return getPurchaseOrderAmendments(id);
    },
  );

  app.post(
    "/purchasing/advances",
    { preHandler: requirePermission("finance.payment") },
    async (request, reply) => {
      const body = advanceSchema.parse(request.body);
      const advance = await recordSupplierAdvance(body);
      // Post to the ledger in the same request — the frontend previously
      // chained two separate calls (create, then post) with nothing to
      // detect or retry a failure between them, so an advance could exist
      // unposted with no account impact. Same bug class as the sales-
      // dispatch gap fixed earlier this session, fixed the same way.
      await postSupplierAdvance(advance.id, request.authUser!.id);
      return reply.code(201).send(advance);
    },
  );

  app.post(
    "/purchasing/credits",
    { preHandler: requirePermission("finance.payment") },
    async (request, reply) => {
      const body = supplierCreditSchema.parse(request.body);
      const credit = await recordSupplierCredit(body);
      await postSupplierCredit(credit.id, request.authUser!.id);
      return reply.code(201).send(credit);
    },
  );

  app.post(
    "/purchasing/invoices/match",
    { preHandler: requirePermission("finance.payment") },
    async (request, reply) => {
      const body = matchInvoiceSchema.parse(request.body);
      const invoice = await matchInvoiceToAdvance(body);
      return reply.send(invoice);
    },
  );

  app.post(
    "/purchasing/grns",
    { preHandler: requirePermission("stock.receive") },
    async (request, reply) => {
      const body = createGRNSchema.parse(request.body);
      const grn = await createGRN({ ...body, receivingUserId: request.authUser!.id });
      return reply.code(201).send(grn);
    },
  );

  app.delete(
    "/purchasing/grns/:id",
    { preHandler: requirePermission("record.delete") },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        await deleteGRN(id);
        return reply.code(204).send();
      } catch (err) {
        return reply.code(409).send({ error: err instanceof Error ? err.message : "could_not_delete" });
      }
    },
  );

  app.delete(
    "/purchasing/orders/:id",
    { preHandler: requirePermission("record.delete") },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        await deletePurchaseOrder(id);
        return reply.code(204).send();
      } catch (err) {
        return reply.code(409).send({ error: err instanceof Error ? err.message : "could_not_delete" });
      }
    },
  );

  app.delete(
    "/purchasing/invoices/:id",
    { preHandler: requirePermission("record.delete") },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        await deleteSupplierInvoice(id);
        return reply.code(204).send();
      } catch (err) {
        return reply.code(409).send({ error: err instanceof Error ? err.message : "could_not_delete" });
      }
    },
  );

  app.post(
    "/purchasing/grns/:id/create-invoice",
    { preHandler: requirePermission("finance.payment") },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = createInvoiceFromGrnSchema.parse(request.body);
      try {
        const invoice = await createSupplierInvoiceFromGrn({ grnId: id, ...body, actorUserId: request.authUser!.id });
        return reply.code(201).send(invoice);
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : "could_not_create_invoice" });
      }
    },
  );

  app.post(
    "/purchasing/grn-lines/:id/reverse",
    { preHandler: requirePermission("stock.receive") },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = reverseGrnLineSchema.parse(request.body);
      try {
        const line = await reverseGrnLineReceipt({ grnLineId: id, reason: body.reason, actorUserId: request.authUser!.id });
        return reply.send(line);
      } catch (err) {
        return reply.code(409).send({ error: err instanceof Error ? err.message : "could_not_reverse" });
      }
    },
  );

  app.get(
    "/purchasing/invoices",
    { preHandler: requirePermission("finance.payment") },
    async () => {
      const invoices = await prisma.supplierInvoice.findMany({
        include: { supplier: true, po: true, lines: true, payments: true },
        orderBy: { invoiceDate: "desc" },
        take: 200,
      });
      return attachPaymentReceiptUrls(invoices);
    },
  );

  app.get(
    "/purchasing/invoices/:id",
    { preHandler: requirePermission("finance.payment") },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const invoice = await prisma.supplierInvoice.findUnique({
        where: { id },
        include: {
          supplier: true,
          po: true,
          lines: { include: { grnLine: { include: { product: true, grade: true, poLine: true } } } },
          payments: { orderBy: { paidAt: "desc" } },
        },
      });
      if (!invoice) return reply.code(404).send({ error: "not_found" });
      const [withUrls] = await attachPaymentReceiptUrls([invoice]);
      return withUrls;
    },
  );

  app.post(
    "/purchasing/invoices",
    { preHandler: requirePermission("finance.payment") },
    async (request, reply) => {
      const body = createInvoiceSchema.parse(request.body);
      try {
        const invoice = await createSupplierInvoice({ ...body, actorUserId: request.authUser!.id });
        return reply.code(201).send(invoice);
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : "could_not_create_invoice" });
      }
    },
  );

  app.post(
    "/purchasing/invoices/:id/approve",
    { preHandler: requirePermission("invoice.approve") },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        const invoice = await approveSupplierInvoice(id, request.authUser!.id);
        return reply.send(invoice);
      } catch (err) {
        return reply.code(409).send({ error: err instanceof Error ? err.message : "could_not_approve" });
      }
    },
  );

  app.post(
    "/purchasing/invoices/:id/dispute",
    { preHandler: requirePermission("finance.payment") },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = disputeInvoiceSchema.parse(request.body);
      const invoice = await disputeSupplierInvoice(id, body.reason, request.authUser!.id);
      return reply.send(invoice);
    },
  );

  app.post(
    "/purchasing/invoices/:id/pay",
    { preHandler: requirePermission("finance.payment") },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = payInvoiceSchema.parse(request.body);
      try {
        const payment = await recordSupplierInvoicePayment({ invoiceId: id, ...body });
        await postSupplierPayment(payment.id, request.authUser!.id);
        return reply.code(201).send(payment);
      } catch (err) {
        return reply.code(409).send({ error: err instanceof Error ? err.message : "could_not_pay_invoice" });
      }
    },
  );

  app.get(
    "/purchasing/orders/:id/uninvoiced-grn-lines",
    { preHandler: requirePermission("finance.payment") },
    async (request) => {
      const { id } = request.params as { id: string };
      return getUninvoicedGrnLines(id);
    },
  );
}
