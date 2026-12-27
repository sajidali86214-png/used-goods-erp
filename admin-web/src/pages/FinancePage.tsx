import { Fragment, useRef, useState, type FormEvent } from "react";
import { useFetch } from "../api/useFetch";
import { api, ApiError } from "../api/client";
import { downloadCsv, toCsv } from "../lib/csv";
import { useDraft } from "../lib/useDraft";
import { DraftStatus } from "../components/DraftStatus";
import { useAuth } from "../auth/AuthContext";
import { PhotoCapture, PhotoThumbnails, type UploadedPhoto } from "../components/PhotoCapture";
import { labelFor } from "../lib/labels";

interface Account {
  id: string;
  label: string;
  currencyId: string;
  kind: string;
}
interface Currency {
  id: string;
  code: string;
}
interface ExpenseCategory {
  id: string;
  label: string;
}
interface Order {
  id: string;
  orderNumber: string;
  currencyId: string;
}

type FinanceTab = "expenses" | "expense-detail" | "receipts" | "balances" | "ledger" | "fleek-payouts";
const FINANCE_TABS: FinanceTab[] = ["expenses", "expense-detail", "receipts", "balances", "ledger", "fleek-payouts"];

export function FinancePage() {
  // Deep-linkable via ?tab=... (e.g. from the Sales Orders page's "Record
  // payout" action) without pulling in useSearchParams for the rest of this
  // page's own tab state, which stays local like every other tab here.
  const [tab, setTab] = useState<FinanceTab>(() => {
    const requested = new URLSearchParams(window.location.search).get("tab");
    return (FINANCE_TABS as string[]).includes(requested ?? "") ? (requested as FinanceTab) : "expenses";
  });
  const accounts = useFetch<Account[]>("/settings/accounts");
  const currencies = useFetch<Currency[]>("/settings/currencies");

  return (
    <div>
      <h1>Finance</h1>
      <div className="tabs">
        <button className={tab === "expenses" ? "active" : ""} onClick={() => setTab("expenses")}>
          Expenses
        </button>
        <button className={tab === "expense-detail" ? "active" : ""} onClick={() => setTab("expense-detail")}>
          Expense Detail
        </button>
        <button className={tab === "receipts" ? "active" : ""} onClick={() => setTab("receipts")}>
          Customer Receipts
        </button>
        <button className={tab === "balances" ? "active" : ""} onClick={() => setTab("balances")}>
          Account Balances
        </button>
        <button className={tab === "ledger" ? "active" : ""} onClick={() => setTab("ledger")}>
          Ledger
        </button>
        <button className={tab === "fleek-payouts" ? "active" : ""} onClick={() => setTab("fleek-payouts")}>
          Fleek Payouts
        </button>
      </div>

      {tab === "expenses" && (
        <>
          <ExpenseForm accounts={accounts.data ?? []} currencies={currencies.data ?? []} />
          <UnpaidExpensesPanel accounts={accounts.data ?? []} />
        </>
      )}
      {tab === "expense-detail" && <ExpenseDetailTab />}
      {tab === "receipts" && <ReceiptForm accounts={accounts.data ?? []} currencies={currencies.data ?? []} />}
      {tab === "balances" && <AccountBalances accounts={accounts.data ?? []} />}
      {tab === "ledger" && <LedgerTab accounts={accounts.data ?? []} />}
      {tab === "fleek-payouts" && <FleekPayoutsTab accounts={accounts.data ?? []} currencies={currencies.data ?? []} />}
    </div>
  );
}

interface StatementLine {
  id: string;
  postedAt: string;
  party: string | null;
  description: string;
  category: string | null;
  currencyId: string;
  amount: string;
  sourceDocumentType: string | null;
  sourceDocumentId: string | null;
  runningBalance: string;
}
interface Statement {
  account: { id: string; label: string; kind: string; currencyId: string };
  periodFrom: string | null;
  periodTo: string | null;
  openingBalance: string;
  closingBalance: string;
  moneyIn: string;
  moneyOut: string;
  lines: StatementLine[];
}

interface FleekOrderSettlement {
  orderId: string;
  orderNumber: string;
  bundleType: string | null;
  estimatedShipping: string | null;
  suggestedAmountGbp: string;
}
interface FleekRefundDeduction {
  orderId: string;
  orderNumber: string;
  refundId: string;
  suggestedAmountGbp: string;
}
interface FleekCancellationFee {
  orderId: string;
  orderNumber: string;
  suggestedAmountGbp: string;
}
interface FleekOpenItems {
  orderSettlements: FleekOrderSettlement[];
  refundDeductions: FleekRefundDeduction[];
  cancellationFees: FleekCancellationFee[];
}
interface FleekPayoutLine {
  id: string;
  orderId: string | null;
  type: string;
  amountGbp: string;
  expectedAmountGbp: string | null;
  differenceGbp: string | null;
  differenceReason: string | null;
  differenceSeenAt: string | null;
}
interface FleekPayout {
  id: string;
  payoutDate: string;
  amountGbp: string;
  reference: string | null;
  lines: FleekPayoutLine[];
}

function FleekPayoutsTab({ accounts, currencies }: { accounts: Account[]; currencies: Currency[] }) {
  const openItems = useFetch<FleekOpenItems>("/finance/fleek-payouts/open-items");
  const payouts = useFetch<FleekPayout[]>("/finance/fleek-payouts");
  const gbp = currencies.find((c) => c.code === "GBP");
  const gbpAccounts = accounts.filter((a) => a.currencyId === gbp?.id);

  const [payoutDate, setPayoutDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [amountGbp, setAmountGbp] = useState("");
  const [receivingAccountId, setReceivingAccountId] = useState("");
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  const [selectedSettlements, setSelectedSettlements] = useState<Set<string>>(new Set());
  const [settlementAmountByOrder, setSettlementAmountByOrder] = useState<Record<string, string>>({});
  const [settlementReasonByOrder, setSettlementReasonByOrder] = useState<Record<string, string>>({});
  const [shippingByOrder, setShippingByOrder] = useState<Record<string, string>>({});
  const [selectedRefunds, setSelectedRefunds] = useState<Set<string>>(new Set());
  const [selectedCancellations, setSelectedCancellations] = useState<Set<string>>(new Set());
  const [otherDeductions, setOtherDeductions] = useState<{ amountGbp: string; note: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const items = openItems.data ?? { orderSettlements: [], refundDeductions: [], cancellationFees: [] };

  function toggle(set: Set<string>, setSet: (s: Set<string>) => void, key: string) {
    const next = new Set(set);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setSet(next);
  }

  const lines: { orderId?: string; type: string; amountGbp: number; differenceReason?: string }[] = [];
  for (const s of items.orderSettlements) {
    if (!selectedSettlements.has(s.orderId)) continue;
    const enteredAmount = Number(settlementAmountByOrder[s.orderId] ?? s.suggestedAmountGbp);
    const differs = Math.abs(enteredAmount - Number(s.suggestedAmountGbp)) >= 0.005;
    lines.push({
      orderId: s.orderId,
      type: "order_settlement",
      amountGbp: enteredAmount,
      differenceReason: differs ? settlementReasonByOrder[s.orderId] : undefined,
    });
    const shipping = Number(shippingByOrder[s.orderId] ?? 0);
    if (s.bundleType === "custom" && shipping > 0) {
      lines.push({ orderId: s.orderId, type: "shipping", amountGbp: -shipping });
    }
  }
  for (const r of items.refundDeductions) {
    if (!selectedRefunds.has(r.refundId)) continue;
    lines.push({ orderId: r.orderId, type: "refund_deduction", amountGbp: Number(r.suggestedAmountGbp) });
  }
  for (const c of items.cancellationFees) {
    if (!selectedCancellations.has(c.orderId)) continue;
    lines.push({ orderId: c.orderId, type: "cancellation_fee", amountGbp: Number(c.suggestedAmountGbp) });
  }
  for (const d of otherDeductions) {
    if (Number(d.amountGbp) > 0) lines.push({ type: "other_deduction", amountGbp: -Number(d.amountGbp) });
  }

  const selectedTotal = lines.reduce((sum, l) => sum + l.amountGbp, 0);
  const payoutAmountNum = Number(amountGbp) || 0;
  const difference = payoutAmountNum - selectedTotal;
  const balanced = Math.abs(difference) < 0.005;
  const otherDeductionsMissingNote = otherDeductions.some((d) => Number(d.amountGbp) > 0 && !d.note.trim());
  const missingDifferenceReason = lines.some(
    (l) =>
      l.type === "order_settlement" &&
      !l.differenceReason &&
      items.orderSettlements.some((s) => s.orderId === l.orderId && Math.abs(l.amountGbp - Number(s.suggestedAmountGbp)) >= 0.005),
  );

  async function handleSubmit() {
    setError(null);
    setSuccess(null);
    setSubmitting(true);
    try {
      const otherNotes = otherDeductions
        .filter((d) => Number(d.amountGbp) > 0)
        .map((d) => `Other deduction £${d.amountGbp}: ${d.note}`);
      await api.post("/finance/fleek-payouts", {
        payoutDate: new Date(payoutDate).toISOString(),
        amountGbp: payoutAmountNum,
        receivingAccountId,
        reference: reference || undefined,
        notes: [notes, ...otherNotes].filter(Boolean).join(" | ") || undefined,
        lines,
      });
      setSuccess("Payout recorded.");
      setSelectedSettlements(new Set());
      setSelectedRefunds(new Set());
      setSelectedCancellations(new Set());
      setOtherDeductions([]);
      setShippingByOrder({});
      setSettlementAmountByOrder({});
      setSettlementReasonByOrder({});
      setAmountGbp("");
      setReference("");
      setNotes("");
      openItems.reload();
      payouts.reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not record this payout");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div>
      <div className="panel">
        <h3>Record a Fleek payout</h3>
        {error && <div className="error-banner">{error}</div>}
        {success && <div className="success-banner">{success}</div>}
        <div className="form-row">
          <div className="field">
            <label>Payout date</label>
            <input type="date" value={payoutDate} onChange={(e) => setPayoutDate(e.target.value)} />
          </div>
          <div className="field">
            <label>Amount (£)</label>
            <input type="number" min={0} step="0.01" value={amountGbp} onChange={(e) => setAmountGbp(e.target.value)} />
          </div>
          <div className="field">
            <label>Receiving account</label>
            <select value={receivingAccountId} onChange={(e) => setReceivingAccountId(e.target.value)}>
              <option value="">Select...</option>
              {gbpAccounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>Reference (optional)</label>
            <input value={reference} onChange={(e) => setReference(e.target.value)} />
          </div>
        </div>

        <h4>Open items</h4>
        {items.orderSettlements.length === 0 && items.refundDeductions.length === 0 && items.cancellationFees.length === 0 && (
          <p style={{ fontSize: 12, color: "var(--text-muted)" }}>Nothing open right now.</p>
        )}
        {items.orderSettlements.length > 0 && (
          <table>
            <thead>
              <tr>
                <th></th>
                <th>Order</th>
                <th>Settlement (£)</th>
                <th>Bundle</th>
                <th>Actual shipping (£)</th>
              </tr>
            </thead>
            <tbody>
              {items.orderSettlements.map((s) => {
                const entered = settlementAmountByOrder[s.orderId] ?? s.suggestedAmountGbp;
                const differs = Math.abs(Number(entered) - Number(s.suggestedAmountGbp)) >= 0.005;
                return (
                <tr key={s.orderId} style={differs ? { background: "rgba(245, 158, 11, 0.12)" } : undefined}>
                  <td>
                    <input
                      type="checkbox"
                      checked={selectedSettlements.has(s.orderId)}
                      onChange={() => toggle(selectedSettlements, setSelectedSettlements, s.orderId)}
                    />
                  </td>
                  <td>{s.orderNumber}</td>
                  <td>
                    <input
                      type="number"
                      style={{ width: 80 }}
                      step="0.01"
                      value={entered}
                      disabled={!selectedSettlements.has(s.orderId)}
                      onChange={(e) => setSettlementAmountByOrder((v) => ({ ...v, [s.orderId]: e.target.value }))}
                    />
                    <div style={{ fontSize: 11, color: "var(--text-muted)" }}>expected £{Number(s.suggestedAmountGbp).toFixed(2)}</div>
                    {differs && (
                      <input
                        placeholder="Reason for the difference"
                        style={{ width: 160, marginTop: 4 }}
                        value={settlementReasonByOrder[s.orderId] ?? ""}
                        onChange={(e) => setSettlementReasonByOrder((v) => ({ ...v, [s.orderId]: e.target.value }))}
                      />
                    )}
                  </td>
                  <td>{labelFor(s.bundleType)}</td>
                  <td>
                    {s.bundleType === "custom" && (
                      <input
                        type="number"
                        style={{ width: 80 }}
                        min={0}
                        step="0.01"
                        placeholder={s.estimatedShipping ? `est. ${Number(s.estimatedShipping).toFixed(2)}` : ""}
                        value={shippingByOrder[s.orderId] ?? ""}
                        onChange={(e) => setShippingByOrder((v) => ({ ...v, [s.orderId]: e.target.value }))}
                        disabled={!selectedSettlements.has(s.orderId)}
                      />
                    )}
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {items.refundDeductions.length > 0 && (
          <table style={{ marginTop: 8 }}>
            <thead>
              <tr>
                <th></th>
                <th>Order</th>
                <th>Refund deduction (£)</th>
              </tr>
            </thead>
            <tbody>
              {items.refundDeductions.map((r) => (
                <tr key={r.refundId}>
                  <td>
                    <input
                      type="checkbox"
                      checked={selectedRefunds.has(r.refundId)}
                      onChange={() => toggle(selectedRefunds, setSelectedRefunds, r.refundId)}
                    />
                  </td>
                  <td>{r.orderNumber}</td>
                  <td>{Number(r.suggestedAmountGbp).toFixed(2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {items.cancellationFees.length > 0 && (
          <table style={{ marginTop: 8 }}>
            <thead>
              <tr>
                <th></th>
                <th>Order</th>
                <th>Cancellation fee (£)</th>
              </tr>
            </thead>
            <tbody>
              {items.cancellationFees.map((c) => (
                <tr key={c.orderId}>
                  <td>
                    <input
                      type="checkbox"
                      checked={selectedCancellations.has(c.orderId)}
                      onChange={() => toggle(selectedCancellations, setSelectedCancellations, c.orderId)}
                    />
                  </td>
                  <td>{c.orderNumber}</td>
                  <td>{Number(c.suggestedAmountGbp).toFixed(2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        <h4>Other deductions</h4>
        {otherDeductions.map((d, i) => (
          <div key={i} className="form-row">
            <div className="field" style={{ maxWidth: 120 }}>
              <label>Amount (£)</label>
              <input
                type="number"
                min={0}
                step="0.01"
                value={d.amountGbp}
                onChange={(e) => setOtherDeductions((v) => v.map((x, j) => (j === i ? { ...x, amountGbp: e.target.value } : x)))}
              />
            </div>
            <div className="field">
              <label>Note (required)</label>
              <input
                value={d.note}
                onChange={(e) => setOtherDeductions((v) => v.map((x, j) => (j === i ? { ...x, note: e.target.value } : x)))}
              />
            </div>
            <button type="button" className="secondary" onClick={() => setOtherDeductions((v) => v.filter((_, j) => j !== i))}>
              Remove
            </button>
          </div>
        ))}
        <button type="button" className="secondary" onClick={() => setOtherDeductions((v) => [...v, { amountGbp: "", note: "" }])}>
          + Add other deduction
        </button>

        <div className="field" style={{ marginTop: 12 }}>
          <label>Notes (optional)</label>
          <input value={notes} onChange={(e) => setNotes(e.target.value)} />
        </div>

        <p style={{ marginTop: 12, fontWeight: balanced ? undefined : 700, color: balanced ? undefined : "var(--danger)" }}>
          Selected £{selectedTotal.toFixed(2)} · Payout £{payoutAmountNum.toFixed(2)} · Difference £{difference.toFixed(2)}
        </p>
        <button
          disabled={submitting || !balanced || !receivingAccountId || !amountGbp || lines.length === 0 || otherDeductionsMissingNote || missingDifferenceReason}
          onClick={handleSubmit}
        >
          {submitting ? "Saving..." : "Record payout"}
        </button>
      </div>

      <div className="panel">
        <h3>Past payouts</h3>
        <table>
          <thead>
            <tr>
              <th>Date</th>
              <th>Amount (£)</th>
              <th>Reference</th>
              <th>Lines</th>
            </tr>
          </thead>
          <tbody>
            {payouts.data?.map((p) => (
              <tr key={p.id}>
                <td>{new Date(p.payoutDate).toLocaleDateString()}</td>
                <td>{Number(p.amountGbp).toFixed(2)}</td>
                <td>{p.reference ?? "—"}</td>
                <td>
                  {p.lines.length}
                  {p.lines.some((l) => l.differenceGbp && Number(l.differenceGbp) !== 0 && !l.differenceSeenAt) && (
                    <span className="badge" style={{ marginLeft: 6, background: "rgba(245, 158, 11, 0.15)", color: "#b45309" }}>
                      difference
                    </span>
                  )}
                  {p.lines
                    .filter((l) => l.differenceGbp && Number(l.differenceGbp) !== 0)
                    .map((l) => (
                      <div key={l.id} style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 4 }}>
                        £{Number(l.differenceGbp).toFixed(2)} vs expected £{Number(l.expectedAmountGbp).toFixed(2)} — {l.differenceReason}
                        {!l.differenceSeenAt && (
                          <button
                            className="secondary"
                            style={{ marginLeft: 6, fontSize: 11, padding: "1px 6px" }}
                            onClick={async () => {
                              await api.post(`/finance/fleek-payout-lines/${l.id}/difference-seen`, {});
                              payouts.reload();
                            }}
                          >
                            Seen
                          </button>
                        )}
                      </div>
                    ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function LedgerTab({ accounts }: { accounts: Account[] }) {
  const [accountId, setAccountId] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [partyFilter, setPartyFilter] = useState("");
  const [typeFilter, setTypeFilter] = useState("");

  const query = new URLSearchParams();
  if (from) query.set("from", from);
  if (to) query.set("to", to);
  const statement = useFetch<Statement>(
    accountId ? `/finance/accounts/${accountId}/statement${query.toString() ? `?${query.toString()}` : ""}` : null,
    [accountId, from, to],
  );

  const types = [...new Set((statement.data?.lines ?? []).map((l) => l.sourceDocumentType).filter(Boolean))] as string[];
  const filteredLines = (statement.data?.lines ?? []).filter((l) => {
    if (partyFilter && !(l.party ?? "").toLowerCase().includes(partyFilter.toLowerCase())) return false;
    if (typeFilter && l.sourceDocumentType !== typeFilter) return false;
    return true;
  });

  function handleDownload() {
    if (!statement.data) return;
    const csv = toCsv(filteredLines, [
      { header: "Date", value: (l) => new Date(l.postedAt).toISOString().slice(0, 10) },
      { header: "Party", value: (l) => l.party ?? "" },
      { header: "Description", value: (l) => l.description },
      { header: "Category", value: (l) => l.category ?? "" },
      { header: "Amount", value: (l) => l.amount },
      { header: "Running balance", value: (l) => l.runningBalance },
      { header: "Source", value: (l) => `${l.sourceDocumentType ?? ""} ${l.sourceDocumentId ?? ""}` },
    ]);
    downloadCsv(`${statement.data.account.label}-statement-${new Date().toISOString().slice(0, 10)}.csv`, csv);
  }

  return (
    <div className="panel">
      <h3>Account statement</h3>
      <div className="form-row">
        <div className="field">
          <label>Account</label>
          <select value={accountId} onChange={(e) => setAccountId(e.target.value)} required>
            <option value="">Select...</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label} ({a.kind})
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label>From</label>
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </div>
        <div className="field">
          <label>To</label>
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </div>
        <div className="field">
          <label>Party contains</label>
          <input value={partyFilter} onChange={(e) => setPartyFilter(e.target.value)} placeholder="e.g. a customer or supplier name" />
        </div>
        <div className="field">
          <label>Type</label>
          <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)}>
            <option value="">All</option>
            {types.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </div>
      </div>

      {!accountId && <p style={{ color: "var(--text-muted)" }}>Select an account to see its statement.</p>}
      {statement.loading && <p>Loading...</p>}
      {statement.data && (
        <>
          <div className="stat-grid" style={{ marginBottom: 16 }}>
            <div className="stat-tile">
              <div className="value">{Number(statement.data.openingBalance).toLocaleString()}</div>
              <div className="label">Opening balance</div>
            </div>
            <div className="stat-tile">
              <div className="value">{Number(statement.data.moneyIn).toLocaleString()}</div>
              <div className="label">Money in</div>
            </div>
            <div className="stat-tile">
              <div className="value">{Number(statement.data.moneyOut).toLocaleString()}</div>
              <div className="label">Money out</div>
            </div>
            <div className="stat-tile">
              <div className="value">{Number(statement.data.closingBalance).toLocaleString()}</div>
              <div className="label">Closing balance</div>
            </div>
          </div>
          <button className="secondary" onClick={handleDownload} disabled={filteredLines.length === 0} style={{ marginBottom: 8 }}>
            Download statement CSV
          </button>
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th>Party</th>
                <th>Description</th>
                <th>Category</th>
                <th>Amount</th>
                <th>Running balance</th>
              </tr>
            </thead>
            <tbody>
              {filteredLines.map((l) => (
                <tr key={l.id}>
                  <td>{new Date(l.postedAt).toLocaleDateString()}</td>
                  <td>{l.party ?? "—"}</td>
                  <td>{l.description}</td>
                  <td>{l.category ?? "—"}</td>
                  <td style={{ color: Number(l.amount) < 0 ? "var(--danger, #b91c1c)" : undefined }}>{Number(l.amount).toLocaleString()}</td>
                  <td>{Number(l.runningBalance).toLocaleString()}</td>
                </tr>
              ))}
              {filteredLines.length === 0 && (
                <tr>
                  <td colSpan={6}>No transactions match these filters.</td>
                </tr>
              )}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}

interface ExpenseDraft {
  categoryId: string;
  accountId: string;
  currencyId: string;
  amount: string;
  paymentStatus: "paid" | "unpaid";
  description: string;
}
function emptyExpenseDraft(): ExpenseDraft {
  return { categoryId: "", accountId: "", currencyId: "", amount: "", paymentStatus: "paid", description: "" };
}

function ExpenseForm({ accounts, currencies }: { accounts: Account[]; currencies: Currency[] }) {
  const { has } = useAuth();
  const categories = useFetch<ExpenseCategory[]>("/settings/expense-categories");
  const [draft, setDraft, clearDraft, draftSavedAt] = useDraft<ExpenseDraft>("new-expense", emptyExpenseDraft());
  const { categoryId, accountId, currencyId, amount, paymentStatus, description } = draft;
  const setDescription = (v: string) => setDraft((d) => ({ ...d, description: v }));
  const setCategoryId = (v: string) => setDraft((d) => ({ ...d, categoryId: v }));
  const setAccountId = (v: string) => setDraft((d) => ({ ...d, accountId: v }));
  const setCurrencyId = (v: string) => setDraft((d) => ({ ...d, currencyId: v }));
  const setAmount = (v: string) => setDraft((d) => ({ ...d, amount: v }));
  const setPaymentStatus = (v: "paid" | "unpaid") => setDraft((d) => ({ ...d, paymentStatus: v }));
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [showNewCategory, setShowNewCategory] = useState(false);
  const [newCategoryLabel, setNewCategoryLabel] = useState("");
  const [addingCategory, setAddingCategory] = useState(false);
  const [receipt, setReceipt] = useState<UploadedPhoto | null>(null);

  async function handleAddCategory() {
    if (!newCategoryLabel.trim()) return;
    setAddingCategory(true);
    setError(null);
    try {
      const created = await api.post<ExpenseCategory>("/settings/expense-categories", { label: newCategoryLabel.trim() });
      await categories.reload();
      setCategoryId(created.id);
      setNewCategoryLabel("");
      setShowNewCategory(false);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not add category");
    } finally {
      setAddingCategory(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSuccess(null);
    try {
      await api.post<{ id: string }>("/finance/expenses", {
        date: new Date().toISOString(),
        payeeType: "other",
        categoryId,
        currencyId,
        amount: Number(amount),
        paymentStatus,
        accountId,
        description: description || undefined,
        receiptMediaAssetId: receipt?.id,
      });
      setSuccess(
        paymentStatus === "paid"
          ? "Expense recorded and posted to the ledger."
          : "Unpaid expense recorded — posted to Accounts Payable, no cash moved yet.",
      );
      clearDraft();
      setReceipt(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not record expense");
    }
  }

  return (
    <form className="panel" onSubmit={handleSubmit}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <h3 style={{ margin: 0 }}>Record an expense</h3>
        <DraftStatus lastSavedAt={draftSavedAt} />
      </div>
      {error && <div className="error-banner">{error}</div>}
      {success && <div className="success-banner">{success}</div>}
      <div className="form-row">
        <div className="field">
          <label>Category</label>
          <select value={categoryId} onChange={(e) => setCategoryId(e.target.value)} required>
            <option value="">Select...</option>
            {categories.data?.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
          </select>
          {has("settings.manage") && (
            <button
              type="button"
              className="secondary"
              style={{ marginTop: 6, fontSize: 12, padding: "3px 8px" }}
              onClick={() => setShowNewCategory((v) => !v)}
            >
              {showNewCategory ? "Cancel" : "+ Add new category"}
            </button>
          )}
          {showNewCategory && (
            <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
              <input
                value={newCategoryLabel}
                onChange={(e) => setNewCategoryLabel(e.target.value)}
                placeholder="e.g. Vehicle Maintenance"
                style={{ flex: 1 }}
              />
              <button type="button" disabled={addingCategory || !newCategoryLabel.trim()} onClick={handleAddCategory}>
                {addingCategory ? "Adding..." : "Add"}
              </button>
            </div>
          )}
        </div>
        <div className="field">
          <label>Status</label>
          <select value={paymentStatus} onChange={(e) => setPaymentStatus(e.target.value as "paid" | "unpaid")}>
            <option value="paid">Already paid</option>
            <option value="unpaid">Unpaid (payable) — owed but not paid yet</option>
          </select>
        </div>
      </div>
      <div className="form-row">
        <div className="field">
          <label>{paymentStatus === "paid" ? "Paid from account" : "Account it will be paid from"}</label>
          <select value={accountId} onChange={(e) => setAccountId(e.target.value)} required>
            <option value="">Select...</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label>Currency</label>
          <select value={currencyId} onChange={(e) => setCurrencyId(e.target.value)} required>
            <option value="">Select...</option>
            {currencies.map((c) => (
              <option key={c.id} value={c.id}>
                {c.code}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label>Amount</label>
          <input type="number" value={amount} onChange={(e) => setAmount(e.target.value)} required min={0} step="0.01" />
        </div>
      </div>
      <div className="field">
        <label>Detail — what/who this was for</label>
        <input
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="e.g. Kashaf's salary, shipping for SO-0042, generator fuel"
        />
      </div>
      <div className="field">
        <label>Receipt / invoice (optional)</label>
        <PhotoCapture kind="attachment" label={receipt ? "Replace photo" : "Attach receipt photo"} onUploaded={setReceipt} />
        <PhotoThumbnails photos={receipt ? [receipt] : []} onRemove={() => setReceipt(null)} />
      </div>
      <button type="submit">{paymentStatus === "paid" ? "Record expense" : "Record as unpaid"}</button>
    </form>
  );
}

interface UnpaidExpense {
  id: string;
  date: string;
  amount: string;
  currencyId: string;
  categoryId: string;
  description: string | null;
}

function UnpaidExpensesPanel({ accounts }: { accounts: Account[] }) {
  const unpaid = useFetch<UnpaidExpense[]>("/finance/expenses?paymentStatus=unpaid");
  const categories = useFetch<ExpenseCategory[]>("/settings/expense-categories");
  const categoryLabel = (id: string) => categories.data?.find((c) => c.id === id)?.label ?? id;
  const [payingAccountId, setPayingAccountId] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function handleSettle(id: string) {
    const accountId = payingAccountId[id];
    if (!accountId) return;
    setError(null);
    setBusyId(id);
    try {
      await api.post(`/finance/expenses/${id}/settle`, { payingAccountId: accountId });
      unpaid.reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not settle this expense");
    } finally {
      setBusyId(null);
    }
  }

  if (!unpaid.data || unpaid.data.length === 0) return null;

  return (
    <div className="panel" style={{ marginTop: 16 }}>
      <h3 style={{ marginTop: 0 }}>Unpaid expenses (payable)</h3>
      {error && <div className="error-banner">{error}</div>}
      <table>
        <thead>
          <tr>
            <th>Date</th>
            <th>Category</th>
            <th>Detail</th>
            <th>Amount</th>
            <th>Settle from</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {unpaid.data.map((e) => (
            <tr key={e.id}>
              <td>{new Date(e.date).toLocaleDateString()}</td>
              <td>{categoryLabel(e.categoryId)}</td>
              <td>{e.description ?? "—"}</td>
              <td>{Number(e.amount).toLocaleString()}</td>
              <td>
                <select
                  value={payingAccountId[e.id] ?? ""}
                  onChange={(ev) => setPayingAccountId((prev) => ({ ...prev, [e.id]: ev.target.value }))}
                >
                  <option value="">Select account...</option>
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.label}
                    </option>
                  ))}
                </select>
              </td>
              <td>
                <button disabled={!payingAccountId[e.id] || busyId === e.id} onClick={() => handleSettle(e.id)}>
                  {busyId === e.id ? "..." : "Mark paid"}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

interface ExpenseDetail {
  id: string;
  date: string;
  amount: string;
  currencyId: string;
  categoryId: string;
  paymentStatus: string;
  description: string | null;
  account: { label: string };
  receiptUrl: string | null;
}

function ExpenseDetailTab() {
  const expenses = useFetch<ExpenseDetail[]>("/finance/expenses");
  const categories = useFetch<ExpenseCategory[]>("/settings/expense-categories");
  const categoryLabel = (id: string) => categories.data?.find((c) => c.id === id)?.label ?? id;

  return (
    <div className="panel">
      <h3 style={{ marginTop: 0 }}>All expenses</h3>
      {expenses.loading && <p>Loading...</p>}
      {expenses.data && expenses.data.length === 0 && <p style={{ color: "var(--text-muted)" }}>No expenses recorded yet.</p>}
      {expenses.data && expenses.data.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Date</th>
              <th>Category</th>
              <th>Detail</th>
              <th>Amount</th>
              <th>Status</th>
              <th>Account</th>
              <th>Receipt</th>
            </tr>
          </thead>
          <tbody>
            {expenses.data.map((e) => (
              <tr key={e.id}>
                <td>{new Date(e.date).toLocaleDateString()}</td>
                <td>{categoryLabel(e.categoryId)}</td>
                <td>{e.description ?? "—"}</td>
                <td>{Number(e.amount).toLocaleString()}</td>
                <td><span className="badge">{e.paymentStatus}</span></td>
                <td>{e.account.label}</td>
                <td>
                  {e.receiptUrl ? (
                    <a href={e.receiptUrl} target="_blank" rel="noreferrer">
                      View
                    </a>
                  ) : (
                    <span style={{ color: "var(--text-muted)" }}>—</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function ReceiptForm({ accounts, currencies }: { accounts: Account[]; currencies: Currency[] }) {
  const orders = useFetch<Order[]>("/sales/orders");
  const [orderId, setOrderId] = useState("");
  const [destinationAccountId, setDestinationAccountId] = useState("");
  const [currencyId, setCurrencyId] = useState("");
  const [amount, setAmount] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSuccess(null);
    try {
      const rate = await api.post<{ id: string }>("/finance/exchange-rates", {
        fromCurrencyId: currencyId,
        toCurrencyId: currencyId,
        rate: 1,
        source: "admin-web manual entry",
      });
      await api.post("/finance/receipts", {
        currencyId,
        amount: Number(amount),
        receivedAt: new Date().toISOString(),
        destinationAccountId,
        exchangeRateSnapshotId: rate.id,
        allocations: [{ orderId, amount: Number(amount) }],
      });
      setSuccess("Receipt recorded.");
      setAmount("");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not record receipt");
    }
  }

  return (
    <form className="panel" onSubmit={handleSubmit}>
      <h3>Record a customer receipt</h3>
      {error && <div className="error-banner">{error}</div>}
      {success && <div className="success-banner">{success}</div>}
      <div className="form-row">
        <div className="field">
          <label>Order</label>
          <select value={orderId} onChange={(e) => setOrderId(e.target.value)} required>
            <option value="">Select...</option>
            {orders.data?.map((o) => (
              <option key={o.id} value={o.id}>
                {o.orderNumber}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label>Destination account</label>
          <select value={destinationAccountId} onChange={(e) => setDestinationAccountId(e.target.value)} required>
            <option value="">Select...</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="form-row">
        <div className="field">
          <label>Currency</label>
          <select value={currencyId} onChange={(e) => setCurrencyId(e.target.value)} required>
            <option value="">Select...</option>
            {currencies.map((c) => (
              <option key={c.id} value={c.id}>
                {c.code}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label>Amount received</label>
          <input type="number" value={amount} onChange={(e) => setAmount(e.target.value)} required min={0} step="0.01" />
        </div>
      </div>
      <p style={{ color: "var(--text-muted)", fontSize: 12 }}>
        A 1:1 indicative rate is locked automatically for same-currency receipts. For foreign-currency receipts, lock the actual rate via Settings first.
      </p>
      <button type="submit">Record receipt</button>
    </form>
  );
}

function AccountBalances({ accounts }: { accounts: Account[] }) {
  const { has } = useAuth();
  const [adjustingId, setAdjustingId] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  return (
    <div className="panel">
      <table>
        <thead>
          <tr>
            <th>Account</th>
            <th>Kind</th>
            <th>Balance</th>
            {has("finance.adjust") && <th></th>}
          </tr>
        </thead>
        <tbody>
          {accounts.map((a) => (
            <Fragment key={a.id}>
              <BalanceRow
                account={a}
                reloadKey={reloadKey}
                canAdjust={has("finance.adjust")}
                onAdjustClick={() => setAdjustingId((v) => (v === a.id ? null : a.id))}
              />
              {adjustingId === a.id && (
                <tr>
                  <td colSpan={4} style={{ background: "var(--panel-alt, #f6f7f9)" }}>
                    <ManualAdjustmentForm
                      account={a}
                      accounts={accounts}
                      onCancel={() => setAdjustingId(null)}
                      onPosted={() => {
                        setAdjustingId(null);
                        setReloadKey((k) => k + 1);
                      }}
                    />
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function BalanceRow({
  account,
  reloadKey,
  canAdjust,
  onAdjustClick,
}: {
  account: Account;
  reloadKey: number;
  canAdjust: boolean;
  onAdjustClick: () => void;
}) {
  const balance = useFetch<{ balance: string }>(`/finance/accounts/${account.id}/balance`, [reloadKey]);
  return (
    <tr>
      <td>{account.label}</td>
      <td>{account.kind}</td>
      <td>{balance.data ? Number(balance.data.balance).toLocaleString() : "..."}</td>
      {canAdjust && (
        <td>
          <button className="secondary" onClick={onAdjustClick}>
            Adjust
          </button>
        </td>
      )}
    </tr>
  );
}

function ManualAdjustmentForm({
  account,
  accounts,
  onCancel,
  onPosted,
}: {
  account: Account;
  accounts: Account[];
  onCancel: () => void;
  onPosted: () => void;
}) {
  const [direction, setDirection] = useState<"debit" | "credit">("debit");
  const [amount, setAmount] = useState("");
  const [counterAccountId, setCounterAccountId] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // Generated once when this form mounts (opening it fresh gets a new key),
  // then reused across retries of the SAME submission — a double-click or a
  // retry-after-network-error reuses this key and hits the server's
  // already-posted guard instead of posting twice.
  const idempotencyKey = useRef(crypto.randomUUID());

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await api.post(`/finance/accounts/${account.id}/adjust`, {
        counterAccountId,
        direction,
        amount: Number(amount),
        currencyId: account.currencyId,
        reason,
        idempotencyKey: idempotencyKey.current,
      });
      onPosted();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not post this adjustment");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form className="panel" onSubmit={handleSubmit} style={{ margin: 0 }}>
      <h4 style={{ marginTop: 0 }}>Adjust "{account.label}"</h4>
      <p style={{ color: "var(--text-muted)", fontSize: 12 }}>
        Posts a real, balanced correction entry — never edits a stored balance directly. Pick the other account the difference is offset
        against (e.g. Owner's Equity for an opening-balance correction).
      </p>
      {error && <div className="error-banner">{error}</div>}
      <div className="form-row">
        <div className="field">
          <label>Direction on "{account.label}"</label>
          <select value={direction} onChange={(e) => setDirection(e.target.value as "debit" | "credit")}>
            <option value="debit">Debit (increase if asset/expense)</option>
            <option value="credit">Credit (increase if liability/equity/revenue)</option>
          </select>
        </div>
        <div className="field">
          <label>Amount</label>
          <input type="number" min={0} step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} required />
        </div>
        <div className="field">
          <label>Offset against</label>
          <select value={counterAccountId} onChange={(e) => setCounterAccountId(e.target.value)} required>
            <option value="">Select...</option>
            {accounts
              .filter((a) => a.id !== account.id)
              .map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                </option>
              ))}
          </select>
        </div>
      </div>
      <div className="field">
        <label>Reason (required, audited)</label>
        <input value={reason} onChange={(e) => setReason(e.target.value)} required />
      </div>
      <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
        <button type="submit" disabled={submitting || !counterAccountId || !reason || Number(amount) <= 0}>
          {submitting ? "Posting..." : "Post adjustment"}
        </button>
        <button type="button" className="secondary" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
