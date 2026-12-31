/**
 * Part D of docs/06-fleek-order-flow.md: migrates existing Fleek-channel
 * orders onto the new stage engine. Infers `stage` from the old
 * status/qc/payment fields (the doc's own mapping, in priority order);
 * sets originalOrderValue/commissionPct/commissionAmountLocked from the
 * order's current lines (same computation acceptFleekOrder uses). Posts no
 * ledger entries — old orders are flagged `legacy = true` instead, so they
 * surface under Part C10's "needs attention" list with "Check this old
 * order" rather than being silently treated as fully caught up.
 *
 * Safe to run twice: only touches orders with originalOrderValue still null
 * and legacy still false — once backfilled, a second run finds nothing left
 * to do for that order.
 *
 * Usage: npx tsx scripts/backfill-order-stage.ts
 */
import { fileURLToPath } from "node:url";
import { prisma } from "../src/lib/prisma.js";
import { runInBranchContext } from "../src/lib/branchContext.js";
import { Decimal } from "../src/lib/money.js";
import { computeOrderCostSummary } from "../src/modules/sales/salesOrderService.js";
import { totalDispatchedForLine } from "../src/modules/sales/dispatchService.js";

export async function backfillBranch(branchId: string): Promise<Record<string, number>> {
  return runInBranchContext(branchId, async () => {
    const fleekChannels = await prisma.salesChannel.findMany({ where: { flowType: "fleek" } });
    const channelIds = fleekChannels.map((c) => c.id);
    const byStage: Record<string, number> = {};
    if (channelIds.length === 0) return byStage;

    const candidates = await prisma.salesOrder.findMany({
      where: { channelId: { in: channelIds }, originalOrderValue: null, legacy: false },
      include: { lines: true },
    });

    for (const order of candidates) {
      const channel = fleekChannels.find((c) => c.id === order.channelId)!;

      let totalDispatched = new Decimal(0);
      for (const line of order.lines) {
        totalDispatched = totalDispatched.plus(await totalDispatchedForLine(line.id));
      }

      let stage: string;
      if (order.fulfilmentStatus === "cancelled") {
        stage = "cancelled";
      } else if (order.fulfilmentStatus === "delivered" && order.paymentStatus === "paid") {
        stage = "delivered";
      } else if (order.paymentStatus === "paid" && totalDispatched.greaterThan(0)) {
        stage = "in_transit";
      } else if (order.qcStatus === "approved" && order.paymentStatus !== "paid") {
        stage = "awaiting_payout";
      } else if (totalDispatched.greaterThan(0)) {
        stage = "dispatched";
      } else {
        stage = "accepted";
      }

      const { subtotal: originalOrderValue } = computeOrderCostSummary(order);
      const proposedPct = order.commissionType === "percentage" ? order.commissionValue : null;
      const commissionPct = proposedPct ?? channel.defaultCommissionPct ?? new Decimal(0);
      const commissionAmountLocked = commissionPct.dividedBy(100).times(originalOrderValue);

      await prisma.salesOrder.update({
        where: { id: order.id },
        data: { stage, originalOrderValue, commissionPct, commissionAmountLocked, legacy: true },
      });

      byStage[stage] = (byStage[stage] ?? 0) + 1;
    }

    return byStage;
  });
}

async function main() {
  const branches = await prisma.branch.findMany({ where: { isActive: true } });
  const summary: Record<string, number> = {};

  for (const branch of branches) {
    const byStage = await backfillBranch(branch.id);
    for (const [stage, count] of Object.entries(byStage)) {
      summary[stage] = (summary[stage] ?? 0) + count;
    }
  }

  const total = Object.values(summary).reduce((a, b) => a + b, 0);
  console.log(`\nBackfilled ${total} legacy Fleek order(s). No ledger entries were posted — each is flagged legacy = true.`);
  for (const [stage, count] of Object.entries(summary)) {
    console.log(`  ${stage}: ${count}`);
  }
  if (total === 0) {
    console.log("  (nothing to do)");
  }
}

// Only auto-run when invoked directly (npx tsx scripts/backfill-order-stage.ts)
// — importing backfillBranch from a test must not also run main() against
// every branch and disconnect the shared prisma client.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main()
    .catch((err) => {
      console.error(err);
      process.exit(1);
    })
    .finally(() => prisma.$disconnect());
}
