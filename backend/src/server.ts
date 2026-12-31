import { env } from "./config/env.js";
import { mkdir } from "node:fs/promises";
import Fastify from "fastify";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import { Prisma } from "@prisma/client";
import { ZodError } from "zod";
import { authPlugin } from "./middleware/auth.js";
import { idempotencyPlugin } from "./middleware/idempotency.js";
import { authRoutes } from "./modules/auth/authRoutes.js";
import { stockRoutes } from "./modules/stock/stockRoutes.js";
import { salesRoutes } from "./modules/sales/salesRoutes.js";
import { financeRoutes } from "./modules/finance/financeRoutes.js";
import { purchasingRoutes } from "./modules/purchasing/purchasingRoutes.js";
import { importRoutes } from "./modules/imports/importRoutes.js";
import { reportRoutes } from "./modules/reports/reportRoutes.js";
import { masterDataRoutes } from "./modules/masterdata/masterDataRoutes.js";
import { usersRoutes } from "./modules/users/usersRoutes.js";
import { auditRoutes } from "./modules/audit/auditRoutes.js";
import { investorRoutes } from "./modules/investors/investorRoutes.js";
import { branchRoutes } from "./modules/branches/branchRoutes.js";
import { mediaRoutes, UPLOADS_DIR } from "./modules/media/mediaRoutes.js";
import { isRemoteStorage, registerLocalFileRoute } from "./modules/media/storage.js";

export async function buildServer() {
  const app = Fastify({ logger: true });

  // A route that doesn't catch its own errors (most `schema.parse(...)`
  // calls, most service-layer `throw new Error(...)`) used to fall through
  // to Fastify's default handler, which returns a bare 500 "Internal Server
  // Error" regardless of the real cause — a validation mistake and a schema
  // bug looked identical to the user. This gives each of the three cases
  // Fastify/Zod/Prisma can actually distinguish its own status code, and
  // only logs (never leaks) anything genuinely unexpected.
  app.setErrorHandler((err, request, reply) => {
    if (err instanceof ZodError) {
      const issue = err.issues[0];
      const field = issue?.path.join(".") || "request";
      return reply.code(400).send({
        error: "validation_failed",
        message: `${field}: ${issue?.message ?? "invalid"}`,
        issues: err.issues,
      });
    }
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2025") {
      return reply.code(404).send({ error: "not_found" });
    }
    // A plain `new Error("...")` thrown directly from a service function is
    // this codebase's convention for a business-rule rejection (insufficient
    // stock, an order that can't be edited, a duplicate posting, ...) — never
    // a subclass (ZodError, Prisma's own error classes, TypeError, ...), so
    // this check doesn't also swallow a genuine bug into a 422.
    if (err instanceof Error && err.constructor === Error) {
      return reply.code(422).send({ error: "business_rule", message: err.message });
    }
    request.log.error(err);
    return reply.code(500).send({ error: "internal_error" });
  });

  await app.register(cors, {
    origin: env.CORS_ORIGINS.split(",").map((o) => o.trim()),
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE"],
    allowedHeaders: ["Content-Type", "Authorization", "Idempotency-Key"],
  });

  await app.register(multipart);

  // Local-disk file serving is only needed when uploads aren't going to
  // remote storage (R2) -- i.e. local dev.
  if (!isRemoteStorage()) {
    await mkdir(UPLOADS_DIR, { recursive: true });
    registerLocalFileRoute(app);
  }

  await app.register(authPlugin);
  await app.register(idempotencyPlugin);
  await app.register(authRoutes);
  await app.register(mediaRoutes);
  await app.register(stockRoutes);
  await app.register(salesRoutes);
  await app.register(financeRoutes);
  await app.register(purchasingRoutes);
  await app.register(importRoutes);
  await app.register(reportRoutes);
  await app.register(masterDataRoutes);
  await app.register(usersRoutes);
  await app.register(auditRoutes);
  await app.register(investorRoutes);
  await app.register(branchRoutes);

  app.get("/health", async () => ({ status: "ok" }));

  return app;
}

async function main() {
  const app = await buildServer();
  const port = Number(process.env.PORT ?? 3000);
  await app.listen({ port, host: "0.0.0.0" });
}

const isDirectRun = process.argv[1]?.endsWith("server.ts") || process.argv[1]?.endsWith("server.js");
if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
