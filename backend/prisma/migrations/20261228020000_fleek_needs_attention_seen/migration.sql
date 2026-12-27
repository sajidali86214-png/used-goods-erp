-- docs/07-fleek-flow-fixes.md Fix 6: "Seen" acknowledgement fields for the
-- two Needs-attention rules that don't resolve themselves (shipping over
-- estimate, a payout settlement difference).

-- AlterTable
ALTER TABLE "SalesOrder" ADD COLUMN "shippingReviewedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "FleekPayoutLine" ADD COLUMN "differenceSeenAt" TIMESTAMP(3);
