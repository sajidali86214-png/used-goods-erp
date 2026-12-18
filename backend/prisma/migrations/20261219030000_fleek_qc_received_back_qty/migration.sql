-- Part C4 (docs/06-fleek-order-flow.md): tracks how much of a QC line's
-- rejected quantity has been graded back to saleable so far, so
-- "X of Y returned pieces received" and auto-close's "nothing still
-- returning" check have something to read.
ALTER TABLE "QcResultLine" ADD COLUMN     "receivedBackQty" DECIMAL(18,4) NOT NULL DEFAULT 0;
