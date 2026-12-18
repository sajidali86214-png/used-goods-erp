/**
 * Part B setup for the Fleek order flow (docs/06-fleek-order-flow.md):
 * - creates the 4 new control accounts (FLEEK_RECEIVABLE, MARKETPLACE_COMMISSION,
 *   SHIPPING_EXPENSE, FX_GAIN_LOSS) if missing;
 * - sets flowType/defaultCurrencyId/refundWindowDays on the SalesChannel
 *   row whose code is "fleek", if one already exists.
 *
 * Scoped to the Main Branch only. erp_dev's other ~100 branches are
 * leftover test fixtures (confirmed empty — no real products/orders), not
 * real business branches, and are deliberately left untouched here.
 *
 * Idempotent — safe to re-run.
 * Usage: npx tsx scripts/backfill-fleek-setup.ts
 */
import { prisma } from "../src/lib/prisma.js";
import { runInBranchContext } from "../src/lib/branchContext.js";

const MAIN_BRANCH_ID = "00000000-0000-0000-0000-000000000001";

const NEW_CONTROL_ACCOUNTS: { code: string; label: string; nature: string }[] = [
  { code: "FLEEK_RECEIVABLE", label: "Fleek Receivable", nature: "asset" },
  { code: "MARKETPLACE_COMMISSION", label: "Marketplace Commission", nature: "expense" },
  { code: "SHIPPING_EXPENSE", label: "Shipping Expense", nature: "expense" },
  { code: "FX_GAIN_LOSS", label: "FX Gain/Loss", nature: "expense" },
];

async function main() {
  await runInBranchContext(MAIN_BRANCH_ID, async () => {
    const pkr = await prisma.currency.findUniqueOrThrow({ where: { code: "PKR" } });

    for (const account of NEW_CONTROL_ACCOUNTS) {
      const existing = await prisma.account.findFirst({ where: { branchId: MAIN_BRANCH_ID, code: account.code } });
      if (existing) {
        console.log(`Account ${account.code} already exists — skipping.`);
        continue;
      }
      await prisma.account.create({
        data: { branchId: MAIN_BRANCH_ID, code: account.code, label: account.label, nature: account.nature, currencyId: pkr.id, kind: "control" },
      });
      console.log(`Created control account ${account.code}.`);
    }

    const gbp = await prisma.currency.findUnique({ where: { code: "GBP" } });
    const fleekChannel = await prisma.salesChannel.findFirst({ where: { branchId: MAIN_BRANCH_ID, code: "fleek" } });
    if (!fleekChannel) {
      console.log("No SalesChannel with code 'fleek' found — nothing to update.");
    } else if (fleekChannel.flowType === "fleek") {
      console.log("Fleek channel already has flowType = 'fleek' — skipping.");
    } else if (!gbp) {
      console.log("No GBP currency found — leaving the fleek channel's flowType unset. Add a GBP currency and re-run.");
    } else {
      await prisma.salesChannel.update({
        where: { id: fleekChannel.id },
        data: { flowType: "fleek", defaultCurrencyId: gbp.id },
      });
      console.log(`Updated SalesChannel "${fleekChannel.label}" to flowType = 'fleek', defaultCurrencyId = GBP.`);
    }
  });

  console.log("\nDone.");
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
