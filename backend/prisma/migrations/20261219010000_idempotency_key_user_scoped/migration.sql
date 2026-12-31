-- IdempotencyKey is a pure request-dedup cache, not business data — safe to
-- clear rather than backfill, since a key recorded before this migration has
-- no way to know which user made the request the new unique index requires.
DELETE FROM "IdempotencyKey";

-- AlterTable
ALTER TABLE "IdempotencyKey" ADD COLUMN "userId" TEXT NOT NULL;

-- DropIndex
DROP INDEX "IdempotencyKey_key_method_path_key";

-- CreateIndex
CREATE UNIQUE INDEX "IdempotencyKey_key_method_path_userId_key" ON "IdempotencyKey"("key", "method", "path", "userId");
