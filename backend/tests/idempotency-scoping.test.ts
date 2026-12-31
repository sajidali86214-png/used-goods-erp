import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { idempotencyPlugin } from "../src/middleware/idempotency.js";
import { prisma } from "../src/lib/prisma.js";

afterAll(async () => {
  await prisma.$disconnect();
});

/** A minimal app around just the plugin under test — real Postgres via the shared `prisma`, no auth/business routes needed to exercise replay/scoping/5xx behavior. */
function buildTestApp(authUserId?: string) {
  const app = Fastify();
  app.addHook("onRequest", async (request) => {
    if (authUserId) {
      (request as unknown as { authUser: { id: string } }).authUser = { id: authUserId };
    }
  });
  return app;
}

describe("Part A2: idempotency is scoped per user and never replays a failure", () => {
  it("two different authenticated users reusing the same literal key each get their own result, not each other's", async () => {
    const key = randomUUID();
    const userA = randomUUID();
    const userB = randomUUID();

    const appA = buildTestApp(userA);
    await appA.register(idempotencyPlugin);
    appA.post("/echo", async () => ({ owner: userA }));
    await appA.ready();

    const appB = buildTestApp(userB);
    await appB.register(idempotencyPlugin);
    appB.post("/echo", async () => ({ owner: userB }));
    await appB.ready();

    const resA = await appA.inject({ method: "POST", url: "/echo", headers: { "idempotency-key": key } });
    const resB = await appB.inject({ method: "POST", url: "/echo", headers: { "idempotency-key": key } });

    expect(resA.json()).toEqual({ owner: userA });
    expect(resB.json()).toEqual({ owner: userB }); // not replayed from userA's cached response

    await appA.close();
    await appB.close();
  });

  it("never replays (and never caches) for a request with no authenticated user", async () => {
    const app = buildTestApp(); // no authUser set at all
    await app.register(idempotencyPlugin);
    let calls = 0;
    app.post("/echo", async () => ({ n: ++calls }));
    await app.ready();

    const key = randomUUID();
    const first = await app.inject({ method: "POST", url: "/echo", headers: { "idempotency-key": key } });
    const second = await app.inject({ method: "POST", url: "/echo", headers: { "idempotency-key": key } });

    expect(first.json()).toEqual({ n: 1 });
    expect(second.json()).toEqual({ n: 2 }); // ran again — no replay without a user to scope the key to
    expect(second.headers["idempotent-replay"]).toBeUndefined();

    await app.close();
  });

  it("does not cache or replay a 5xx response, so a retry after a real failure runs the handler again", async () => {
    const userId = randomUUID();
    const app = buildTestApp(userId);
    await app.register(idempotencyPlugin);
    let calls = 0;
    app.post("/flaky", async (_request, reply) => {
      calls++;
      if (calls === 1) {
        reply.code(500);
        return { error: "boom" };
      }
      return { ok: true, calls };
    });
    await app.ready();

    const key = randomUUID();
    const first = await app.inject({ method: "POST", url: "/flaky", headers: { "idempotency-key": key } });
    expect(first.statusCode).toBe(500);

    const second = await app.inject({ method: "POST", url: "/flaky", headers: { "idempotency-key": key } });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ ok: true, calls: 2 }); // handler really ran a second time, not replayed from the cached 500
    expect(second.headers["idempotent-replay"]).toBeUndefined();

    await app.close();
  });
});
