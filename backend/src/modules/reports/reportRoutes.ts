import type { FastifyInstance } from "fastify";
import { requirePermission } from "../../middleware/rbac.js";
import {
  getStockSummary,
  getInventoryValuation,
  getInventoryValueByCategory,
  getInventoryOverview,
  getPendingReceipts,
  getPaidButUnreceivedPurchases,
  getUnfulfilledOrders,
  getFulfilmentSummary,
  getPendingReturns,
  getPendingRefunds,
  getFinancialSummary,
  getSalesMarginSummary,
  getStockAging,
  getSupplierBalances,
  getSupplierStatement,
  getCustomerBalances,
  getCustomerStatement,
  getStockLevelsByProduct,
  getProductStockDetail,
} from "./reportService.js";
import {
  getConsolidatedInventoryValuation,
  getConsolidatedFinancialSummary,
  getConsolidatedSupplierBalances,
} from "./consolidatedReportService.js";

export async function reportRoutes(app: FastifyInstance) {
  // Operational dashboard — broadly available to operational roles.
  app.get("/reports/stock-summary", { preHandler: requirePermission("stock.count") }, async () => getStockSummary());
  app.get(
    "/reports/pending-receipts",
    { preHandler: requirePermission("stock.receive") },
    async () => getPendingReceipts(),
  );
  app.get(
    "/reports/paid-but-unreceived-purchases",
    { preHandler: requirePermission("stock.receive") },
    async () => getPaidButUnreceivedPurchases(),
  );
  app.get("/reports/unfulfilled-orders", { preHandler: requirePermission("order.pick") }, async () =>
    getUnfulfilledOrders(),
  );
  app.get("/reports/fulfilment-summary", { preHandler: requirePermission("order.pick") }, async () =>
    getFulfilmentSummary(),
  );
  app.get("/reports/pending-returns", { preHandler: requirePermission("return.process") }, async () =>
    getPendingReturns(),
  );
  app.get("/reports/pending-refunds", { preHandler: requirePermission("refund.create") }, async () =>
    getPendingRefunds(),
  );
  app.get("/reports/stock-aging", { preHandler: requirePermission("stock.count") }, async () => getStockAging());
  app.get(
    "/reports/stock-by-product",
    { preHandler: requirePermission("stock.count") },
    async () => getStockLevelsByProduct(),
  );
  app.get(
    "/reports/inventory-overview",
    { preHandler: requirePermission("stock.count") },
    async (request) => {
      const { categoryId, brandId, gradeId, lotId, search, stockStatus } = request.query as {
        categoryId?: string;
        brandId?: string;
        gradeId?: string;
        lotId?: string;
        search?: string;
        stockStatus?: "available" | "awaiting_inspection" | "reserved";
      };
      return getInventoryOverview({
        categoryId,
        brandId,
        gradeId,
        lotId,
        search,
        stockStatus,
        includeCost: request.authUser!.permissions.has("cost.view"),
      });
    },
  );
  app.get(
    "/reports/stock-by-product/:id",
    { preHandler: requirePermission("stock.count") },
    async (request) => {
      const { id } = request.params as { id: string };
      return getProductStockDetail(id);
    },
  );

  // Financial dashboard — cost/profit-gated, never visible to a picker.
  app.get(
    "/reports/inventory-valuation",
    { preHandler: requirePermission("cost.view") },
    async (request, reply) => {
      if ((request.query as { consolidated?: string }).consolidated === "true") {
        if (!request.authUser!.permissions.has("reports.consolidated.view")) {
          return reply.code(403).send({ error: "forbidden", required: "reports.consolidated.view" });
        }
        return getConsolidatedInventoryValuation();
      }
      return getInventoryValuation();
    },
  );
  app.get(
    "/reports/inventory-by-category",
    { preHandler: requirePermission("cost.view") },
    async () => getInventoryValueByCategory(),
  );
  app.get(
    "/reports/financial-summary",
    { preHandler: requirePermission("profit.view") },
    async (request, reply) => {
      const { from, to, consolidated } = request.query as { from?: string; to?: string; consolidated?: string };
      const params = { from: from ? new Date(from) : undefined, to: to ? new Date(to) : undefined };
      if (consolidated === "true") {
        if (!request.authUser!.permissions.has("reports.consolidated.view")) {
          return reply.code(403).send({ error: "forbidden", required: "reports.consolidated.view" });
        }
        return getConsolidatedFinancialSummary(params);
      }
      return getFinancialSummary(params);
    },
  );
  app.get(
    "/reports/sales-margin-summary",
    { preHandler: requirePermission("profit.view") },
    async (request) => {
      const { from, to } = request.query as { from?: string; to?: string };
      return getSalesMarginSummary({ from: from ? new Date(from) : undefined, to: to ? new Date(to) : undefined });
    },
  );
  app.get(
    "/reports/supplier-balances",
    { preHandler: requirePermission("supplier.payment_details.view") },
    async (request, reply) => {
      if ((request.query as { consolidated?: string }).consolidated === "true") {
        if (!request.authUser!.permissions.has("reports.consolidated.view")) {
          return reply.code(403).send({ error: "forbidden", required: "reports.consolidated.view" });
        }
        return getConsolidatedSupplierBalances();
      }
      return getSupplierBalances();
    },
  );
  app.get(
    "/reports/suppliers/:id/statement",
    { preHandler: requirePermission("supplier.payment_details.view") },
    async (request) => {
      const { id } = request.params as { id: string };
      return getSupplierStatement(id);
    },
  );
  app.get(
    "/reports/customer-balances",
    { preHandler: requirePermission("profit.view") },
    async () => getCustomerBalances(),
  );
  app.get(
    "/reports/customers/:id/statement",
    { preHandler: requirePermission("profit.view") },
    async (request) => {
      const { id } = request.params as { id: string };
      return getCustomerStatement(id);
    },
  );
}
