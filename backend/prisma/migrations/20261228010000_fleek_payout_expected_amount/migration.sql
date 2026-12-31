-- docs/07-fleek-flow-fixes.md Fix 5: check payout amounts against what's
-- actually owed, and store the cancellation fee on the order directly
-- instead of parsing it back out of an audit event.

-- AlterTable
ALTER TABLE "SalesOrder" ADD COLUMN "cancellationFeeGbp" DECIMAL(18,4);

-- AlterTable
ALTER TABLE "FleekPayoutLine" ADD COLUMN "expectedAmountGbp" DECIMAL(18,4),
ADD COLUMN "differenceGbp" DECIMAL(18,4),
ADD COLUMN "differenceReason" TEXT;
