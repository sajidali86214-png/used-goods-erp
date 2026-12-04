-- Deduplicate ExpenseCategory by label before the unique constraint below
-- (local/test databases have accumulated repeat rows with no constraint to
-- stop it), repointing any Expense that referenced a duplicate onto the
-- row that's kept.
WITH ranked AS (
  SELECT id, label, ROW_NUMBER() OVER (PARTITION BY label ORDER BY id) AS rn
  FROM "ExpenseCategory"
),
keepers AS (
  SELECT label, id AS keep_id FROM ranked WHERE rn = 1
),
dupes AS (
  SELECT r.id AS dup_id, k.keep_id
  FROM ranked r
  JOIN keepers k ON k.label = r.label
  WHERE r.rn > 1
)
UPDATE "Expense" e
SET "categoryId" = d.keep_id
FROM dupes d
WHERE e."categoryId" = d.dup_id;

WITH ranked AS (
  SELECT id, label, ROW_NUMBER() OVER (PARTITION BY label ORDER BY id) AS rn
  FROM "ExpenseCategory"
)
DELETE FROM "ExpenseCategory"
WHERE id IN (SELECT id FROM ranked WHERE rn > 1);

-- AlterTable
ALTER TABLE "ExpenseCategory" ADD CONSTRAINT "ExpenseCategory_label_key" UNIQUE ("label");

-- AlterTable
ALTER TABLE "SupplierPayment" ADD COLUMN "receiptMediaAssetId" TEXT;
