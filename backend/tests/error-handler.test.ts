import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import argon2 from "argon2";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";
import { prisma } from "../src/lib/prisma.js";
import { seedSalesReferenceData } from "./salesHelpers.js";

afterAll(async () => {
  await prisma.$disconnect();
});

describe("Part A1: setErrorHandler gives each kind of failure its own real status code", () => {
  let app: FastifyInstance;
  let sellerToken: string;

  beforeAll(async () => {
    app = await buildServer();
    await app.ready();

    const sellerRole = await prisma.role.findUniqueOrThrow({ where: { code: "seller" } });
    const seller = await prisma.user.upsert({
      where: { email: "seller.error-handler-test@example.com" },
      update: {},
      create: {
        name: "Error Handler Test Seller",
        email: "seller.error-handler-test@example.com",
        passwordHash: await argon2.hash("seller-test-pass"),
      },
    });
    await prisma.userRole.upsert({
      where: { userId_roleId: { userId: seller.id, roleId: sellerRole.id } },
      update: {},
      create: { userId: seller.id, roleId: sellerRole.id },
    });

    sellerToken = (
      await app.inject({
        method: "POST",
        url: "/auth/login",
        payload: { email: "seller.error-handler-test@example.com", password: "seller-test-pass" },
      })
    ).json().token;
  });

  afterAll(async () => {
    await app.close();
  });

  it("a Zod validation failure returns 400 with a readable field/message, not a bare 500", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/sales/orders",
      headers: { authorization: `Bearer ${sellerToken}` },
      // Missing every required field — triggers schema.parse(...) throwing
      // uncaught inside the route handler.
      payload: {},
    });

    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error).toBe("validation_failed");
    expect(typeof body.message).toBe("string");
    expect(body.message.length).toBeGreaterThan(0);
    expect(Array.isArray(body.issues)).toBe(true);
  });

  it("a plain business-rule Error thrown from a service returns 422 with the real message", async () => {
    const { product, currency, channel, customer, user } = await seedSalesReferenceData();
    const created = await app.inject({
      method: "POST",
      url: "/sales/orders",
      headers: { authorization: `Bearer ${sellerToken}` },
      payload: {
        channelId: channel.id,
        customerId: customer.id,
        currencyId: currency.id,
        lines: [{ productId: product.id, quantity: 1, unitPrice: 100 }],
      },
    });
    expect(created.statusCode).toBe(201);
    const orderId = created.json().id;

    // Payment already received against it — updateOrder's assertOrderIsEditable
    // throws a plain Error, uncaught by the route itself.
    await prisma.salesOrder.update({ where: { id: orderId }, data: { paymentStatus: "paid" } });
    void user;

    const res = await app.inject({
      method: "PATCH",
      url: `/sales/orders/${orderId}`,
      headers: { authorization: `Bearer ${sellerToken}` },
      payload: { notes: "trying to edit a paid order" },
    });

    expect(res.statusCode).toBe(422);
    const body = res.json();
    expect(body.error).toBe("business_rule");
    expect(body.message).toMatch(/can no longer be edited/);
  });

  it("a Prisma 'record not found' (P2025) returns 404, not 500", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/sales/orders/${randomUUID()}/confirm`,
      headers: { authorization: `Bearer ${sellerToken}` },
    });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "not_found" });
  });
});
