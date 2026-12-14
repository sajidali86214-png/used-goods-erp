import { describe, it, expect, beforeAll, afterAll } from "vitest";
import argon2 from "argon2";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { buildServer } from "../src/server.js";
import { prisma } from "../src/lib/prisma.js";
import { seedSalesReferenceData } from "./salesHelpers.js";
import { createDraftOrder } from "../src/modules/sales/salesOrderService.js";

describe("PATCH /sales/orders/:id/status is locked down to qcStatus only", () => {
  let app: FastifyInstance;
  let token: string;

  beforeAll(async () => {
    app = await buildServer();
    await app.ready();

    const managerRole = await prisma.role.findUniqueOrThrow({ where: { code: "manager" } });
    const email = `manager.status-lockdown-test-${randomUUID()}@example.com`;
    const manager = await prisma.user.create({
      data: { name: "Status Lockdown Test Manager", email, passwordHash: await argon2.hash("manager-test-pass") },
    });
    await prisma.userRole.create({ data: { userId: manager.id, roleId: managerRole.id } });

    token = (
      await app.inject({ method: "POST", url: "/auth/login", payload: { email, password: "manager-test-pass" } })
    ).json().token;
  });

  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
  });

  it("ignores paymentStatus/fulfilmentStatus/the old quick-popup amount fields, but still applies qcStatus", async () => {
    const { product, currency, user, channel, customer } = await seedSalesReferenceData();
    const order = await createDraftOrder({
      channelId: channel.id,
      customerId: customer.id,
      currencyId: currency.id,
      actorUserId: user.id,
      actorHasPriceOverride: false,
      lines: [{ productId: product.id, quantity: 1, unitPrice: 100 }],
    });
    expect(order.paymentStatus).toBe("unpaid");
    expect(order.qcStatus).toBe("pending");

    const res = await app.inject({
      method: "PATCH",
      url: `/sales/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${token}` },
      payload: {
        qcStatus: "approved",
        paymentStatus: "paid",
        fulfilmentStatus: "delivered",
        paymentReceivedAmount: 100,
        refundAmount: 50,
        cancellationAmount: 50,
        refundAccountId: randomUUID(),
      },
    });
    expect(res.statusCode).toBe(200);

    const updated = await prisma.salesOrder.findUniqueOrThrow({ where: { id: order.id } });
    expect(updated.qcStatus).toBe("approved"); // the one field this route may still set
    expect(updated.paymentStatus).toBe("unpaid"); // untouched — no real payment was ever recorded
    expect(updated.fulfilmentStatus).toBe("unfulfilled"); // untouched — nothing was actually dispatched
    expect(updated.paymentReceivedAmount).toBeNull();
    expect(updated.refundAmount).toBeNull();
    expect(updated.cancellationAmount).toBeNull();
  });
});
