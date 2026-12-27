-- docs/07-fleek-flow-fixes.md Fix 4: per-order, per-cost-layer tracking of
-- pieces coming back from Fleek (a QC rejection or a cancellation after
-- dispatch), replacing shared cross-order StockState draining by product.

-- CreateTable
CREATE TABLE "FleekReturnBatch" (
    "id" TEXT NOT NULL,
    "branchId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001',
    "orderId" TEXT NOT NULL,
    "orderLineId" TEXT NOT NULL,
    "costLayerId" TEXT NOT NULL,
    "qty" DECIMAL(18,4) NOT NULL,
    "receivedQty" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "source" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FleekReturnBatch_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FleekReturnBatch_branchId_idx" ON "FleekReturnBatch"("branchId");

-- CreateIndex
CREATE INDEX "FleekReturnBatch_orderId_orderLineId_idx" ON "FleekReturnBatch"("orderId", "orderLineId");

-- AddForeignKey
ALTER TABLE "FleekReturnBatch" ADD CONSTRAINT "FleekReturnBatch_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FleekReturnBatch" ADD CONSTRAINT "FleekReturnBatch_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "SalesOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FleekReturnBatch" ADD CONSTRAINT "FleekReturnBatch_orderLineId_fkey" FOREIGN KEY ("orderLineId") REFERENCES "SalesOrderLine"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FleekReturnBatch" ADD CONSTRAINT "FleekReturnBatch_costLayerId_fkey" FOREIGN KEY ("costLayerId") REFERENCES "CostLayer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Hardening: same convention as QcResultLine's own CHECK constraints.
ALTER TABLE "FleekReturnBatch"
  ADD CONSTRAINT "FleekReturnBatch_qty_nonneg" CHECK ("qty" >= 0),
  ADD CONSTRAINT "FleekReturnBatch_receivedQty_nonneg" CHECK ("receivedQty" >= 0),
  ADD CONSTRAINT "FleekReturnBatch_receivedQty_lte_qty" CHECK ("receivedQty" <= "qty");
