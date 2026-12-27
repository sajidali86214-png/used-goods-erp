# Fleek order flow: fix list

Status: READY TO FIX. Written 2026-12-27 from a review of the code built from `docs/06-fleek-order-flow.md` (last code change 2026-12-20). Most of the plan is built and works as designed. The items below are what still needs fixing before real orders go through it.

## 0. Instructions for Claude Code (read first)

1. Read this whole file, then `docs/06-fleek-order-flow.md`, `backend/src/modules/sales/fleekFlowService.ts`, `backend/src/modules/sales/salesRoutes.ts` and `backend/src/modules/stock/stockService.ts`.
2. Work on a new branch: `git checkout -b fleek-flow-fixes`. Commit after each fix, with the fix number in the message (for example "Fix 2: make QC atomic").
3. Use the **ponytail** skill: the smallest change that fully fixes each item.
4. **Do Fix 2 first.** Fixes 1, 3 and 4 build on it.
5. After each fix, run `npm run build` and `npm test` in `backend/` (on the **test** database, `TEST_DATABASE_URL`), and `npm run build` in `admin-web/`. All tests must pass. Add the tests listed under each fix.
6. When everything is done, run **ponytail-review** on the branch and fix what it finds.
7. Where a fix says **"Ask the owner"**, stop and ask before building that part.

---

## Fix 1: pieces from an order cancelled after dispatch can never be received back

**Problem.** `cancelFleekOrder` at stage `dispatched` moves every dispatched piece to `returning_from_fleek`, but it creates no `QcResultLine`. `receiveReturnedPieces` then calls `qcResultLine.findFirstOrThrow`, which fails, so the pieces stay in "returning from Fleek" forever.

**Fix.**
- When `cancelFleekOrder` cancels a dispatched order, record the returning pieces in the same per-order tracking that QC uses (see Fix 4: `FleekReturnBatch`), with `source = "cancellation"`.
- `receiveReturnedPieces` must work for pieces from **QC rejection** and from **cancellation after dispatch**.
- The order's Refunds tab and "pieces returning" badge must include these pieces.

**Tests.**
- Cancel a dispatched order of 10 pieces, then receive 10 back: all 10 are saleable at their original cost.
- Receiving more than 10 pieces is rejected.

---

## Fix 2: some steps can fail halfway (make every Fleek action all-or-nothing)

**Problem.** These functions in `fleekFlowService.ts` each make several separate database writes:
- `recordQcResult`
- `cancelFleekOrder`
- `receiveReturnedPieces`
- `dispatchFleekOrder`
- `recordPostDeliveryRefund`

For example, `recordQcResult` moves stock (`receiveDispatchedStockBack`), writes the QC lines, posts the ledger, and updates the stage, all as separate steps. If the ledger posting fails (no exchange rate, a locked period, a conflict), the stock has already moved and the QC lines exist, but the stage is still `dispatched`. A retry moves the stock a second time and writes the QC lines twice. Two clicks at the same moment can both pass `assertStage`.

**Fix.**
- Run each action inside **one** `runSerializable(async (tx) => ...)`. Every helper it calls must accept and use that `tx` instead of the global `prisma`:
  - `receiveDispatchedStockBack`, `gradeTransfer`
  - `cancelReservedOrPickedQuantity`, `releaseReservation`
  - `createRefund`, `createReturnRequest`, `createReturnRequestLine`
  - the reserve, pick and dispatch helpers used by `autoFulfilAndDispatchOrder`

  Add an optional `tx` parameter to each, with a default so existing callers keep working.
- Make the stage change the guard. Replace `assertStage` plus a later `update` with a conditional update **at the start** of the transaction:

  ```ts
  const moved = await tx.salesOrder.updateMany({ where: { id, stage: expected }, data: { stage: next } });
  if (moved.count !== 1) throw new Error(`Order ${orderNumber} is no longer at stage "${expected}" — refresh the page`);
  ```

- Write the audit event inside the same transaction.

**Tests.**
- Force the ledger posting to fail during QC (delete the order's exchange-rate snapshot, or lock the period). Afterwards: no stock moved, no QC lines, no ledger entries, stage still `dispatched`.
- Call `recordQcResult` twice at the same time on the same order: exactly one succeeds, stock moves once, and the ledger posts once.
- Repeat both tests for cancel after dispatch, and for a post-delivery refund.

---

## Fix 3: dispatch moves the order to "Waiting QC" even when nothing (or only part) was shipped

**Problem.** `dispatchFleekOrder` always sets the stage to `dispatched`, even when `autoFulfilAndDispatchOrder` returns everything in `skipped` (no stock, or a line needs the manual grade picker). The order then waits for QC with 0 pieces shipped, and the missing pieces can never be dispatched later. The function also releases the reservation before re-allocating it, outside any transaction, so another order can take that stock in between.

**Fix.**
- Do the release and re-allocate inside the Fix 2 transaction.
- If **nothing** was dispatched: return a 422 "Nothing could be dispatched: <reason per line>". The stage stays `accepted`.
- If **some** lines were short: return a 422 that lists each short line (ordered, available, reason). The stage stays `accepted`, and nothing is dispatched.
- In the UI, show that list next to the Dispatch button, with a link to the Advanced picker for lines that need a manual grade choice.
- **Ask the owner** whether Fleek ever allows shipping fewer pieces than ordered. If yes, add an "Ship what's available and cancel the rest" option that records a `Cancellation` for the missing quantity. If no, keep the block above.

**Tests.**
- Dispatching with no stock: 422, stage `accepted`, no shipment rows.
- Dispatching with stock for 8 of 10: 422 listing the short line, nothing dispatched.
- Dispatching with full stock: stage `dispatched`.

---

## Fix 4: receiving returned pieces often fails, and can take another order's pieces

**Problem.** `receiveReturnedPieces` looks up `returning_from_fleek` stock **by product across all orders**, then must drain whole `StockState` batches, because `gradeTransfer` only moves a full batch. Staff will see errors like "Cannot receive exactly 3 pieces". One order's receipt can use up another order's returning stock, and every piece on a line must get the same grade.

**Fix.**
- Add a model `FleekReturnBatch` with these fields: `orderId`, `orderLineId`, `costLayerId`, `qty`, `receivedQty`, `source` (`qc_rejection | cancellation`), `createdAt`.
  - Create its rows in the same transaction that moves pieces to `returning_from_fleek` (QC and cancel).
  - Migrate the existing `QcResultLine.rejectedQty` and `receivedBackQty` values into it, and keep `QcResultLine` for the QC record itself.
- `receiveReturnedPieces` takes from **this order's own batches only**, oldest first.
- Allow **any quantity** up to what's outstanding. Allow **several grades per line**, for example `[{ gradeId: A, binId, qty: 2 }, { gradeId: B, binId, qty: 1 }]`.
- Let `gradeTransfer` (or a small new move helper in `stockService.ts`) move a **partial** quantity out of a `returning_from_fleek` row at the same cost layer, with the rest staying in that row. Cost per piece stays the same, so stock value is conserved.
- UI: on the order page, the "Received back" form shows each line's outstanding pieces, with a qty and grade per row, and a "+ another grade" link.

**Tests.**
- Two orders each have 3 pieces returning from the same cost layer. Receiving 3 on order A leaves order B's 3 still outstanding.
- Receive 1 piece, then 2 pieces (two calls): both work, and all 3 end up saleable at their original cost.
- Receive 2 as grade A and 1 as grade B in one call: both rows are created.
- Total inventory value is the same before and after.

---

## Fix 5: payout amounts are not checked, and the rate is today's, not the payout date's

**Problem** (in `recordFleekPayout`).
- An `order_settlement` line accepts any amount. If £120 is typed instead of £110, it is saved, and `FLEEK_RECEIVABLE` for that order goes wrong without any warning.
- A `refund_deduction` line clears the refund with any amount.
- The exchange rate is the **latest** snapshot, not the rate on `payoutDate`.
- The receiving account is not checked to be a GBP account.

**Fix.**
- For each `order_settlement` line, compute the expected amount: kept value − locked commission, the same as `suggestedAmountGbp` in `listFleekPayoutOpenItems`.
  - If the entered amount differs, require a `differenceReason`.
  - Post the difference: Dr `MARKETPLACE_FEES` if Fleek paid less, Cr `SALES_REVENUE` if Fleek paid more.
  - Save it on the line (`expectedAmountGbp`, `differenceGbp`), so Fix 6 can flag it.
- A `refund_deduction` line must equal the refund's amount. Deducting part of a refund leaves the rest pending.
- A `cancellation_fee` line must equal the fee posted at cancellation. Store the fee on the order (`cancellationFeeGbp`) instead of reading it from the audit event.
- Rate: use the snapshot captured on, or closest before, `payoutDate`. If there is none within 3 days, require a manual rate on the form (use the existing `lockExchangeRate`, with `isManualOverride`).
- Reject a receiving account whose currency is not the order currency (GBP).
- UI (`FinancePage.tsx`, Fleek payouts): show "expected £110.00" next to each order line, and highlight the line in amber when the entered amount differs. The reason box appears only then.

**Tests.**
- A settlement equal to the expected amount: no difference posted.
- A settlement £10 lower with a reason: £10 posted to `MARKETPLACE_FEES`, `FLEEK_RECEIVABLE` for the order ends at zero, and the order appears in Needs attention.
- A different amount without a reason: 422.
- A payout dated 5 days ago uses that day's rate, not today's.
- A PKR receiving account: 422.

---

## Fix 6: two "Needs attention" warnings never appear

**Problem.** `listNeedsAttention` only loads orders at `dispatched` or `awaiting_payout`. Two problems follow:
- `actualShipping` is set at payout, and the order then moves to `in_transit`, so the ">20% over estimate" check never sees it.
- Returned pieces not received are only checked while the order is still before payout. Orders that are paid, delivered or cancelled are never checked.

**Fix.** Check each warning against the orders it actually applies to, whatever their stage:
- **QC overdue**: stage `dispatched`, and last dispatch older than the QC limit. (Unchanged.)
- **Payout overdue**: stage `awaiting_payout`, and `qcAt` older than the payout limit. (Unchanged.)
- **Returned pieces overdue**: any `FleekReturnBatch` (Fix 4) with `receivedQty < qty`, created longer ago than the returns limit. Any stage.
- **Shipping over estimate**: any order with both `actualShipping` and `estimatedShipping`, where actual is more than 20% above the estimate. Any stage, flagged until a manager clicks "Seen" (store `shippingReviewedAt`).
- **Payout difference**: any payout line with `differenceGbp ≠ 0` (Fix 5), until "Seen".
- **Old order**: `legacy = true`. (Unchanged.)

Use a few bulk queries (one per rule), not a query per order. Move the day limits (5 / 14 / 14) and the 20% to Settings, as the plan said.

**Tests.** One test per rule, each with an order in a later stage (for example `delivered`), checking that it is flagged.

---

## Fix 7: the order list loads every order on each page view

**Problem.** `GET /sales/orders` and `/sales/orders/stage-counts` load **all** orders, work out the tab for each one in code (for non-Fleek orders this is several queries per order), and only then cut out 25 rows. It also calls `listNeedsAttention()` on every request. This gets slower every month.

**Fix.**
- Store the stage for **every** order, not only Fleek ones. Non-Fleek orders get the simple flow (`accepted → dispatched → delivered → closed`, or `cancelled`), updated by the same events that change it today. Fill existing orders with a backfill script.
- Filter by tab in the database: `where: { stage }`, with `skip`/`take`, plus a `count()` for the total.
- Do the counts with one `groupBy({ by: ["stage"], _count: true })`. Drop the 3-year limit.
- For the **Refunds** tab, use one query for order ids with an open refund or an outstanding `FleekReturnBatch`. For **Needs attention**, use the bulk queries from Fix 6. Run them only when that tab or the counts are requested.
- Work out `attachDerivedStatus` only for the 25 rows on the page.

**Tests.**
- With 2,000 seeded orders, the list and counts return correct numbers for each tab.
- The list response contains only the requested page.
- Optional: assert the endpoint uses at most about 10 queries, whatever the order count.

---

## Smaller fixes

**S1. Auto-close is not scheduled, and "Close now" closes every order.**
- Add the daily cron to `backend/vercel.json`, calling a route protected by `CRON_SECRET`.
- Accept the secret **only** from the `Authorization: Bearer` header. Remove the query-string option in `financeRoutes.ts`, and do the same for the exchange-rate cron.
- Change `POST /sales/orders/:id/fleek/close-now` to close **only that order**, through a new `closeFleekOrder(orderId)`, with the same checks: no open refund, no pieces outstanding. Today it runs `autoCloseFleekOrders` for every eligible order.
- Allow a manager to close before the refund window ends, with a reason.

**S2. Fleek order ID should be required.** In `createOrderSchema` (or in the route, once the channel is known), require `externalOrderId` when the channel's `flowType` is `fleek`. Mark it required on the form. The duplicate check already exists.

**S3. A fixed commission is ignored.** In `acceptFleekOrder`, if `commissionType === "fixed"`, set `commissionAmountLocked = commissionValue`. Today the code falls back to the channel's default %.

**S4. Non-Fleek orders record revenue without the discount.** In `postSaleDispatch` (`ledgerService.ts`), use the net unit price after line discount, with the same `netUnitPriceAfterDiscount` helper the Fleek flow uses. **Ask the owner** whether commission and shipping on other channels (Instagram, local) should also be recorded. If not, leave them out.

**S5. Refund amount has no limit.** In `recordPostDeliveryRefund`, reject a refund larger than the kept value minus the refunds already made on that order.

---

## Not in this fix list (separate work later)

- Permanent delete still erases ledger and audit rows (`modules/admin/deletionService.ts`). It should reverse entries instead.
- Customer invoice PDF, trial balance, profit & loss, balance sheet.

## Still to confirm with the owner and accountant

- Revenue recorded at QC approval, and the GBP rate-difference treatment (carried over from the build plan).
- Fix 3: can Fleek orders ever ship with fewer pieces than ordered?
- S4: commission and shipping on non-Fleek channels.
