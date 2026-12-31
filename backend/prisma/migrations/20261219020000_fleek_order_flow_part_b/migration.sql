-- Fleek order flow Part B (docs/06-fleek-order-flow.md): the data model
-- changes needed by the stage engine (Part C), payouts, and QC lines.
-- Purely additive — every existing status field and pop-up amount column
-- stays in place for history; the new flow just stops writing to them.

-- AlterTable
ALTER TABLE "LedgerEntry" ADD COLUMN     "exchangeRate" DECIMAL(18,6),
ADD COLUMN     "foreignAmount" DECIMAL(18,4),
ADD COLUMN     "foreignCurrencyId" TEXT;

-- AlterTable
ALTER TABLE "Refund" ADD COLUMN     "settledBy" TEXT NOT NULL DEFAULT 'bank';

-- AlterTable
ALTER TABLE "SalesChannel" ADD COLUMN     "defaultCurrencyId" TEXT,
ADD COLUMN     "flowType" TEXT NOT NULL DEFAULT 'simple',
ADD COLUMN     "refundWindowDays" INTEGER NOT NULL DEFAULT 30;

-- AlterTable
ALTER TABLE "SalesOrder" ADD COLUMN     "actualShipping" DECIMAL(18,4),
ADD COLUMN     "bundleType" TEXT,
ADD COLUMN     "closedAt" TIMESTAMP(3),
ADD COLUMN     "commissionAmountLocked" DECIMAL(18,4),
ADD COLUMN     "commissionPct" DECIMAL(6,3),
ADD COLUMN     "deliveredAt" TIMESTAMP(3),
ADD COLUMN     "estimatedShipping" DECIMAL(18,4),
ADD COLUMN     "legacy" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "originalOrderValue" DECIMAL(18,4),
ADD COLUMN     "qcAt" TIMESTAMP(3),
ADD COLUMN     "qcResult" TEXT,
ADD COLUMN     "stage" TEXT NOT NULL DEFAULT 'accepted';

-- CreateTable
CREATE TABLE "QcResultLine" (
    "id" TEXT NOT NULL,
    "branchId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001',
    "orderId" TEXT NOT NULL,
    "orderLineId" TEXT NOT NULL,
    "dispatchedQty" DECIMAL(18,4) NOT NULL,
    "keptQty" DECIMAL(18,4) NOT NULL,
    "rejectedQty" DECIMAL(18,4) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "QcResultLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FleekPayout" (
    "id" TEXT NOT NULL,
    "branchId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001',
    "payoutDate" TIMESTAMP(3) NOT NULL,
    "amountGbp" DECIMAL(18,4) NOT NULL,
    "receivingAccountId" TEXT NOT NULL,
    "exchangeRateSnapshotId" TEXT NOT NULL,
    "reference" TEXT,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FleekPayout_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FleekPayoutLine" (
    "id" TEXT NOT NULL,
    "branchId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001',
    "payoutId" TEXT NOT NULL,
    "orderId" TEXT,
    "type" TEXT NOT NULL,
    "amountGbp" DECIMAL(18,4) NOT NULL,

    CONSTRAINT "FleekPayoutLine_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "QcResultLine_branchId_idx" ON "QcResultLine"("branchId");

-- CreateIndex
CREATE INDEX "FleekPayout_branchId_idx" ON "FleekPayout"("branchId");

-- CreateIndex
CREATE INDEX "FleekPayoutLine_branchId_idx" ON "FleekPayoutLine"("branchId");

-- AddForeignKey
ALTER TABLE "QcResultLine" ADD CONSTRAINT "QcResultLine_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QcResultLine" ADD CONSTRAINT "QcResultLine_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "SalesOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QcResultLine" ADD CONSTRAINT "QcResultLine_orderLineId_fkey" FOREIGN KEY ("orderLineId") REFERENCES "SalesOrderLine"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FleekPayout" ADD CONSTRAINT "FleekPayout_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FleekPayoutLine" ADD CONSTRAINT "FleekPayoutLine_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FleekPayoutLine" ADD CONSTRAINT "FleekPayoutLine_payoutId_fkey" FOREIGN KEY ("payoutId") REFERENCES "FleekPayout"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FleekPayoutLine" ADD CONSTRAINT "FleekPayoutLine_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "SalesOrder"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Hardening: same convention as 20261102001714_check_constraints — DB-level
-- CHECK constraints as a second line of defense behind the service-layer
-- checks in fleekFlowService.ts (Part C3's keptQty + rejectedQty split).
ALTER TABLE "QcResultLine"
  ADD CONSTRAINT "QcResultLine_dispatchedQty_nonneg" CHECK ("dispatchedQty" >= 0),
  ADD CONSTRAINT "QcResultLine_keptQty_nonneg" CHECK ("keptQty" >= 0),
  ADD CONSTRAINT "QcResultLine_rejectedQty_nonneg" CHECK ("rejectedQty" >= 0),
  ADD CONSTRAINT "QcResultLine_kept_plus_rejected_eq_dispatched" CHECK ("keptQty" + "rejectedQty" = "dispatchedQty");
