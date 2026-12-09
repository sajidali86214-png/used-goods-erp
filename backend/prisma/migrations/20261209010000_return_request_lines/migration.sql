-- Sale Order redesign Phase 1: tracks a customer's stated return claim
-- ("they say they're returning 5 of this line") separately from the
-- physical receipt (ReturnLine), so "requested vs. received vs. still
-- pending" can be shown.

CREATE TABLE "ReturnRequestLine" (
    "id" TEXT NOT NULL,
    "branchId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001',
    "returnRequestId" TEXT NOT NULL,
    "orderLineId" TEXT NOT NULL,
    "requestedQuantity" DECIMAL(18,4) NOT NULL,
    "reason" TEXT NOT NULL,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ReturnRequestLine_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ReturnRequestLine_branchId_idx" ON "ReturnRequestLine"("branchId");

ALTER TABLE "ReturnRequestLine" ADD CONSTRAINT "ReturnRequestLine_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ReturnRequestLine" ADD CONSTRAINT "ReturnRequestLine_returnRequestId_fkey" FOREIGN KEY ("returnRequestId") REFERENCES "ReturnRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ReturnRequestLine" ADD CONSTRAINT "ReturnRequestLine_orderLineId_fkey" FOREIGN KEY ("orderLineId") REFERENCES "SalesOrderLine"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ReturnLine" ADD COLUMN "returnRequestLineId" TEXT;
ALTER TABLE "ReturnLine" ADD CONSTRAINT "ReturnLine_returnRequestLineId_fkey" FOREIGN KEY ("returnRequestLineId") REFERENCES "ReturnRequestLine"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
