import { describe, it, expect, afterAll } from "vitest";
import { prisma } from "../src/lib/prisma.js";
import { seedSalesReferenceData, receiveSaleable } from "./salesHelpers.js";
import { createDraftOrder } from "../src/modules/sales/salesOrderService.js";
import { suggestAllocation, reserveStock } from "../src/modules/sales/reservationService.js";
import { pickFromReservation } from "../src/modules/sales/pickingService.js";
import { dispatchPickAllocation } from "../src/modules/sales/dispatchService.js";
import { postSaleDispatch, getAccountBalance } from "../src/modules/finance/ledgerService.js";

afterAll(async () => {
  await prisma.$disconnect();
});

async function dispatchLine(params: {
  channelId: string;
  customerId: string;
  currencyId: string;
  productId: string;
  quantity: number;
  unitPrice: number;
  discountType?: "percentage" | "fixed";
  discountValue?: number;
  commissionType?: "percentage" | "fixed";
  commissionValue?: number;
  shippingPerUnit?: number;
  actorUserId: string;
}) {
  const order = await createDraftOrder({
    channelId: params.channelId,
    customerId: params.customerId,
    currencyId: params.currencyId,
    commissionType: params.commissionType,
    commissionValue: params.commissionValue,
    shippingPerUnit: params.shippingPerUnit,
    actorUserId: params.actorUserId,
    actorHasPriceOverride: false,
    lines: [
      {
        productId: params.productId,
        quantity: params.quantity,
        unitPrice: params.unitPrice,
        discountType: params.discountType,
        discountValue: params.discountValue,
      },
    ],
  });
  const line = order.lines[0]!;
  const { candidates } = await suggestAllocation({ productId: params.productId, quantity: params.quantity });
  const candidate = candidates[0]!;
  await reserveStock({ orderLineId: line.id, costLayerId: candidate.costLayerId, gradeId: candidate.gradeId, binId: candidate.binId, quantity: params.quantity });
  const pick = await pickFromReservation({ orderLineId: line.id, costLayerId: candidate.costLayerId, gradeId: candidate.gradeId, binId: candidate.binId, quantity: params.quantity, pickerUserId: params.actorUserId });
  const { shipmentLine } = await dispatchPickAllocation({ pickAllocationId: pick.id, quantity: params.quantity, actorUserId: params.actorUserId });
  return { order, line, shipmentLine };
}

describe("docs/07-fleek-flow-fixes.md S4: postSaleDispatch records the discount, and (per the owner) commission and shipping too", () => {
  it("posts revenue net of a percentage line discount, not the raw unit price", async () => {
    const { bin, product, currency, gradeByCode, user, channel, customer } = await seedSalesReferenceData();
    const gradeA = gradeByCode.get("A")!;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: currency.id, gradeId: gradeA.id, unitPrice: 10, quantity: 5, actorUserId: user.id });

    const revenueAccount = await prisma.account.findFirstOrThrow({ where: { code: "SALES_REVENUE" } });
    const before = await getAccountBalance(revenueAccount.id);

    const { shipmentLine } = await dispatchLine({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      productId: product.id,
      quantity: 5,
      unitPrice: 100,
      discountType: "percentage",
      discountValue: 20, // net unit price = 80
      actorUserId: user.id,
    });
    await postSaleDispatch(shipmentLine.id, user.id);

    expect((await getAccountBalance(revenueAccount.id)).minus(before).toNumber()).toBe(400); // 5 * 80
  });

  it("posts a percentage commission as an expense against accounts payable", async () => {
    const { bin, product, currency, gradeByCode, user, channel, customer } = await seedSalesReferenceData();
    const gradeA = gradeByCode.get("A")!;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: currency.id, gradeId: gradeA.id, unitPrice: 10, quantity: 3, actorUserId: user.id });

    const commissionAccount = await prisma.account.findFirstOrThrow({ where: { code: "MARKETPLACE_COMMISSION" } });
    const payableAccount = await prisma.account.findFirstOrThrow({ where: { code: "ACCOUNTS_PAYABLE" } });
    const commissionBefore = await getAccountBalance(commissionAccount.id);
    const payableBefore = await getAccountBalance(payableAccount.id);

    const { shipmentLine } = await dispatchLine({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      productId: product.id,
      quantity: 3,
      unitPrice: 100,
      commissionType: "percentage",
      commissionValue: 10, // 10% of 300 = 30
      actorUserId: user.id,
    });
    await postSaleDispatch(shipmentLine.id, user.id);

    expect((await getAccountBalance(commissionAccount.id)).minus(commissionBefore).toNumber()).toBe(30);
    expect((await getAccountBalance(payableAccount.id)).minus(payableBefore).toNumber()).toBe(30);
  });

  it("prorates a fixed commission across partial dispatches of the same line", async () => {
    const { bin, product, currency, gradeByCode, user, channel, customer } = await seedSalesReferenceData();
    const gradeA = gradeByCode.get("A")!;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: currency.id, gradeId: gradeA.id, unitPrice: 10, quantity: 10, actorUserId: user.id });

    const commissionAccount = await prisma.account.findFirstOrThrow({ where: { code: "MARKETPLACE_COMMISSION" } });
    const before = await getAccountBalance(commissionAccount.id);

    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      commissionType: "fixed",
      commissionValue: 20, // flat £20 for 10 pieces -> £2/piece
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 10, unitPrice: 50 }],
    });
    const line = order.lines[0]!;
    const { candidates } = await suggestAllocation({ productId: product.id, quantity: 10 });
    const candidate = candidates[0]!;
    await reserveStock({ orderLineId: line.id, costLayerId: candidate.costLayerId, gradeId: candidate.gradeId, binId: candidate.binId, quantity: 10 });
    const pick = await pickFromReservation({ orderLineId: line.id, costLayerId: candidate.costLayerId, gradeId: candidate.gradeId, binId: candidate.binId, quantity: 10, pickerUserId: user.id });

    const first = await dispatchPickAllocation({ pickAllocationId: pick.id, quantity: 4, actorUserId: user.id });
    await postSaleDispatch(first.shipmentLine.id, user.id);
    expect((await getAccountBalance(commissionAccount.id)).minus(before).toNumber()).toBe(8); // 4 * £2

    const second = await dispatchPickAllocation({ pickAllocationId: pick.id, quantity: 6, actorUserId: user.id });
    await postSaleDispatch(second.shipmentLine.id, user.id);
    expect((await getAccountBalance(commissionAccount.id)).minus(before).toNumber()).toBe(20); // full £20 once fully dispatched
  });

  it("posts shipping as an expense against accounts payable", async () => {
    const { bin, product, currency, gradeByCode, user, channel, customer } = await seedSalesReferenceData();
    const gradeA = gradeByCode.get("A")!;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: currency.id, gradeId: gradeA.id, unitPrice: 10, quantity: 2, actorUserId: user.id });

    const shippingAccount = await prisma.account.findFirstOrThrow({ where: { code: "SHIPPING_EXPENSE" } });
    const payableAccount = await prisma.account.findFirstOrThrow({ where: { code: "ACCOUNTS_PAYABLE" } });
    const shippingBefore = await getAccountBalance(shippingAccount.id);
    const payableBefore = await getAccountBalance(payableAccount.id);

    const { shipmentLine } = await dispatchLine({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      productId: product.id,
      quantity: 2,
      unitPrice: 50,
      shippingPerUnit: 5,
      actorUserId: user.id,
    });
    await postSaleDispatch(shipmentLine.id, user.id);

    expect((await getAccountBalance(shippingAccount.id)).minus(shippingBefore).toNumber()).toBe(10);
    expect((await getAccountBalance(payableAccount.id)).minus(payableBefore).toNumber()).toBe(10);
  });
});
