/**
 * docs/07-fleek-flow-fixes.md Fix 7: fills `SalesOrder.stage` for every
 * non-Fleek order (Part D's own backfill only ever touched Fleek-channel
 * orders) so the order list can filter/paginate by `stage` in the database
 * instead of re-deriving every order's tab on every page view.
 *
 * Safe to run twice: recomputeOrderStage only writes when the derived tab
 * differs from what's already stored, so a second run is a no-op.
 *
 * Usage: npx tsx scripts/backfill-simple-order-stage.ts
 */
import { fileURLToPath } from "node:url";
import { prisma } from "../src/lib/prisma.js";
import { runInBranchContext } from "../src/lib/branchContext.js";
import { recomputeOrderStage } from "../src/modules/sales/salesOrderService.js";

export async function backfillBranch(branchId: string): Promise<number> {
  return runInBranchContext(branchId, async () => {
    const fleekChannelIds = (await prisma.salesChannel.findMany({ where: { flowType: "fleek" } })).map((c) => c.id);
    const orders = await prisma.salesOrder.findMany({
      where: { channelId: { notIn: fleekChannelIds } },
      select: { id: true },
    });
    for (const order of orders) {
      await recomputeOrderStage(order.id);
    }
    return orders.length;
  });
}

async function main() {
  const branches = await prisma.branch.findMany({ where: { isActive: true } });
  let total = 0;
  for (const branch of branches) {
    total += await backfillBranch(branch.id);
  }
  console.log(`Checked ${total} non-Fleek order(s); each now has its stage set from its real transaction history.`);
}

// Only auto-run when invoked directly — importing backfillBranch from a
// test must not also run main() against every branch.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main()
    .catch((err) => {
      console.error(err);
      process.exit(1);
    })
    .finally(() => prisma.$disconnect());
}
