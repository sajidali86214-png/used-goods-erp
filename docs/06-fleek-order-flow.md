# Fleek order flow: build plan

Status: READY TO BUILD. Written 2026-12-19 from a review of the current code plus the owner's description of how Fleek orders really work.

## 0. Instructions for Claude Code (read first)

1. Read this whole file before changing anything. Then read `docs/02-data-model.md`, `backend/prisma/schema.prisma`, `backend/src/modules/sales/*`, `backend/src/modules/finance/ledgerService.ts`, `admin-web/src/pages/SalesOrdersPage.tsx` and `admin-web/src/pages/SalesOrderDetailPage.tsx`.
2. Work on a new git branch: `git checkout -b fleek-order-flow`. Commit after each part below (Part A, Part B, ...), so each part can be undone on its own.
3. Use the **ponytail** skill: the smallest change that fully solves each part. Reuse the existing services (`reserveStock`, `pickFromReservation`, `dispatchPickAllocation`, `autoFulfilAndDispatchOrder`, `postBalancedWithin`, `lockExchangeRate`, the return/inspection services). Do not rewrite them.
4. Use **ui-ux-pro-max** or **impeccable** for the new screens (Part F). Keep the existing plain style in `admin-web/src/index.css`. This is about clarity, not a redesign.
5. Before you start, point the tests at a **separate test database** (Part A4). Never run the tests against the database the owner uses day to day.
6. After each part, run `npm run build` and `npm test` in `backend/`, and `npm run build` in `admin-web/`. All existing tests must still pass. Add the new tests listed in Part G.
7. When done, run the **ponytail-review** skill on the whole branch and fix what it finds.
8. If something in this file conflicts with the code in a way this file didn't expect, stop and ask the owner. Don't guess. Money and stock are involved.

## 1. How a Fleek order really works (owner's description)

1. An order arrives in the Fleek app. The owner **accepts** it.
2. The team prepares the order. When it is ready, it is **dispatched**.
3. The order then goes to **QC** (quality check). One of three things happens:
   - **All approved**: the customer keeps every piece.
   - **Partly approved**: the customer keeps some pieces. **Fleek sends the rejected pieces back to us.** The customer gets a refund for the pieces removed, but **Fleek's commission stays the same as on the complete original order**.
   - **Rejected**: nothing is kept.
4. An order can also be **cancelled** completely. Then **Fleek charges us only a cancellation fee**: no commission.
5. Once QC is approved (fully or partly), **Fleek pays us in GBP**, with **commission already taken out**.
6. About 10 to 12 days later, the order is **delivered** to the customer.
7. After delivery, there is sometimes a **refund**. Usually **the stock does not come back to us**. **Fleek takes the refund out of our next payout.**
8. After that, the order is **closed**.

**Shipping has two cases:**

- **Custom bundle**: we pay the shipping. Fleek takes it out of our payout. Until the payout arrives we only have an **estimate**; the **actual** shipping is known when the payout arrives. Commission is **never** charged on shipping.
- **Direct bundle**: the customer pays shipping directly to Fleek. It **never appears in our books**.

## 2. What is wrong today (found in the review)

- QC is treated as a gate **before** dispatch (`deriveDeliveryProgress` in `salesOrderService.ts` shows "Ready to Dispatch" only after `qcStatus = approved`). In this business, QC happens **after** dispatch.
- QC has only approve or reject. There is no "partly approved" with a count of pieces kept.
- An order carries six separate status fields (`status`, `paymentStatus`, `fulfilmentStatus`, `qcStatus`, `returnStatus`, `refundStatus`), plus quick pop-up amounts (`paymentReceivedAmount`, `returnedQuantity`, `refundAmount`, `cancellationAmount`) that **don't touch the ledger**. So two systems run side by side and can disagree.
- `computeOrderCostSummary` works out commission again from the current quantities, and only for display. Commission is **never posted** to the ledger.
- `postSaleDispatch` posts revenue as unit price × quantity. It **ignores discount, commission and shipping**, so the receivable never comes back to zero.
- Ledger posting is PKR only (`assertPkr`). Fleek receipts and refunds in GBP can't be posted.
- `deriveDeliveryProgress` treats **dispatched as delivered**. There is no in-transit stage and no delivery date.
- `SalesChannel.defaultCommissionPct` is stored but never used to fill in the order form.
- A refund must be "paid from an account". There is no "deducted by Fleek from the next payout".
- Cancellation (`cancellationService.ts`) only works **before** dispatch.

## Part A: fixes to do first (small, needed by everything else)

**A1. Readable error messages.** Add `app.setErrorHandler` in `backend/src/server.ts`:
- a `ZodError` returns **400** `{ error: "validation_failed", message: "<field>: <problem>", issues }`;
- a business-rule error (a plain `Error` thrown from a service) returns **422** `{ error: "business_rule", message }`;
- Prisma "not found" (P2025) returns **404**;
- anything else stays **500**, without leaking the stack trace.

In `admin-web/src/api/client.ts`, make `ApiError.message` use `body.message` first and `body.error` second. Today every business error shows the user "Internal Server Error". This was confirmed with a test.

**A2. Idempotency** (`backend/src/middleware/idempotency.ts`):
- Include the user id in the key lookup: store `userId` in `IdempotencyKey`, and make the unique key `(key, method, path, userId)`.
- Never replay a response to a request with no authenticated user.
- **Don't store 5xx responses**, so a retry after a temporary failure runs again.
- Make admin-web send an `Idempotency-Key` (a `crypto.randomUUID()` made once per form submit) on every POST/PATCH in `client.ts`.
- Disable the submit button while saving, everywhere this new flow adds one.

**A3. Minimum price with discount.** In `createDraftOrder` and `updateOrderLine` (`salesOrderService.ts`), compare the **net unit price after line discount** with `product.minPrice`, not the gross unit price.

**A4. Separate test database.** Make the tests use `TEST_DATABASE_URL`, and make `tests/setup.ts` refuse to run if that variable is missing or equal to `DATABASE_URL`. Document this in `backend/README.md` and `.env.example`.

## Part B: data model changes (one Prisma migration)

**B1. Channel flow type.** Add to `SalesChannel`:
- `flowType String @default("simple")`, either `fleek` or `simple`. Set `fleek` for the channel whose code is `fleek`.
- `defaultCurrencyId String?`: GBP for Fleek.
- `refundWindowDays Int @default(30)`: days after delivery before an order closes by itself. The owner can change it in Settings.

Other channels (local market, Instagram, friends) use the `simple` flow: **Accepted → Dispatched → Delivered → Closed**, with payment recorded separately. They must keep working. This plan only adds the Fleek stages.

**B2. One stage per order.** Add to `SalesOrder`:
- `stage String @default("accepted")`. Fleek stages: `accepted | dispatched | awaiting_payout | in_transit | delivered | closed | cancelled`.
- `bundleType String?`: `custom | direct`. Required when the channel is Fleek.
- `originalOrderValue Decimal?`: the sum of line values (after discount, without shipping) **at acceptance**, locked.
- `commissionPct Decimal?` and `commissionAmountLocked Decimal?`: commission % × `originalOrderValue`, worked out once at acceptance and **never recalculated** when quantities change.
- `estimatedShipping Decimal?`: custom bundle only.
- `actualShipping Decimal?`: set from the payout.
- `qcResult String?`: `all_approved | partly_approved | rejected`.
- `qcAt DateTime?`, `deliveredAt DateTime?`, `closedAt DateTime?`.

Keep the existing status fields and pop-up amount columns in the table, so old data isn't lost. But **stop writing to them** from the new flow, and hide them in the UI for Fleek orders.

**B3. QC lines.** Add a new model `QcResultLine`: `orderId`, `orderLineId`, `dispatchedQty`, `keptQty`, `rejectedQty`, with a rule that `keptQty + rejectedQty = dispatchedQty`.

**B4. Pieces coming back from Fleek.** Add a stock state `returning_from_fleek` to the states `StockState` accepts. Rejected QC pieces move there at their **original cost layer**. When they arrive, staff choose a grade, and they move to `saleable` using the existing grading-transfer logic (cost is kept the same).

**B5. Fleek payout.** Add new models:
- `FleekPayout`: `branchId`, `payoutDate`, `amountGbp` (what actually arrived), `receivingAccountId` (the GBP account it landed in), `exchangeRateSnapshotId` (the rate on the payout date), `reference`, `notes`.
- `FleekPayoutLine`: `payoutId`, `orderId?`, `type` (one of `order_settlement | shipping | refund_deduction | cancellation_fee | other_deduction`), `amountGbp` (signed: plus is money to us, minus is a deduction).

One payout can cover **several orders and several deductions**. Its lines must add up to `amountGbp`.

**B6. Refund settlement.** Add `settledBy String @default("bank")` to `Refund`: either `bank` or `fleek_deduction`. When it is `fleek_deduction`, `paymentMethodAccountId` stays empty, and the refund is cleared when it appears as a `refund_deduction` line on a payout.

**B7. Ledger: foreign currency memo.** Add `foreignAmount Decimal?`, `foreignCurrencyId String?` and `exchangeRate Decimal?` to `LedgerEntry`. The ledger itself **stays balanced in PKR**: every Fleek posting is converted to PKR at the stated rate, and the GBP amount is kept next to it for reports. This removes the need for `assertPkr` on Fleek postings, without changing how the rest of the ledger balances.

**B8. New control accounts** (add to `prisma/seed.ts` and a backfill script for existing branches):
- `FLEEK_RECEIVABLE` (asset, PKR): what Fleek owes us.
- `MARKETPLACE_COMMISSION` (expense).
- `SHIPPING_EXPENSE` (expense).
- `FX_GAIN_LOSS` (expense, sign either way).

`MARKETPLACE_FEES` already exists. Use it for cancellation fees.

## Part C: the stage engine (backend)

Create `backend/src/modules/sales/fleekFlowService.ts`. Each action below is one function, runs inside `runSerializable`, checks that the order is in the **expected stage** (otherwise a 422 with a clear message, such as "This order is already dispatched"), writes an audit event, and moves the order to the next stage.

**C1. `acceptFleekOrder(orderId)`, at the end of create plus confirm.**
- Lock the GBP→PKR rate (existing `lockExchangeRate`).
- Set `originalOrderValue`.
- Set `commissionPct` from the order, falling back to `SalesChannel.defaultCommissionPct`.
- Set `commissionAmountLocked = commissionPct × originalOrderValue`. Shipping is never included.
- Auto-reserve stock (existing `autoReserveOrder`).
- Stage becomes `accepted`. **No ledger posting.**

**C2. `dispatchFleekOrder(orderId)`.**
- Reuse `autoFulfilAndDispatchOrder` to pick and dispatch, but **do not call `postSaleDispatch`** for Fleek orders. Revenue is posted at QC (C3).
- If a line needs a manual grade choice (an `allowed_set` with several grades), return a 422 that names the line, so the UI can open the existing picker.
- Stage becomes `dispatched`.

**C3. `recordQcResult(orderId, lines[{orderLineId, keptQty}])`.**
- Rejected quantity = dispatched − kept, per line.
- `all_approved` means everything was kept. `rejected` means kept = 0.
- Rejected pieces move to stock state `returning_from_fleek` at their original cost layers.
- **Ledger** (in PKR at the order's locked rate, with the GBP memo):
  - Dr `FLEEK_RECEIVABLE`, Cr `SALES_REVENUE`: the **kept value**, which is kept qty × net unit price after discount.
  - Dr `MARKETPLACE_COMMISSION`, Cr `FLEEK_RECEIVABLE`: `commissionAmountLocked`, the **full** locked amount, even when partly approved. If **rejected** (nothing kept): **no commission**, and Part C6 applies instead.
  - Dr `COGS`, Cr `INVENTORY`: the cost of **kept** pieces only. Rejected pieces stay in inventory, in the returning state.
- Stage becomes `awaiting_payout`. If the result was `rejected`, the stage becomes `cancelled` with reason "QC rejected", and C6 handles any fee.

**C4. `receiveReturnedPieces(orderId, lines[{orderLineId, qty, gradeId, binId}])`.**
- Move the pieces from `returning_from_fleek` to `saleable` at their original cost.
- This can be done in parts. The order shows "X of Y returned pieces received" until everything is back.
- This does **not** change the order's stage. It is tracked separately as a "pieces returning" flag.

**C5. Payouts: `recordFleekPayout({ payoutDate, amountGbp, receivingAccountId, lines[] })`.**
- The UI pre-fills the lines from all orders in `awaiting_payout` and all open Fleek deductions (refunds with `settledBy = fleek_deduction`, unposted cancellation fees). The user ticks what this payout covers.
- For a custom bundle order, the user enters the **actual shipping** from the payout. Store `actualShipping`, then post Dr `SHIPPING_EXPENSE`, Cr `FLEEK_RECEIVABLE`.
- Post the cash: Dr the GBP receiving account (PKR value at the **payout date rate**), Cr `FLEEK_RECEIVABLE` (the PKR value it was booked at). Post the difference to `FX_GAIN_LOSS`.
- If the payout lines don't add up to `amountGbp`, block saving and show the difference.
- Each settled order moves to `in_transit`. Settled refunds become `refunded`.

**C6. `cancelFleekOrder(orderId, { feeGbp, reason })`.** Allowed at `accepted`, `dispatched`, or from a QC rejection.
- At `accepted`: release reservations (existing `cancelOrder` path).
- At `dispatched`: move the dispatched pieces to `returning_from_fleek`.
- If `feeGbp > 0`: Dr `MARKETPLACE_FEES`, Cr `FLEEK_RECEIVABLE`. It is cleared later as a `cancellation_fee` line on a payout.
- **No commission.**
- Stage becomes `cancelled`.

**C7. `markDelivered(orderId, deliveredAt)`.** From `in_transit` to `delivered`.

**C8. `recordPostDeliveryRefund(orderId, { amountGbp, stockComingBack: boolean, lines?, reason })`.**
- Create a `Refund` with `settledBy = fleek_deduction`.
- Post Dr `SALES_RETURNS`, Cr `FLEEK_RECEIVABLE`. It is cleared when it shows up as a deduction on a payout.
- If `stockComingBack` is false (the usual case), **do nothing to stock**. The cost was already taken as COGS at QC.
- If it is true, use the existing returns flow (`createReturnRequest` and the following steps).
- The stage stays `delivered`. The order shows a "refund pending deduction" flag until it is settled.

**C9. Auto close.** A daily job, plus a "Close now" button for managers:
- A `delivered` order with no open refund and no pieces still returning moves to `closed` once `deliveredAt + refundWindowDays` has passed.
- Wire it to the existing Vercel cron, protected by `CRON_SECRET` sent in the header only. Stop accepting it in the query string.

**C10. "Needs attention".** This is a derived list, not a stage. An order is in it if any of these is true:
- dispatched more than 5 days ago and still no QC result;
- returning pieces not received 14 days after QC;
- in `awaiting_payout` for more than 14 days;
- a payout was recorded with a difference, or the actual shipping was more than 20% above the estimate.

Make the day limits settings, with these as the defaults.

**C11. Routes** (in `salesRoutes.ts`, each with `requirePermission`):

| Route | Permission |
|---|---|
| `POST /sales/orders/:id/fleek/dispatch` | `order.dispatch` |
| `POST /sales/orders/:id/fleek/qc` | `order.dispatch` |
| `POST /sales/orders/:id/fleek/returned-pieces` | `return.process` |
| `POST /sales/orders/:id/fleek/cancel` | `order.create` |
| `POST /sales/orders/:id/fleek/delivered` | `order.dispatch` |
| `POST /sales/orders/:id/fleek/refund` | `refund.create` |
| `POST /finance/fleek-payouts` and `GET /finance/fleek-payouts` | `finance.payment` |
| `GET /finance/fleek-payouts/open-items` | `finance.payment` |

Also add `GET /sales/orders?stage=&search=&page=&pageSize=` with **real pagination** (it currently returns a fixed 200), and `GET /sales/orders/stage-counts`, which returns the count per tab.

## Part D: migrating existing orders

Write `backend/scripts/backfill-order-stage.ts`. It must be safe to run twice.
- For Fleek-channel orders, set `stage` from the old fields as well as possible:
  - cancelled → `cancelled`;
  - delivered with paid → `delivered`;
  - paid and dispatched → `in_transit`;
  - `qcStatus = approved` and not paid → `awaiting_payout`;
  - dispatched → `dispatched`;
  - otherwise → `accepted`.
- Set `originalOrderValue` and `commissionAmountLocked` from the current lines.
- **Don't post any ledger entries** for old orders. Instead, flag them `legacy = true` (add the field) so they appear under Needs attention with the note "Check this old order".
- Print a summary of how many orders went into each stage.

## Part E: worked example (use it as a test)

| Item | GBP |
|---|---|
| Order: 10 pieces at £20 | value £200 |
| Commission 15%, locked at acceptance | £30 |
| Custom bundle, estimated shipping | £12 |
| QC: 7 kept, 3 rejected | kept value £140 |
| Commission (stays on the full order) | £30 |
| Actual shipping at payout | £14 |
| **Expected payout: 140 − 30 − 14** | **£96** |

- The 3 rejected pieces go to "returning from Fleek", then back to saleable stock at their original cost once received.
- Later, a £20 refund after delivery, with stock not coming back: the next payout is £20 lower and shows a `refund_deduction` line of −£20.
- Another order is cancelled with a £5 fee: no commission, and the next payout shows a −£5 line.
- After all of this, the `FLEEK_RECEIVABLE` balance must be **zero**.

## Part F: screens (admin-web)

**F1. Sales Orders page: tabs.** Add tabs above the list, each with a count from `/stage-counts`:

| Tab | Shows | Button on each row |
|---|---|---|
| All | every order, with search | — |
| Accepted | stage `accepted` | **Dispatch** |
| Waiting QC | stage `dispatched` | **Enter QC result** |
| Awaiting payout | stage `awaiting_payout` | **Record payout** (opens the payout screen) |
| In transit | stage `in_transit` | **Mark delivered** |
| Delivered | stage `delivered` | **Add refund** |
| Refunds | open refunds, plus orders with pieces still returning | **Received back** / view |
| Cancelled | stage `cancelled` | — |
| Needs attention | the C10 list | open the order |

Remember the selected tab in the URL (`?tab=waiting_qc`), so the browser's Back button works. Use real pagination with 25 rows per page. Columns: order no, Fleek order ID, customer, pieces, value (GBP), days in this stage (amber once over the limit), next step.

**F2. New Fleek order form.**
- Channel defaults to Fleek. Currency becomes GBP automatically. Commission % fills from the channel and can be changed.
- **Fleek order ID is required**, and a duplicate is rejected with "This Fleek order is already entered as SO-xxxx". The index already exists in the schema.
- **Bundle type**: Custom (shows the estimated shipping field) or Direct (hides it).
- Quick customer pick, with "+ new" in a small popup.
- Lines: product, quantity, unit price, optional discount. **Hide** the grade requirement behind "More options"; the default is mixed grade.
- A live summary at the bottom: order value, commission, estimated shipping, **expected payout**.

**F3. Order detail page.**
- At the top: a **step bar**, Accepted → Dispatched → QC → Payout → In transit → Delivered → Closed, with the current step highlighted, and **one main "Next step" button**.
- The QC dialog: three choices. "Partly approved" shows each line with dispatched qty and a "kept" box; rejected is worked out automatically. Before saving it shows: "Revenue £140 · Commission £30 (full order) · 3 pieces coming back."
- Show the reserve / pick / amend-grade panels only to users with `order.grade_amend`, under an "Advanced" section that starts collapsed.
- Hide the old QC / payment / fulfilment dropdowns and the quick pop-up amounts for Fleek orders.

**F4. Fleek payouts page** (Finance → Fleek payouts).
- The user enters the payout date, the amount in GBP, and the account it arrived in.
- Open items are listed with tick boxes, plus an "actual shipping" box for custom bundle orders.
- A running total: "Selected £96.00 · Payout £96.00 · Difference £0.00". Saving is blocked unless the difference is zero, or the user adds an "other deduction" line with a note.

**F5. Labels.** Show human words everywhere ("Awaiting payout", not `awaiting_payout`). Put one helper, `labelFor(code)`, in `admin-web/src/lib/labels.ts`, and use it on every screen this plan touches.

## Part G: tests to add (backend, real Postgres test DB)

1. The Part E worked example end to end: every ledger entry is balanced, the expected payout is £96, and `FLEEK_RECEIVABLE` ends at zero.
2. Partly approved: commission stays at `commissionAmountLocked` (the full order). Revenue and COGS count kept pieces only.
3. Rejected pieces sit in `returning_from_fleek` at their original cost. Receiving them in two parts puts them back in saleable. Total stock value is unchanged.
4. Full QC rejection: no revenue, no commission, all pieces returning, stage `cancelled`.
5. Cancellation at `accepted` releases stock. Cancellation at `dispatched` moves the pieces to returning. The fee posts to `MARKETPLACE_FEES`. No commission either way.
6. Direct bundle: no shipping is ever posted. Custom bundle: the actual shipping is what posts, not the estimate.
7. FX: an order booked at rate 350 and paid out at 355 posts the difference to `FX_GAIN_LOSS`, and the PKR ledger stays balanced.
8. Payout validation: lines that don't add up to the amount are rejected with a 422 and a clear message.
9. Stage rules: an action from the wrong stage returns a 422, for example QC on an `accepted` order, or dispatching twice.
10. Refund after delivery with `fleek_deduction` and no stock coming back: no stock movement. It is cleared by the next payout.
11. Auto close: a delivered order past `refundWindowDays` with nothing open becomes `closed`. One with an open refund does not.
12. Part A: error-handler status codes; idempotency is per user and does not replay 5xx; the minimum price is checked after discount; tests refuse to run without `TEST_DATABASE_URL`.
13. The backfill script is safe to run twice and puts the sample old orders into the expected stages.

## Part H: not in this build (do later)

- Making the permanent delete reverse entries instead of erasing ledger and audit rows (`modules/admin/deletionService.ts`).
- Customer invoice PDF, trial balance, profit & loss, and balance sheet.
- FBR e-invoicing, if the business becomes sales-tax registered.
- Barcode labels, and the mobile app.

## Open points to confirm with the owner before go-live

- The accountant should confirm that **revenue at QC approval** (not at dispatch or delivery) and the FX treatment in C5 are acceptable.
- Which account Fleek's GBP payouts arrive in (Payoneer, a bank GBP account), so it can be set up as a GBP `PaymentMethodAccount`.
- Whether the default limits are right: QC 5 days, returns 14 days, payout 14 days, refund window 30 days.
