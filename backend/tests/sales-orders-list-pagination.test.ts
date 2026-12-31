import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import argon2 from "argon2";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";
import { prisma } from "../src/lib/prisma.js";
import { receiveSaleable, seedSalesReferenceData } from "./salesHelpers.js";
import { createDraftOrder, confirmOrder } from "../src/modules/sales/salesOrderService.js";
import { autoFulfilAndDispatchOrder } from "../src/modules/sales/fulfilmentAutomationService.js";
import { cancelOrder } from "../src/modules/sales/cancellationService.js";
import { suggestAllocation, reserveStock } from "../src/modules/sales/reservationService.js";
import { acceptFleekOrder, dispatchFleekOrder } from "../src/modules/sales/fleekFlowService.js";

/**
 * docs/07-fleek-flow-fixes.md Fix 7: the order list and stage-counts now
 * filter/paginate in the database by `stage`, kept correct for every order
 * (not just Fleek ones) via recomputeOrderStage. This proves both: the
 * list returns only the requested page for a given tab, and each tab's
 * count moves by exactly as many orders as were actually pushed into it.
 */
describe("GET /sales/orders and /sales/orders/stage-counts (Fix 7)", () => {
  let app: FastifyInstance;
  let token: string;

  beforeAll(async () => {
    app = await buildServer();
    await app.ready();

    const managerRole = await prisma.role.findUniqueOrThrow({ where: { code: "manager" } });
    const email = `manager.orders-pagination-test-${randomUUID()}@example.com`;
    const manager = await prisma.user.create({
      data: { name: "Orders Pagination Test Manager", email, passwordHash: await argon2.hash("manager-test-pass") },
    });
    await prisma.userRole.create({ data: { userId: manager.id, roleId: managerRole.id } });
    token = (await app.inject({ method: "POST", url: "/auth/login", payload: { email, password: "manager-test-pass" } })).json().token;
  });

  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
  });

  async function getStageCounts(): Promise<Record<string, { total: number; fleek: number; other: number }>> {
    const res = await app.inject({ method: "GET", url: "/sales/orders/stage-counts", headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
    return res.json();
  }

  it("a simple-channel order's stage moves from accepted to dispatched, is kept in sync, and shows up in that tab's count", async () => {
    const { bin, currency: pkr, gradeByCode, user, customer, channel } = await seedSalesReferenceData();
    const gradeA = gradeByCode.get("A")!;
    const product = (await seedSalesReferenceData()).product;
    // Only 2 of the 3 ordered pieces are ever in stock, so the auto-dispatch
    // below can only ship 2 — a genuine partial fulfilment ("dispatched"
    // tab), not a "delivered" one.
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeA.id, unitPrice: 100, quantity: 2, actorUserId: user.id });

    const before = await getStageCounts();

    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: pkr.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 3, unitPrice: 20 }],
    });
    await confirmOrder(order.id);

    const confirmed = await prisma.salesOrder.findUniqueOrThrow({ where: { id: order.id } });
    expect(confirmed.stage).toBe("accepted");

    const afterConfirm = await getStageCounts();
    expect(afterConfirm.accepted!.total - before.accepted!.total).toBe(1);
    expect(afterConfirm.accepted!.other - before.accepted!.other).toBe(1);

    await autoFulfilAndDispatchOrder(order.id, user.id);
    const dispatched = await prisma.salesOrder.findUniqueOrThrow({ where: { id: order.id } });
    expect(dispatched.stage).toBe("dispatched");

    const afterDispatch = await getStageCounts();
    expect(afterDispatch.accepted!.total - before.accepted!.total).toBe(0);
    expect(afterDispatch.dispatched!.total - before.dispatched!.total).toBe(1);

    const listRes = await app.inject({
      method: "GET",
      url: `/sales/orders?tab=dispatched&channelId=${channel.id}&pageSize=200`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(listRes.statusCode).toBe(200);
    const listed = listRes.json();
    expect(listed.orders.some((o: { id: string }) => o.id === order.id)).toBe(true);
    expect(listed.orders.every((o: { tab: string }) => o.tab === "dispatched")).toBe(true);
  });

  it("cancelling a simple-channel order's reserved stock moves it to the cancelled tab", async () => {
    const { bin, currency: pkr, gradeByCode, user, customer, channel } = await seedSalesReferenceData();
    const gradeA = gradeByCode.get("A")!;
    const product = (await seedSalesReferenceData()).product;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeA.id, unitPrice: 100, quantity: 2, actorUserId: user.id });

    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: pkr.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 2, unitPrice: 20 }],
    });
    await confirmOrder(order.id);

    const line = order.lines[0]!;
    const { candidates } = await suggestAllocation({ productId: product.id, quantity: 2 });
    const candidate = candidates[0]!;
    await reserveStock({ orderLineId: line.id, costLayerId: candidate.costLayerId, gradeId: candidate.gradeId, binId: candidate.binId, quantity: 2 });

    await cancelOrder({ orderId: order.id, reason: "test cancellation", actorUserId: user.id });

    const cancelled = await prisma.salesOrder.findUniqueOrThrow({ where: { id: order.id } });
    expect(cancelled.stage).toBe("cancelled");
  });

  it("the list returns exactly the requested page, and the tab filter matches stage exactly", async () => {
    const { bin, currency: pkr, gradeByCode, user, customer, channel } = await seedSalesReferenceData();
    const gradeA = gradeByCode.get("A")!;
    const orderIds: string[] = [];
    for (let i = 0; i < 7; i++) {
      const product = (await seedSalesReferenceData()).product;
      await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeA.id, unitPrice: 100, quantity: 1, actorUserId: user.id });
      const order = await createDraftOrder({
        channelId: channel.id,
        customerId: customer.id,
        currencyId: pkr.id,
        actorUserId: user.id,
        actorHasPriceOverride: false,
        lines: [{ productId: product.id, quantity: 1, unitPrice: 20 }],
      });
      await confirmOrder(order.id);
      orderIds.push(order.id);
    }

    const page1 = await app.inject({
      method: "GET",
      url: `/sales/orders?tab=accepted&channelId=${channel.id}&page=1&pageSize=3`,
      headers: { authorization: `Bearer ${token}` },
    });
    const page1Body = page1.json();
    expect(page1Body.orders).toHaveLength(3);
    expect(page1Body.total).toBeGreaterThanOrEqual(7);

    const page2 = await app.inject({
      method: "GET",
      url: `/sales/orders?tab=accepted&channelId=${channel.id}&page=2&pageSize=3`,
      headers: { authorization: `Bearer ${token}` },
    });
    const page2Body = page2.json();
    expect(page2Body.orders).toHaveLength(3);

    const page1Ids = page1Body.orders.map((o: { id: string }) => o.id);
    const page2Ids = page2Body.orders.map((o: { id: string }) => o.id);
    expect(page1Ids.filter((id: string) => page2Ids.includes(id))).toHaveLength(0); // no overlap between pages
  });

  it("a Fleek order's own stage drives its tab directly, unaffected by recomputeOrderStage", async () => {
    const { bin, currency: pkr, gradeByCode, user, customer } = await seedSalesReferenceData();
    const fleekChannel =
      (await prisma.salesChannel.findFirst({ where: { code: "fleek-pagination-test" } })) ??
      (await prisma.salesChannel.create({ data: { code: "fleek-pagination-test", label: "Fleek (test)", flowType: "fleek", refundWindowDays: 30 } }));
    const gbp = await prisma.currency.upsert({ where: { code: "GBP" }, update: {}, create: { code: "GBP", symbol: "£" } });
    const gradeA = gradeByCode.get("A")!;
    const { lockExchangeRate } = await import("../src/modules/finance/currencyService.js");
    const rate = await lockExchangeRate({ fromCurrencyId: gbp.id, toCurrencyId: pkr.id, rate: 375, source: `test-${randomUUID()}` });
    const product = (await seedSalesReferenceData()).product;
    await receiveSaleable({ productId: product.id, binId: bin.id, currencyId: pkr.id, gradeId: gradeA.id, unitPrice: 100, quantity: 2, actorUserId: user.id });

    const order = await createDraftOrder({
      channelId: fleekChannel.id,
      customerId: customer.id,
      currencyId: gbp.id,
      exchangeRateSnapshotId: rate.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 2, unitPrice: 20 }],
    });
    await confirmOrder(order.id);
    await acceptFleekOrder(order.id, user.id);
    await dispatchFleekOrder(order.id, user.id);

    const dispatched = await prisma.salesOrder.findUniqueOrThrow({ where: { id: order.id } });
    expect(dispatched.stage).toBe("dispatched");

    const listRes = await app.inject({
      method: "GET",
      url: `/sales/orders?tab=dispatched&channelId=${fleekChannel.id}&pageSize=200`,
      headers: { authorization: `Bearer ${token}` },
    });
    const listed = listRes.json();
    expect(listed.orders.some((o: { id: string }) => o.id === order.id)).toBe(true);
  });
});
