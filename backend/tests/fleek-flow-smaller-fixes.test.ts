import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import argon2 from "argon2";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";
import { prisma } from "../src/lib/prisma.js";
import { receiveSaleable, seedSalesReferenceData } from "./salesHelpers.js";
import { createDraftOrder, confirmOrder } from "../src/modules/sales/salesOrderService.js";
import { lockExchangeRate } from "../src/modules/finance/currencyService.js";
import { acceptFleekOrder, dispatchFleekOrder, recordQcResult, recordFleekPayout, recordPostDeliveryRefund, markDelivered } from "../src/modules/sales/fleekFlowService.js";

let app: FastifyInstance;
let token: string;

beforeAll(async () => {
  app = await buildServer();
  await app.ready();

  const managerRole = await prisma.role.findUniqueOrThrow({ where: { code: "manager" } });
  const email = `manager.fleek-smaller-fixes-test-${randomUUID()}@example.com`;
  const manager = await prisma.user.create({
    data: { name: "Fleek Smaller Fixes Test Manager", email, passwordHash: await argon2.hash("manager-test-pass") },
  });
  await prisma.userRole.create({ data: { userId: manager.id, roleId: managerRole.id } });
  token = (await app.inject({ method: "POST", url: "/auth/login", payload: { email, password: "manager-test-pass" } })).json().token;
});

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

async function gbpCurrency() {
  return prisma.currency.upsert({ where: { code: "GBP" }, update: {}, create: { code: "GBP", symbol: "£" } });
}

async function fleekChannel(defaultCommissionPct = 10) {
  const existing = await prisma.salesChannel.findFirst({ where: { code: "fleek-smaller-fixes" } });
  if (existing) return existing;
  return prisma.salesChannel.create({
    data: { code: "fleek-smaller-fixes", label: "Fleek (test)", flowType: "fleek", refundWindowDays: 30, defaultCommissionPct },
  });
}

describe("docs/07-fleek-flow-fixes.md Smaller fixes", () => {
  it("S2: creating a Fleek order over the API requires an externalOrderId, but a non-Fleek order doesn't", async () => {
    const { customer } = await seedSalesReferenceData();
    const channel = await fleekChannel();
    const gbp = await gbpCurrency();
    const category = await prisma.category.create({ data: { name: `Cat-${Date.now()}` } });
    const product = await prisma.product.create({ data: { skuCode: `SKU-${Date.now()}`, name: "P", categoryId: category.id } });

    const missingId = await app.inject({
      method: "POST",
      url: "/sales/orders",
      headers: { authorization: `Bearer ${token}` },
      payload: { channelId: channel.id, customerId: customer.id, currencyId: gbp.id, lines: [{ productId: product.id, quantity: 1, unitPrice: 20 }] },
    });
    expect(missingId.statusCode).toBe(400);

    const withId = await app.inject({
      method: "POST",
      url: "/sales/orders",
      headers: { authorization: `Bearer ${token}` },
      payload: {
        channelId: channel.id,
        externalOrderId: `FLEEK-${randomUUID()}`,
        customerId: customer.id,
        currencyId: gbp.id,
        lines: [{ productId: product.id, quantity: 1, unitPrice: 20 }],
      },
    });
    expect(withId.statusCode).toBe(201);

    const { channel: simpleChannel, product: simpleProduct, currency: pkr } = await seedSalesReferenceData();
    const noId = await app.inject({
      method: "POST",
      url: "/sales/orders",
      headers: { authorization: `Bearer ${token}` },
      payload: { channelId: simpleChannel.id, customerId: customer.id, currencyId: pkr.id, lines: [{ productId: simpleProduct.id, quantity: 1, unitPrice: 20 }] },
    });
    expect(noId.statusCode).toBe(201);
  });

  it("S3: a fixed commission is locked at its exact value, ignoring the channel's default percentage", async () => {
    const { bin, currency: pkr, gradeByCode, user, customer } = await seedSalesReferenceData();
    const channel = await fleekChannel(25); // a high default % that would be very wrong if accidentally used
    const gbp = await gbpCurrency();
    const gradeA = gradeByCode.get("A")!;
    const rate = await lockExchangeRate({ fromCurrencyId: gbp.id, toCurrencyId: pkr.id, rate: 375, source: `test-${randomUUID()}` });
    const product = (await seedSalesReferenceData()).product;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeA.id, unitPrice: 100, quantity: 2, actorUserId: user.id });

    const order = await createDraftOrder({
      channelId: channel.id,
      externalOrderId: `FLEEK-${randomUUID()}`,
      customerId: customer.id,
      currencyId: gbp.id,
      exchangeRateSnapshotId: rate.id,
      commissionType: "fixed",
      commissionValue: 7.5,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 2, unitPrice: 20 }],
    });
    await confirmOrder(order.id);
    const accepted = await acceptFleekOrder(order.id, user.id);

    expect(accepted.order.commissionAmountLocked?.toNumber()).toBe(7.5);
  });

  it("S5: a post-delivery refund can't exceed the kept value minus refunds already made", async () => {
    const { bin, currency: pkr, gradeByCode, user, customer } = await seedSalesReferenceData();
    const channel = await fleekChannel();
    const gbp = await gbpCurrency();
    const gradeA = gradeByCode.get("A")!;
    const rate = await lockExchangeRate({ fromCurrencyId: gbp.id, toCurrencyId: pkr.id, rate: 375, source: `test-${randomUUID()}` });
    const product = (await seedSalesReferenceData()).product;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeA.id, unitPrice: 100, quantity: 2, actorUserId: user.id });

    const order = await createDraftOrder({
      channelId: channel.id,
      externalOrderId: `FLEEK-${randomUUID()}`,
      customerId: customer.id,
      currencyId: gbp.id,
      exchangeRateSnapshotId: rate.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 2, unitPrice: 20 }], // kept value = 2 * 20 = £40
    });
    await confirmOrder(order.id);
    await acceptFleekOrder(order.id, user.id);
    await dispatchFleekOrder(order.id, user.id);
    const line = (await prisma.salesOrderLine.findMany({ where: { orderId: order.id } }))[0]!;
    await recordQcResult(order.id, [{ orderLineId: line.id, keptQty: 2 }], user.id);
    // Kept value £40, minus this channel's 10% commission (fleekChannel()'s
    // default) -> £36 is what recordFleekPayout actually expects here.
    const receivingAccount = await prisma.account.create({ data: { label: `Payoneer-${randomUUID()}`, currencyId: gbp.id, kind: "bank" } });
    await recordFleekPayout(
      { payoutDate: new Date(), amountGbp: 36, receivingAccountId: receivingAccount.id, lines: [{ orderId: order.id, type: "order_settlement", amountGbp: 36 }] },
      user.id,
    );
    await markDelivered(order.id, new Date(), user.id);

    await expect(
      recordPostDeliveryRefund(order.id, { amountGbp: 45, stockComingBack: false, reason: "too large" }, user.id),
    ).rejects.toThrow(/exceeds the £40/);

    await recordPostDeliveryRefund(order.id, { amountGbp: 25, stockComingBack: false, reason: "partial damage" }, user.id);

    // £40 kept value - £25 already refunded = £15 left; a second refund of £20 must fail.
    await expect(
      recordPostDeliveryRefund(order.id, { amountGbp: 20, stockComingBack: false, reason: "more damage" }, user.id),
    ).rejects.toThrow(/exceeds the £15/);

    const ok = await recordPostDeliveryRefund(order.id, { amountGbp: 15, stockComingBack: false, reason: "remaining damage" }, user.id);
    expect(ok.refund.amount.toNumber()).toBe(15);
  });
});
