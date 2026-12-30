import { useState, type FormEvent } from "react";
import { useParams, useNavigate, Link } from "react-router-dom";
import { useAuth } from "../auth/AuthContext";
import { useFetch } from "../api/useFetch";
import { api, ApiError } from "../api/client";
import { labelFor } from "../lib/labels";

interface Grade {
  id: string;
  code: string;
  label: string;
}

interface Reservation {
  id: string;
  costLayerId: string;
  gradeId: string;
  binId: string;
  quantity: string;
  status: string;
}
interface PickAllocation {
  id: string;
  costLayerId: string;
  gradeId: string;
  binId: string;
  pickedQty: string;
}
interface OrderLine {
  id: string;
  productId: string;
  product: { skuCode: string; name: string };
  quantity: string;
  unitPrice: string | null;
  discount: string | null;
  discountType: "percentage" | "fixed" | null;
  discountValue: string | null;
  gradeRequirementType: string;
  allowedGradeIds: string[];
  exactGradeQuantities: Record<string, number> | null;
  reservations: Reservation[];
  pickAllocations: PickAllocation[];
}
interface ShipmentLine {
  id: string;
  orderLineId: string;
  pickAllocationId: string | null;
  quantity: string;
}
interface QcResultLineData {
  id: string;
  orderLineId: string;
  dispatchedQty: string;
  keptQty: string;
  rejectedQty: string;
  receivedBackQty: string;
}
interface FleekReturnBatchData {
  id: string;
  orderLineId: string;
  costLayerId: string;
  qty: string;
  receivedQty: string;
  source: "qc_rejection" | "cancellation";
}
interface Shipment {
  id: string;
  courier: string | null;
  status: string;
  lines: ShipmentLine[];
}
interface CostSummary {
  totalQuantity: string;
  discountTotal: string;
  subtotal: string;
  shippingTotal: string;
  commissionBase: string;
  commissionAmount: string;
  netTotal: string;
}
interface DeliveryProgress {
  state: "Not Started" | "QC Pending" | "Ready to Dispatch" | "Partially Delivered" | "Delivered";
  deliveredQuantity: string;
  totalQuantity: string;
}
interface OrderDetail {
  id: string;
  orderNumber: string;
  externalOrderId: string | null;
  status: string;
  fulfilmentStatus: string;
  paymentStatus: string;
  qcStatus: string;
  channelId: string;
  currencyId: string;
  shippingPerUnit: string | null;
  commissionType: "percentage" | "fixed" | null;
  commissionValue: string | null;
  notes: string | null;
  customer: { id: string; name: string };
  lines: OrderLine[];
  shipments: Shipment[];
  costSummary: CostSummary;
  // Always derived server-side from real transactions — never a free-form
  // label a user can set to anything (see salesOrderService.ts's
  // deriveOrderStatus/deriveDeliveryProgress/derivePaymentStatusDisplay).
  orderStatus: string;
  deliveryProgress: DeliveryProgress;
  paymentStatusDisplay: string;
  // Fleek flow (docs/06-fleek-order-flow.md) — null/absent for every other channel.
  stage: string;
  bundleType: "custom" | "direct" | null;
  originalOrderValue: string | null;
  commissionPct: string | null;
  commissionAmountLocked: string | null;
  estimatedShipping: string | null;
  actualShipping: string | null;
  shippingReviewedAt: string | null;
  qcResult: "all_approved" | "partly_approved" | "rejected" | null;
  deliveredAt: string | null;
  closedAt: string | null;
  legacy: boolean;
  qcResultLines: QcResultLineData[];
  fleekReturnBatches: FleekReturnBatchData[];
  channelFlowType: string | null;
  channelLabel: string | null;
}
interface PaymentSummary {
  nativeAmountDue: string;
  nativeCurrencyId: string;
  needsExchangeRate: boolean;
  amountDue: string | null;
  amountReceived: string;
  outstanding: string | null;
}
interface Channel {
  id: string;
  code: string;
  label: string;
}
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
interface Bin {
  id: string;
  code: string;
  label: string;
}

interface AllocationCandidate {
  costLayerId: string;
  gradeId: string;
  binId: string;
  quantity: string;
}

export function SalesOrderDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { has } = useAuth();
  const order = useFetch<OrderDetail>(`/sales/orders/${id}`);
  const grades = useFetch<Grade[]>("/settings/grades");
  const currencies = useFetch<Currency[]>("/settings/currencies");
  const accounts = useFetch<Account[]>("/settings/accounts");
  const paymentSummary = useFetch<PaymentSummary>(`/sales/orders/${id}/payment-summary`, [id]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);

  if (order.loading) return <p>Loading...</p>;
  if (!order.data) return <p>Order not found.</p>;
  const o = order.data;
  const isFleek = o.channelFlowType === "fleek";
  function reloadAll() {
    order.reload();
    paymentSummary.reload();
  }

  function alreadyPicked(line: OrderLine): number {
    return line.pickAllocations.reduce((sum, p) => sum + Number(p.pickedQty), 0);
  }

  function pickedForGrade(line: OrderLine, gradeId: string): number {
    return line.pickAllocations.filter((p) => p.gradeId === gradeId).reduce((sum, p) => sum + Number(p.pickedQty), 0);
  }

  async function handlePickGrade(line: OrderLine, gradeId: string, qty: number) {
    setError(null);
    setBusy(`${line.id}-${gradeId}`);
    try {
      const { candidates } = await api.post<{ candidates: AllocationCandidate[] }>("/sales/allocations/suggest", {
        productId: line.productId,
        quantity: qty,
        allowedGradeIds: [gradeId],
      });
      if (candidates.length === 0) {
        throw new ApiError(409, { error: `No saleable stock available in that grade` });
      }
      for (const c of candidates) {
        await api.post("/sales/reservations", {
          orderLineId: line.id,
          costLayerId: c.costLayerId,
          gradeId: c.gradeId,
          binId: c.binId,
          quantity: Number(c.quantity),
        });
        await api.post("/sales/picks", {
          orderLineId: line.id,
          costLayerId: c.costLayerId,
          gradeId: c.gradeId,
          binId: c.binId,
          quantity: Number(c.quantity),
        });
      }
      order.reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not pick that grade");
    } finally {
      setBusy(null);
    }
  }

  async function handleAmend(line: OrderLine, addAllowedGradeId: string, reason: string) {
    setError(null);
    try {
      await api.post(`/sales/order-lines/${line.id}/amend-grade`, { addAllowedGradeId, reason });
      order.reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not amend grade requirement");
    }
  }

  async function handleFulfillLine(line: OrderLine) {
    setError(null);
    setBusy(line.id);
    try {
      const remaining = Number(line.quantity) - alreadyPicked(line);
      if (remaining <= 0) return;

      // Only reachable for gradeRequirementType "none" — the Fulfil button below is gated to that case.
      const { candidates } = await api.post<{ candidates: AllocationCandidate[] }>("/sales/allocations/suggest", {
        productId: line.productId,
        quantity: remaining,
      });

      for (const c of candidates) {
        await api.post("/sales/reservations", {
          orderLineId: line.id,
          costLayerId: c.costLayerId,
          gradeId: c.gradeId,
          binId: c.binId,
          quantity: Number(c.quantity),
        });
        await api.post("/sales/picks", {
          orderLineId: line.id,
          costLayerId: c.costLayerId,
          gradeId: c.gradeId,
          binId: c.binId,
          quantity: Number(c.quantity),
        });
      }
      order.reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not fulfil line");
    } finally {
      setBusy(null);
    }
  }

  async function handleDelete() {
    if (!window.confirm(`Permanently delete order ${o.orderNumber}? This cannot be undone — it removes every shipment, payment, and ledger entry tied to it.`)) return;
    setError(null);
    setBusy("delete");
    try {
      await api.delete(`/sales/orders/${id}`);
      navigate("/sales");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not delete this order");
      setBusy(null);
    }
  }

  async function handleDispatchPick(pick: PickAllocation) {
    setError(null);
    setBusy(pick.id);
    try {
      await api.post("/sales/dispatches", { pickAllocationId: pick.id, quantity: Number(pick.pickedQty) });
      order.reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not dispatch");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div>
      <p>
        <Link to="/sales">← Back to orders</Link>
      </p>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <h1>{o.orderNumber}</h1>
        <div style={{ display: "flex", gap: 8 }}>
          {!isFleek && o.paymentStatus === "unpaid" && has("order.create") && !editing && (
            <button onClick={() => setEditing(true)}>Edit order</button>
          )}
          {has("record.delete") && (
            <button className="secondary" onClick={handleDelete} disabled={busy === "delete"}>
              {busy === "delete" ? "Deleting..." : "Delete order"}
            </button>
          )}
        </div>
      </div>
      {o.externalOrderId && (
        <p style={{ color: "var(--text-muted)", fontSize: 13 }}>
          {isFleek ? "Fleek order ID" : "Platform order #"}: {o.externalOrderId}
        </p>
      )}
      {isFleek ? (
        <p>
          <Link to={`/customers/${o.customer.id}`}>{o.customer.name}</Link> · {o.channelLabel ?? "Fleek"}
          {o.legacy && (
            <span className="badge" style={{ marginLeft: 8 }}>
              legacy
            </span>
          )}
        </p>
      ) : (
        <p>
          <Link to={`/customers/${o.customer.id}`}>{o.customer.name}</Link> · <span className="badge">{o.orderStatus}</span> ·{" "}
          <span className="badge">{o.deliveryProgress.state}</span> ({Number(o.deliveryProgress.deliveredQuantity)}/
          {Number(o.deliveryProgress.totalQuantity)} pcs) · <span className="badge">{o.paymentStatusDisplay}</span>
        </p>
      )}
      <p style={{ fontSize: 12, color: "var(--text-muted)" }}>
        Returns and refunds for this order are tracked in the <Link to="/returns">Returns module</Link> — search for order #{o.orderNumber}.
      </p>
      {!isFleek && o.paymentStatus !== "unpaid" && (
        <p style={{ fontSize: 12, color: "var(--text-muted)" }}>
          This order's financial terms (price, discount, shipping, commission) can no longer be edited — payment has already been received against it.
          Status below can still be updated any time.
        </p>
      )}
      {error && <div className="error-banner">{error}</div>}

      {isFleek ? (
        <FleekOrderPanel order={o} canAct={has("order.dispatch")} canRefund={has("refund.create")} onChanged={reloadAll} />
      ) : (
        <>
          {has("order.create") && (
            <OrderStatusPanel
              order={o}
              onChanged={() => {
                order.reload();
                paymentSummary.reload();
              }}
            />
          )}

          {has("order.create") && o.orderStatus !== "Cancelled" && o.orderStatus !== "Closed" && (
            <CancelOrderPanel
              order={o}
              accounts={accounts.data ?? []}
              onCancelled={() => {
                order.reload();
                paymentSummary.reload();
              }}
            />
          )}
        </>
      )}

      {!isFleek && (
      <div className="panel">
        <h3>Payment</h3>
        {paymentSummary.data && !paymentSummary.data.needsExchangeRate && (
          <p>
            Received <strong>{Number(paymentSummary.data.amountReceived).toLocaleString()}</strong> PKR of{" "}
            <strong>{Number(paymentSummary.data.amountDue).toLocaleString()}</strong> PKR due
            {Number(paymentSummary.data.outstanding) > 0 && ` — outstanding ${Number(paymentSummary.data.outstanding).toLocaleString()} PKR`}
          </p>
        )}
        <p style={{ fontSize: 12, color: "var(--text-muted)" }}>
          {Number(o.costSummary.discountTotal) > 0 && `Discount ${Number(o.costSummary.discountTotal).toLocaleString()} → `}
          Subtotal {Number(o.costSummary.subtotal).toLocaleString()} − shipping {Number(o.costSummary.shippingTotal).toLocaleString()}
          {o.commissionType && ` − commission ${Number(o.costSummary.commissionAmount).toLocaleString()}`} = net{" "}
          {Number(o.costSummary.netTotal).toLocaleString()} {currencies.data?.find((c) => c.id === o.currencyId)?.code ?? ""}
        </p>
        {paymentSummary.data?.needsExchangeRate && (
          <>
            <div className="error-banner">
              This order is in a non-PKR currency ({currencies.data?.find((c) => c.id === paymentSummary.data!.nativeCurrencyId)?.code ?? "?"}) with
              no exchange rate set — it won't count toward the ledger, dashboard, or customer balances, and a payment can't be recorded against it
              until a rate is set.
            </div>
            {has("order.create") && o.paymentStatus === "unpaid" && (
              <SetExchangeRateForm
                orderId={o.id}
                currencyCode={currencies.data?.find((c) => c.id === paymentSummary.data!.nativeCurrencyId)?.code ?? ""}
                onSet={() => {
                  order.reload();
                  paymentSummary.reload();
                }}
              />
            )}
          </>
        )}
        {has("finance.payment") &&
          paymentSummary.data &&
          !paymentSummary.data.needsExchangeRate &&
          Number(paymentSummary.data.outstanding) > 0 && (
            <RecordPaymentForm
              orderId={o.id}
              customerId={o.customer.id}
              outstanding={Number(paymentSummary.data.outstanding)}
              currentPaymentStatus={o.paymentStatus}
              onRecorded={() => {
                order.reload();
                paymentSummary.reload();
              }}
            />
          )}
      </div>
      )}

      {editing && (
        <OrderEditPanel
          order={o}
          onDone={() => {
            setEditing(false);
            order.reload();
            paymentSummary.reload();
          }}
          onCancel={() => setEditing(false)}
        />
      )}

      {o.lines.map((line) => {
        const picked = alreadyPicked(line);
        const remaining = Number(line.quantity) - picked;
        const qcLine = o.qcResultLines.find((q) => q.orderLineId === line.id);
        const lineOutstanding = o.fleekReturnBatches
          .filter((b) => b.orderLineId === line.id)
          .reduce((sum, b) => sum + (Number(b.qty) - Number(b.receivedQty)), 0);
        const manualActions = (
          <>
            {remaining > 0 && has("order.create") && line.gradeRequirementType === "none" && (
              <button onClick={() => handleFulfillLine(line)} disabled={busy === line.id}>
                {busy === line.id ? "Working..." : `Fulfil ${remaining} (FIFO reserve + pick)`}
              </button>
            )}

            {line.gradeRequirementType === "allowed_set" && (
              <RestrictedGradePicker
                allowedGradeIds={line.allowedGradeIds}
                grades={grades.data ?? []}
                pickedForGrade={(gradeId) => pickedForGrade(line, gradeId)}
                lineRemaining={remaining}
                busyKey={busy}
                lineId={line.id}
                canPick={has("order.pick")}
                canAmend={has("order.grade_amend")}
                onPick={(gradeId, qty) => handlePickGrade(line, gradeId, qty)}
                onAmend={(gradeId, reason) => handleAmend(line, gradeId, reason)}
              />
            )}

            {line.gradeRequirementType === "exact_composition" && line.exactGradeQuantities && (
              <ExactCompositionPicker
                required={line.exactGradeQuantities}
                grades={grades.data ?? []}
                pickedForGrade={(gradeId) => pickedForGrade(line, gradeId)}
                busyKey={busy}
                lineId={line.id}
                canPick={has("order.pick")}
                onPick={(gradeId, qty) => handlePickGrade(line, gradeId, qty)}
              />
            )}

            {line.pickAllocations.length > 0 && (
              <table style={{ marginTop: 12 }}>
                <thead>
                  <tr>
                    <th>Pick</th>
                    <th>Qty</th>
                    <th>Dispatched</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {line.pickAllocations.map((p) => {
                    const dispatchedQty = o.shipments
                      .flatMap((s) => s.lines)
                      .filter((sl) => sl.pickAllocationId === p.id)
                      .reduce((sum, sl) => sum + Number(sl.quantity), 0);
                    const fullyDispatched = dispatchedQty >= Number(p.pickedQty);
                    return (
                      <tr key={p.id}>
                        <td>{p.id.slice(0, 8)}</td>
                        <td>{p.pickedQty}</td>
                        <td>{dispatchedQty}</td>
                        <td>
                          {!fullyDispatched && has("order.dispatch") && (
                            <button className="secondary" onClick={() => handleDispatchPick(p)} disabled={busy === p.id}>
                              {busy === p.id ? "..." : "Dispatch"}
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </>
        );
        return (
          <div key={line.id} className="panel">
            <h3>
              {line.product.skuCode} — {line.product.name}
            </h3>
            <p>
              Ordered {line.quantity} · Picked {picked} · Remaining {remaining}
              {line.gradeRequirementType !== "none" && <span className="badge" style={{ marginLeft: 8 }}>{line.gradeRequirementType}</span>}
            </p>
            {isFleek && qcLine && (
              <p style={{ fontSize: 12, color: "var(--text-muted)" }}>
                QC: dispatched {Number(qcLine.dispatchedQty)} · kept {Number(qcLine.keptQty)} · rejected {Number(qcLine.rejectedQty)}
              </p>
            )}
            {isFleek && lineOutstanding > 0 && (
              <p style={{ fontSize: 12, color: "var(--text-muted)" }}>{lineOutstanding} piece(s) still returning</p>
            )}

            {isFleek
              ? has("order.grade_amend") && (
                  <details style={{ marginTop: 8 }}>
                    <summary style={{ cursor: "pointer", fontSize: 12, color: "var(--text-muted)" }}>
                      Advanced — manual reserve / pick / dispatch
                    </summary>
                    <div style={{ marginTop: 8 }}>{manualActions}</div>
                  </details>
                )
              : manualActions}
          </div>
        );
      })}
    </div>
  );
}

function RestrictedGradePicker({
  allowedGradeIds,
  grades,
  pickedForGrade,
  lineRemaining,
  busyKey,
  lineId,
  canPick,
  canAmend,
  onPick,
  onAmend,
}: {
  allowedGradeIds: string[];
  grades: Grade[];
  pickedForGrade: (gradeId: string) => number;
  lineRemaining: number;
  busyKey: string | null;
  lineId: string;
  canPick: boolean;
  canAmend: boolean;
  onPick: (gradeId: string, qty: number) => void;
  onAmend: (gradeId: string, reason: string) => void;
}) {
  const [qtyByGrade, setQtyByGrade] = useState<Record<string, string>>({});
  const [showAmend, setShowAmend] = useState(false);
  const [amendGradeId, setAmendGradeId] = useState("");
  const [amendReason, setAmendReason] = useState("");

  return (
    <div style={{ marginTop: 8 }}>
      <p style={{ fontSize: 12, color: "var(--text-muted)" }}>Allowed grades only — pick each grade separately:</p>
      {allowedGradeIds.map((gradeId) => {
        const grade = grades.find((g) => g.id === gradeId);
        const picked = pickedForGrade(gradeId);
        const key = `${lineId}-${gradeId}`;
        return (
          <div key={gradeId} style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 6 }}>
            <span className="badge">{grade?.code ?? gradeId.slice(0, 8)}</span>
            <span style={{ fontSize: 12 }}>picked {picked}</span>
            {canPick && lineRemaining > 0 && (
              <>
                <input
                  type="number"
                  style={{ width: 70 }}
                  min={1}
                  max={lineRemaining}
                  value={qtyByGrade[gradeId] ?? ""}
                  onChange={(e) => setQtyByGrade((v) => ({ ...v, [gradeId]: e.target.value }))}
                  placeholder="qty"
                />
                <button
                  className="secondary"
                  disabled={busyKey === key || !qtyByGrade[gradeId]}
                  onClick={() => onPick(gradeId, Number(qtyByGrade[gradeId]))}
                >
                  {busyKey === key ? "..." : "Pick"}
                </button>
              </>
            )}
          </div>
        );
      })}

      {canAmend && (
        <div style={{ marginTop: 6 }}>
          <button className="secondary" onClick={() => setShowAmend((v) => !v)}>
            {showAmend ? "Cancel" : "+ Allow another grade (amend)"}
          </button>
          {showAmend && (
            <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
              <select value={amendGradeId} onChange={(e) => setAmendGradeId(e.target.value)} style={{ width: 100 }}>
                <option value="">Grade...</option>
                {grades.filter((g) => !allowedGradeIds.includes(g.id)).map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.code}
                  </option>
                ))}
              </select>
              <input
                value={amendReason}
                onChange={(e) => setAmendReason(e.target.value)}
                placeholder="Reason (audited)"
                style={{ width: 220 }}
              />
              <button
                disabled={!amendGradeId || !amendReason}
                onClick={() => {
                  onAmend(amendGradeId, amendReason);
                  setShowAmend(false);
                  setAmendGradeId("");
                  setAmendReason("");
                }}
              >
                Confirm amendment
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ExactCompositionPicker({
  required,
  grades,
  pickedForGrade,
  busyKey,
  lineId,
  canPick,
  onPick,
}: {
  required: Record<string, number>;
  grades: Grade[];
  pickedForGrade: (gradeId: string) => number;
  busyKey: string | null;
  lineId: string;
  canPick: boolean;
  onPick: (gradeId: string, qty: number) => void;
}) {
  return (
    <div style={{ marginTop: 8 }}>
      <p style={{ fontSize: 12, color: "var(--text-muted)" }}>Exact composition required:</p>
      {Object.entries(required).map(([gradeId, requiredQty]) => {
        const grade = grades.find((g) => g.id === gradeId);
        const picked = pickedForGrade(gradeId);
        const remaining = requiredQty - picked;
        const key = `${lineId}-${gradeId}`;
        return (
          <div key={gradeId} style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 6 }}>
            <span className="badge">{grade?.code ?? gradeId.slice(0, 8)}</span>
            <span style={{ fontSize: 12 }}>
              required {requiredQty} · picked {picked} · remaining {remaining}
            </span>
            {canPick && remaining > 0 && (
              <button className="secondary" disabled={busyKey === key} onClick={() => onPick(gradeId, remaining)}>
                {busyKey === key ? "..." : `Pick ${remaining}`}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

const FLEEK_STEPS = ["accepted", "dispatched", "awaiting_payout", "in_transit", "delivered", "closed"] as const;

function netUnitPrice(line: OrderLine): number {
  const unit = Number(line.unitPrice ?? 0);
  const value = Number(line.discountValue ?? 0);
  if (line.discountType === "percentage") return unit * (1 - value / 100);
  if (line.discountType === "fixed" && Number(line.quantity) > 0) return unit - value / Number(line.quantity);
  return unit;
}

function dispatchedQtyForLine(order: OrderDetail, line: OrderLine): number {
  return order.shipments
    .flatMap((s) => s.lines)
    .filter((sl) => sl.orderLineId === line.id)
    .reduce((sum, sl) => sum + Number(sl.quantity), 0);
}

function FleekOrderPanel({
  order,
  canAct,
  canRefund,
  onChanged,
}: {
  order: OrderDetail;
  canAct: boolean;
  canRefund: boolean;
  onChanged: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<"qc" | "delivered" | "refund" | "cancel" | "returned" | null>(null);
  const [closeNowNotice, setCloseNowNotice] = useState<string | null>(null);
  const [dispatchNotice, setDispatchNotice] = useState<string | null>(null);

  async function run(action: () => Promise<unknown>) {
    setError(null);
    setBusy(true);
    try {
      await action();
      setDialog(null);
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "That action could not be completed");
    } finally {
      setBusy(false);
    }
  }

  async function handleDispatch() {
    setError(null);
    setDispatchNotice(null);
    setBusy(true);
    try {
      const result = await api.post<{
        order: { stage: string };
        fulfilled: { lineId: string; quantity: string }[];
        skipped: { lineId: string; reason: string }[];
      }>(`/sales/orders/${order.id}/fleek/dispatch`, {});
      if (result.skipped.length > 0) {
        const reasons = result.skipped.map((s) => s.reason).join("; ");
        setDispatchNotice(
          result.fulfilled.length > 0
            ? `Dispatched what was available; the rest was cancelled: ${reasons}. QC will only see what actually went out.`
            : `Nothing was available to ship, so the order was cancelled: ${reasons}.`,
        );
      }
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not dispatch this order");
    } finally {
      setBusy(false);
    }
  }

  async function handleCloseNow(reason?: string) {
    setError(null);
    setBusy(true);
    try {
      await api.post(`/sales/orders/${order.id}/fleek/close-now`, reason ? { reason } : {});
      setCloseNowNotice("Closed.");
      onChanged();
    } catch (err) {
      if (err instanceof ApiError && err.status === 422) {
        setCloseNowNotice(err.message);
      } else {
        setError(err instanceof ApiError ? err.message : "Could not close this order");
      }
    } finally {
      setBusy(false);
    }
  }

  function handleCloseEarly() {
    const reason = window.prompt("This order's refund window hasn't ended yet. Enter a reason to close it early:");
    if (reason && reason.trim()) void handleCloseNow(reason.trim());
  }

  async function handleMarkShippingReviewed() {
    setError(null);
    setBusy(true);
    try {
      await api.post(`/sales/orders/${order.id}/fleek/shipping-reviewed`, {});
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not mark this reviewed");
    } finally {
      setBusy(false);
    }
  }

  const cancelled = order.stage === "cancelled";
  const stepIndex = FLEEK_STEPS.indexOf(order.stage as (typeof FLEEK_STEPS)[number]);

  return (
    <div className="panel">
      <h3>Fleek order</h3>
      {error && <div className="error-banner">{error}</div>}
      {closeNowNotice && <div className="success-banner">{closeNowNotice}</div>}
      {dispatchNotice && <div className="error-banner">{dispatchNotice}</div>}

      {cancelled ? (
        <p>
          <span className="badge">Cancelled</span>
        </p>
      ) : (
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 12 }}>
          {FLEEK_STEPS.map((step, i) => (
            <span
              key={step}
              className="badge"
              style={i === stepIndex ? { fontWeight: 700, background: "var(--accent, #2563eb)", color: "#fff" } : i < stepIndex ? { opacity: 0.6 } : undefined}
            >
              {labelFor(step)}
            </span>
          ))}
        </div>
      )}

      <p style={{ fontSize: 12, color: "var(--text-muted)" }}>
        Order value £{Number(order.originalOrderValue ?? 0).toLocaleString()} · Commission {Number(order.commissionPct ?? 0)}% (£
        {Number(order.commissionAmountLocked ?? 0).toLocaleString()})
        {order.bundleType === "custom" && (
          <>
            {" "}
            · Est. shipping £{Number(order.estimatedShipping ?? 0).toLocaleString()}
            {order.actualShipping !== null && ` · Actual shipping £${Number(order.actualShipping).toLocaleString()}`}
            {order.actualShipping !== null &&
              order.estimatedShipping !== null &&
              Number(order.actualShipping) > Number(order.estimatedShipping) &&
              !order.shippingReviewedAt &&
              canAct && (
                <button className="secondary" style={{ marginLeft: 8 }} disabled={busy} onClick={handleMarkShippingReviewed}>
                  Mark shipping reviewed
                </button>
              )}
          </>
        )}
        {order.bundleType === "direct" && " · Direct bundle — shipping never posts to our books"}
        {order.qcResult && ` · QC: ${labelFor(order.qcResult)}`}
        {order.deliveredAt && ` · Delivered ${new Date(order.deliveredAt).toLocaleDateString()}`}
      </p>

      {!cancelled && canAct && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {order.stage === "accepted" && (
            <button disabled={busy} onClick={handleDispatch}>
              {busy ? "Working..." : "Dispatch"}
            </button>
          )}
          {order.stage === "dispatched" && <button onClick={() => setDialog("qc")}>Enter QC result</button>}
          {order.stage === "awaiting_payout" && (
            <Link to="/finance?tab=fleek-payouts" className="badge" style={{ textDecoration: "none" }}>
              Record payout →
            </Link>
          )}
          {order.stage === "in_transit" && <button onClick={() => setDialog("delivered")}>Mark delivered</button>}
          {order.stage === "delivered" && (
            <>
              {canRefund && <button onClick={() => setDialog("refund")}>Add refund</button>}
              <button className="secondary" disabled={busy} onClick={() => handleCloseNow()}>
                {busy ? "Closing..." : "Close now"}
              </button>
              <button className="secondary" disabled={busy} onClick={handleCloseEarly}>
                Close early (manager)…
              </button>
            </>
          )}
          {(order.stage === "accepted" || order.stage === "dispatched") && (
            <button className="secondary" onClick={() => setDialog("cancel")}>
              Cancel order…
            </button>
          )}
        </div>
      )}

      {order.fleekReturnBatches.some((b) => Number(b.qty) > Number(b.receivedQty)) && (
        <div style={{ marginTop: 8 }}>
          <p style={{ fontSize: 12, color: "var(--text-muted)" }}>Some pieces returning from Fleek haven't been received back yet.</p>
          {canAct && <button className="secondary" onClick={() => setDialog("returned")}>Receive returned pieces…</button>}
        </div>
      )}

      {dialog === "qc" && <FleekQcDialog order={order} busy={busy} onSubmit={(lines) => run(() => api.post(`/sales/orders/${order.id}/fleek/qc`, { lines }))} onClose={() => setDialog(null)} />}
      {dialog === "delivered" && <FleekDeliveredDialog busy={busy} onSubmit={(deliveredAt) => run(() => api.post(`/sales/orders/${order.id}/fleek/delivered`, { deliveredAt }))} onClose={() => setDialog(null)} />}
      {dialog === "refund" && <FleekRefundDialog order={order} busy={busy} onSubmit={(body) => run(() => api.post(`/sales/orders/${order.id}/fleek/refund`, body))} onClose={() => setDialog(null)} />}
      {dialog === "cancel" && <FleekCancelDialog busy={busy} onSubmit={(body) => run(() => api.post(`/sales/orders/${order.id}/fleek/cancel`, body))} onClose={() => setDialog(null)} />}
      {dialog === "returned" && (
        <FleekReturnedPiecesDialog
          order={order}
          busy={busy}
          onSubmit={(lines) => run(() => api.post(`/sales/orders/${order.id}/fleek/returned-pieces`, { lines }))}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}

function FleekQcDialog({
  order,
  busy,
  onSubmit,
  onClose,
}: {
  order: OrderDetail;
  busy: boolean;
  onSubmit: (lines: { orderLineId: string; keptQty: number }[]) => void;
  onClose: () => void;
}) {
  const dispatched = order.lines.map((line) => ({ line, dispatchedQty: dispatchedQtyForLine(order, line) }));
  const [choice, setChoice] = useState<"all_approved" | "partly_approved" | "rejected">("all_approved");
  const [keptByLine, setKeptByLine] = useState<Record<string, string>>(
    Object.fromEntries(dispatched.map(({ line, dispatchedQty }) => [line.id, String(dispatchedQty)])),
  );

  function keptQtyFor(lineId: string, dispatchedQty: number): number {
    if (choice === "all_approved") return dispatchedQty;
    if (choice === "rejected") return 0;
    return Math.max(0, Math.min(dispatchedQty, Number(keptByLine[lineId] ?? dispatchedQty)));
  }

  const revenue = dispatched.reduce((sum, { line, dispatchedQty }) => sum + keptQtyFor(line.id, dispatchedQty) * netUnitPrice(line), 0);
  const piecesComingBack = dispatched.reduce((sum, { line, dispatchedQty }) => sum + (dispatchedQty - keptQtyFor(line.id, dispatchedQty)), 0);
  const commission = Number(order.commissionAmountLocked ?? 0);

  return (
    <div className="panel" style={{ marginTop: 12 }}>
      <h4 style={{ marginTop: 0 }}>QC result</h4>
      <div className="field" style={{ maxWidth: 260 }}>
        <select value={choice} onChange={(e) => setChoice(e.target.value as typeof choice)}>
          <option value="all_approved">All approved</option>
          <option value="partly_approved">Partly approved</option>
          <option value="rejected">Rejected</option>
        </select>
      </div>
      {choice === "partly_approved" && (
        <table style={{ marginTop: 8 }}>
          <thead>
            <tr>
              <th>Line</th>
              <th>Dispatched</th>
              <th>Kept</th>
            </tr>
          </thead>
          <tbody>
            {dispatched.map(({ line, dispatchedQty }) => (
              <tr key={line.id}>
                <td>{line.product.skuCode}</td>
                <td>{dispatchedQty}</td>
                <td>
                  <input
                    type="number"
                    style={{ width: 70 }}
                    min={0}
                    max={dispatchedQty}
                    value={keptByLine[line.id] ?? ""}
                    onChange={(e) => setKeptByLine((v) => ({ ...v, [line.id]: e.target.value }))}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p style={{ fontSize: 13, marginTop: 8 }}>
        Revenue £{revenue.toLocaleString()} · Commission £{commission.toLocaleString()} (full order) · {piecesComingBack} piece
        {piecesComingBack === 1 ? "" : "s"} coming back.
      </p>
      <div style={{ display: "flex", gap: 8 }}>
        <button
          disabled={busy}
          onClick={() =>
            onSubmit(dispatched.map(({ line, dispatchedQty }) => ({ orderLineId: line.id, keptQty: keptQtyFor(line.id, dispatchedQty) })))
          }
        >
          {busy ? "Saving..." : "Save QC result"}
        </button>
        <button type="button" className="secondary" onClick={onClose}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function FleekDeliveredDialog({ busy, onSubmit, onClose }: { busy: boolean; onSubmit: (deliveredAt: string) => void; onClose: () => void }) {
  const [deliveredAt, setDeliveredAt] = useState(() => new Date().toISOString().slice(0, 10));
  return (
    <div className="panel" style={{ marginTop: 12 }}>
      <h4 style={{ marginTop: 0 }}>Mark delivered</h4>
      <div className="field" style={{ maxWidth: 200 }}>
        <label>Delivered on</label>
        <input type="date" value={deliveredAt} onChange={(e) => setDeliveredAt(e.target.value)} />
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        <button disabled={busy} onClick={() => onSubmit(new Date(deliveredAt).toISOString())}>
          {busy ? "Saving..." : "Confirm delivered"}
        </button>
        <button type="button" className="secondary" onClick={onClose}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function FleekRefundDialog({
  order,
  busy,
  onSubmit,
  onClose,
}: {
  order: OrderDetail;
  busy: boolean;
  onSubmit: (body: { amountGbp: number; stockComingBack: boolean; reason: string; lines?: { orderLineId: string; qty: number }[] }) => void;
  onClose: () => void;
}) {
  const [amountGbp, setAmountGbp] = useState("");
  const [reason, setReason] = useState("");
  const [stockComingBack, setStockComingBack] = useState(false);
  const [qtyByLine, setQtyByLine] = useState<Record<string, string>>({});

  return (
    <div className="panel" style={{ marginTop: 12 }}>
      <h4 style={{ marginTop: 0 }}>Add refund</h4>
      <p style={{ fontSize: 12, color: "var(--text-muted)" }}>Deducted from the next Fleek payout — no account to pick.</p>
      <div className="form-row">
        <div className="field" style={{ maxWidth: 160 }}>
          <label>Amount (£)</label>
          <input type="number" min={0.01} step="0.01" value={amountGbp} onChange={(e) => setAmountGbp(e.target.value)} />
        </div>
        <div className="field">
          <label>Reason</label>
          <input value={reason} onChange={(e) => setReason(e.target.value)} />
        </div>
      </div>
      <div className="field">
        <label>
          <input type="checkbox" checked={stockComingBack} onChange={(e) => setStockComingBack(e.target.checked)} style={{ marginRight: 6 }} />
          Stock is coming back
        </label>
      </div>
      {stockComingBack && (
        <table style={{ marginTop: 8 }}>
          <thead>
            <tr>
              <th>Line</th>
              <th>Qty returning</th>
            </tr>
          </thead>
          <tbody>
            {order.lines.map((line) => (
              <tr key={line.id}>
                <td>{line.product.skuCode}</td>
                <td>
                  <input
                    type="number"
                    style={{ width: 70 }}
                    min={0}
                    value={qtyByLine[line.id] ?? ""}
                    onChange={(e) => setQtyByLine((v) => ({ ...v, [line.id]: e.target.value }))}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
        <button
          disabled={busy || !amountGbp || !reason}
          onClick={() =>
            onSubmit({
              amountGbp: Number(amountGbp),
              stockComingBack,
              reason,
              lines: stockComingBack
                ? order.lines
                    .filter((l) => Number(qtyByLine[l.id]) > 0)
                    .map((l) => ({ orderLineId: l.id, qty: Number(qtyByLine[l.id]) }))
                : undefined,
            })
          }
        >
          {busy ? "Saving..." : "Save refund"}
        </button>
        <button type="button" className="secondary" onClick={onClose}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function FleekCancelDialog({
  busy,
  onSubmit,
  onClose,
}: {
  busy: boolean;
  onSubmit: (body: { reason: string; feeGbp?: number }) => void;
  onClose: () => void;
}) {
  const [reason, setReason] = useState("");
  const [feeGbp, setFeeGbp] = useState("");
  return (
    <div className="panel" style={{ marginTop: 12 }}>
      <h4 style={{ marginTop: 0 }}>Cancel order</h4>
      <div className="form-row">
        <div className="field">
          <label>Reason</label>
          <input value={reason} onChange={(e) => setReason(e.target.value)} />
        </div>
        <div className="field" style={{ maxWidth: 160 }}>
          <label>Fleek fee charged (£, optional)</label>
          <input type="number" min={0} step="0.01" value={feeGbp} onChange={(e) => setFeeGbp(e.target.value)} />
        </div>
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        <button disabled={busy || !reason.trim()} onClick={() => onSubmit({ reason, feeGbp: feeGbp ? Number(feeGbp) : undefined })}>
          {busy ? "Cancelling..." : "Confirm cancel"}
        </button>
        <button type="button" className="secondary" onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}

interface GradeRow {
  qty: string;
  gradeId: string;
  binId: string;
}

function FleekReturnedPiecesDialog({
  order,
  busy,
  onSubmit,
  onClose,
}: {
  order: OrderDetail;
  busy: boolean;
  onSubmit: (lines: { orderLineId: string; grades: { gradeId: string; binId: string; qty: number }[] }[]) => void;
  onClose: () => void;
}) {
  const grades = useFetch<Grade[]>("/settings/grades");
  const bins = useFetch<Bin[]>("/settings/bins");
  // Several batches (a QC rejection, a cancellation-after-dispatch) can
  // outstand on the same line at once — this dialog only needs the total
  // still outstanding per line; receiveReturnedPieces itself works out
  // which batch(es) to drain.
  const outstanding = order.lines
    .map((line) => ({
      line,
      remaining: order.fleekReturnBatches
        .filter((b) => b.orderLineId === line.id)
        .reduce((sum, b) => sum + (Number(b.qty) - Number(b.receivedQty)), 0),
    }))
    .filter((o) => o.remaining > 0);
  const [rows, setRows] = useState<Record<string, GradeRow[]>>(
    Object.fromEntries(outstanding.map((o) => [o.line.id, [{ qty: String(o.remaining), gradeId: "", binId: "" }]])),
  );

  function updateRow(lineId: string, index: number, patch: Partial<GradeRow>) {
    setRows((v) => ({
      ...v,
      [lineId]: v[lineId]!.map((r, i) => (i === index ? { ...r, ...patch } : r)),
    }));
  }
  function addRow(lineId: string) {
    setRows((v) => ({ ...v, [lineId]: [...v[lineId]!, { qty: "", gradeId: "", binId: "" }] }));
  }

  const lines = outstanding
    .map((o) => ({
      orderLineId: o.line.id,
      grades: (rows[o.line.id] ?? [])
        .filter((r) => Number(r.qty) > 0)
        .map((r) => ({ gradeId: r.gradeId, binId: r.binId, qty: Number(r.qty) })),
    }))
    .filter((l) => l.grades.length > 0);
  const hasIncompleteRow = outstanding.some((o) =>
    (rows[o.line.id] ?? []).some((r) => Number(r.qty) > 0 && (!r.gradeId || !r.binId)),
  );

  return (
    <div className="panel" style={{ marginTop: 12 }}>
      <h4 style={{ marginTop: 0 }}>Receive returned pieces</h4>
      {outstanding.map((o) => (
        <div key={o.line.id} style={{ marginBottom: 12 }}>
          <p style={{ marginBottom: 4 }}>
            {o.line.product.skuCode} — {o.remaining} outstanding
          </p>
          <table>
            <thead>
              <tr>
                <th>Qty</th>
                <th>Grade</th>
                <th>Bin</th>
              </tr>
            </thead>
            <tbody>
              {(rows[o.line.id] ?? []).map((row, i) => (
                <tr key={i}>
                  <td>
                    <input
                      type="number"
                      style={{ width: 70 }}
                      min={0}
                      value={row.qty}
                      onChange={(e) => updateRow(o.line.id, i, { qty: e.target.value })}
                    />
                  </td>
                  <td>
                    <select value={row.gradeId} onChange={(e) => updateRow(o.line.id, i, { gradeId: e.target.value })}>
                      <option value="">Select...</option>
                      {grades.data?.map((g) => (
                        <option key={g.id} value={g.id}>
                          {g.code}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    <select value={row.binId} onChange={(e) => updateRow(o.line.id, i, { binId: e.target.value })}>
                      <option value="">Select...</option>
                      {bins.data?.map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.code}
                        </option>
                      ))}
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <button type="button" className="secondary" style={{ fontSize: 12, marginTop: 4 }} onClick={() => addRow(o.line.id)}>
            + another grade
          </button>
        </div>
      ))}
      <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
        <button disabled={busy || hasIncompleteRow || lines.length === 0} onClick={() => onSubmit(lines)}>
          {busy ? "Saving..." : "Receive"}
        </button>
        <button type="button" className="secondary" onClick={onClose}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function OrderStatusPanel({ order, onChanged }: { order: OrderDetail; onChanged: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<"approved" | "rejected" | null>(null);

  async function handleQc(qcStatus: "approved" | "rejected") {
    setError(null);
    setSaving(qcStatus);
    try {
      await api.patch(`/sales/orders/${order.id}/status`, { qcStatus });
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not update QC status");
    } finally {
      setSaving(null);
    }
  }

  return (
    <div className="panel">
      <h3>Quality Control</h3>
      <p style={{ fontSize: 12, color: "var(--text-muted)" }}>
        Current QC status: <span className="badge">{order.qcStatus}</span>. This is the one status left as a manual human call — order status,
        delivery progress, and payment status above are all derived automatically from real transactions.
      </p>
      {error && <div className="error-banner">{error}</div>}
      <div style={{ display: "flex", gap: 8 }}>
        <button onClick={() => handleQc("approved")} disabled={saving !== null || order.qcStatus === "approved"}>
          {saving === "approved" ? "Saving..." : "Approve QC"}
        </button>
        <button className="secondary" onClick={() => handleQc("rejected")} disabled={saving !== null || order.qcStatus === "rejected"}>
          {saving === "rejected" ? "Saving..." : "Reject QC"}
        </button>
      </div>
    </div>
  );
}

function CancelOrderPanel({
  order,
  accounts,
  onCancelled,
}: {
  order: OrderDetail;
  accounts: Account[];
  onCancelled: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [feeChargedAmount, setFeeChargedAmount] = useState("");
  const [feeBeneficiary, setFeeBeneficiary] = useState("Fleek");
  const [feeAccountId, setFeeAccountId] = useState("");
  const [refundAmount, setRefundAmount] = useState("");
  const [refundAccountId, setRefundAccountId] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resultNotice, setResultNotice] = useState<string | null>(null);

  const feeAmountNum = Number(feeChargedAmount) || 0;
  const refundAmountNum = Number(refundAmount) || 0;

  async function handleCancelOrder() {
    setError(null);
    setSubmitting(true);
    try {
      const result = await api.post<{
        orderFullyCancelled: boolean;
        lines: { alreadyDispatchedQuantity: string; undispatchedQuantityCancelled: string }[];
      }>(`/sales/orders/${order.id}/cancel`, {
        reason: cancelReason,
        feeChargedAmount: feeAmountNum > 0 ? feeAmountNum : undefined,
        feeBeneficiary: feeAmountNum > 0 ? feeBeneficiary : undefined,
        payingAccountId: feeAmountNum > 0 ? feeAccountId : undefined,
      });

      if (refundAmountNum > 0 && refundAccountId) {
        // A separate, optional step: money actually going back to the
        // customer — independent of the marketplace fee above (money going
        // out to the channel). Reuses the same refund-posting path the
        // order-status PATCH already has, without also re-labelling
        // fulfilmentStatus (cancelOrder above already set it correctly).
        await api.patch(`/sales/orders/${order.id}/status`, { refundAmount: refundAmountNum, refundAccountId });
      }

      const alreadyShipped = result.lines.some((l) => Number(l.alreadyDispatchedQuantity) > 0);
      setResultNotice(
        result.orderFullyCancelled
          ? "Order cancelled — all reserved/picked stock released."
          : `Partially cancelled — some pieces had already shipped${alreadyShipped ? " (use Returns for those)" : ""}.`,
      );
      setOpen(false);
      onCancelled();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not cancel this order");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="panel">
      <h3>Cancel order</h3>
      {resultNotice && <div className="success-banner">{resultNotice}</div>}
      {!open ? (
        <button className="secondary" onClick={() => setOpen(true)}>
          Cancel order…
        </button>
      ) : (
        <>
          {error && <div className="error-banner">{error}</div>}
          <div className="field" style={{ maxWidth: 400, marginTop: 6 }}>
            <label>Reason</label>
            <input value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} required />
          </div>
          <div className="form-row" style={{ marginTop: 6 }}>
            <div className="field" style={{ maxWidth: 220 }}>
              <label>Marketplace/channel fee charged to us (optional)</label>
              <input type="number" min={0} step="0.01" value={feeChargedAmount} onChange={(e) => setFeeChargedAmount(e.target.value)} />
            </div>
            {feeAmountNum > 0 && (
              <>
                <div className="field" style={{ maxWidth: 160 }}>
                  <label>Fee beneficiary</label>
                  <input value={feeBeneficiary} onChange={(e) => setFeeBeneficiary(e.target.value)} />
                </div>
                <div className="field" style={{ maxWidth: 220 }}>
                  <label>Fee paid from account</label>
                  <select value={feeAccountId} onChange={(e) => setFeeAccountId(e.target.value)} required>
                    <option value="">Select...</option>
                    {accounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.label} ({a.kind})
                      </option>
                    ))}
                  </select>
                </div>
              </>
            )}
          </div>
          <div className="form-row">
            <div className="field" style={{ maxWidth: 200 }}>
              <label>Refund to customer (optional)</label>
              <input type="number" min={0} step="0.01" value={refundAmount} onChange={(e) => setRefundAmount(e.target.value)} />
            </div>
            {refundAmountNum > 0 && (
              <div className="field" style={{ maxWidth: 220 }}>
                <label>Refund from account</label>
                <select value={refundAccountId} onChange={(e) => setRefundAccountId(e.target.value)} required>
                  <option value="">Select...</option>
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.label} ({a.kind})
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
          <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
            <button
              disabled={submitting || !cancelReason.trim() || (feeAmountNum > 0 && !feeAccountId) || (refundAmountNum > 0 && !refundAccountId)}
              onClick={handleCancelOrder}
            >
              {submitting ? "Cancelling..." : "Confirm cancel"}
            </button>
            <button type="button" className="secondary" onClick={() => setOpen(false)}>
              Close
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function SetExchangeRateForm({
  orderId,
  currencyCode,
  onSet,
}: {
  orderId: string;
  currencyCode: string;
  onSet: () => void;
}) {
  const [rate, setRate] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await api.patch(`/sales/orders/${orderId}/exchange-rate`, {
        exchangeRate: Number(rate),
        source: reason || "Set from order detail page",
        isManualOverride: true,
        overrideReason: reason || "Set from order detail page",
      });
      onSet();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not set the exchange rate");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form className="panel" onSubmit={handleSubmit} style={{ marginTop: 12 }}>
      <h4 style={{ marginTop: 0 }}>Set exchange rate</h4>
      {error && <div className="error-banner">{error}</div>}
      <div className="form-row">
        <div className="field" style={{ maxWidth: 200 }}>
          <label>Exchange rate (1 {currencyCode} = ? PKR)</label>
          <input type="number" min={0.000001} step="0.000001" value={rate} onChange={(e) => setRate(e.target.value)} required />
        </div>
        <div className="field">
          <label>Reason / source</label>
          <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. bank rate on delivery date" required />
        </div>
      </div>
      <button type="submit" disabled={submitting || !rate || !reason}>
        {submitting ? "Saving..." : "Set rate"}
      </button>
    </form>
  );
}

function RecordPaymentForm({
  orderId,
  outstanding,
  onRecorded,
}: {
  orderId: string;
  customerId: string;
  outstanding: number;
  currentPaymentStatus: string;
  onRecorded: () => void;
}) {
  const accounts = useFetch<Account[]>("/settings/accounts");
  // PKR amounts are Decimal(18,4) internally, so a converted FX total can
  // carry more precision than the 2-decimal-place input (step="0.01") and
  // real currency rounding expect — round the suggestion, not the raw value.
  const [amount, setAmount] = useState(outstanding.toFixed(2));
  const [destinationAccountId, setDestinationAccountId] = useState("");
  const [receivedAt, setReceivedAt] = useState(() => new Date().toISOString().slice(0, 10));
  const [bankReference, setBankReference] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSuccess(null);
    setSubmitting(true);
    try {
      await api.post(`/sales/orders/${orderId}/record-payment`, {
        amount: Number(amount),
        receivedAt: new Date(receivedAt).toISOString(),
        destinationAccountId,
        bankReference: bankReference || undefined,
      });
      setSuccess("Payment recorded and posted — no need to enter it again in Customer Receipts.");
      setBankReference("");
      onRecorded();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not record payment");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form className="panel" onSubmit={handleSubmit} style={{ marginTop: 12 }}>
      <h4 style={{ marginTop: 0 }}>Record a payment</h4>
      {error && <div className="error-banner">{error}</div>}
      {success && <div className="success-banner">{success}</div>}
      <div className="form-row">
        <div className="field">
          <label>Amount received</label>
          <input
            type="number"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            required
            min={0.01}
            max={outstanding}
            step="0.01"
          />
        </div>
        <div className="field">
          <label>Receiving account</label>
          <select value={destinationAccountId} onChange={(e) => setDestinationAccountId(e.target.value)} required>
            <option value="">Select...</option>
            {accounts.data?.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label} ({a.kind})
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="form-row">
        <div className="field">
          <label>Payment date</label>
          <input type="date" value={receivedAt} onChange={(e) => setReceivedAt(e.target.value)} required />
        </div>
        <div className="field">
          <label>Reference (optional)</label>
          <input value={bankReference} onChange={(e) => setBankReference(e.target.value)} placeholder="Bank/transaction ref" />
        </div>
      </div>
      <button type="submit" disabled={submitting || !destinationAccountId}>
        {submitting ? "Recording..." : "Record payment"}
      </button>
    </form>
  );
}

function OrderEditPanel({ order, onDone, onCancel }: { order: OrderDetail; onDone: () => void; onCancel: () => void }) {
  const channels = useFetch<Channel[]>("/settings/channels");
  const firstLine = order.lines[0];

  const [externalOrderId, setExternalOrderId] = useState(order.externalOrderId ?? "");
  const [channelId, setChannelId] = useState(order.channelId);
  const [notes, setNotes] = useState(order.notes ?? "");
  const [shippingPerUnit, setShippingPerUnit] = useState(order.shippingPerUnit ?? "");
  const [commissionType, setCommissionType] = useState<"none" | "percentage" | "fixed">(order.commissionType ?? "none");
  const [commissionValue, setCommissionValue] = useState(order.commissionValue ?? "");
  const [quantity, setQuantity] = useState(firstLine?.quantity ?? "");
  const [unitPrice, setUnitPrice] = useState(firstLine?.unitPrice ?? "");
  const [discountType, setDiscountType] = useState<"none" | "percentage" | "fixed">(firstLine?.discountType ?? "none");
  const [discountValue, setDiscountValue] = useState(firstLine?.discountValue ?? "");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSave() {
    setError(null);
    setSubmitting(true);
    try {
      await api.patch(`/sales/orders/${order.id}`, {
        externalOrderId: externalOrderId || undefined,
        channelId,
        notes: notes || undefined,
        shippingPerUnit: shippingPerUnit ? Number(shippingPerUnit) : undefined,
        commissionType: commissionType === "none" ? null : commissionType,
        commissionValue: commissionType === "none" ? undefined : Number(commissionValue) || 0,
      });
      if (firstLine) {
        await api.patch(`/sales/order-lines/${firstLine.id}`, {
          quantity: quantity ? Number(quantity) : undefined,
          unitPrice: unitPrice ? Number(unitPrice) : undefined,
          discountType: discountType === "none" ? null : discountType,
          discountValue: discountType === "none" ? undefined : Number(discountValue) || 0,
        });
      }
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save changes");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="panel">
      <h3>Edit order</h3>
      <p style={{ fontSize: 12, color: "var(--text-muted)" }}>Editable until payment is received against this order.</p>
      {error && <div className="error-banner">{error}</div>}
      <div className="form-row">
        <div className="field">
          <label>Channel</label>
          <select value={channelId} onChange={(e) => setChannelId(e.target.value)}>
            {channels.data?.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label>Platform order #</label>
          <input value={externalOrderId} onChange={(e) => setExternalOrderId(e.target.value)} />
        </div>
      </div>
      {firstLine && (
        <div className="form-row">
          <div className="field">
            <label>Quantity ({firstLine.product.skuCode})</label>
            <input type="number" value={quantity} onChange={(e) => setQuantity(e.target.value)} min={1} />
          </div>
          <div className="field">
            <label>Unit price</label>
            <input type="number" value={unitPrice} onChange={(e) => setUnitPrice(e.target.value)} min={0} step="0.01" />
          </div>
          <div className="field">
            <label>Discount</label>
            <select value={discountType} onChange={(e) => setDiscountType(e.target.value as typeof discountType)}>
              <option value="none">No discount</option>
              <option value="percentage">Percentage (%)</option>
              <option value="fixed">Fixed amount</option>
            </select>
          </div>
          {discountType !== "none" && (
            <div className="field">
              <label>{discountType === "percentage" ? "Discount %" : "Discount amount"}</label>
              <input type="number" value={discountValue} onChange={(e) => setDiscountValue(e.target.value)} min={0} step="0.01" />
            </div>
          )}
        </div>
      )}
      <div className="form-row">
        <div className="field">
          <label>Shipping per piece</label>
          <input type="number" value={shippingPerUnit} onChange={(e) => setShippingPerUnit(e.target.value)} min={0} step="0.01" />
        </div>
        <div className="field">
          <label>Commission</label>
          <select value={commissionType} onChange={(e) => setCommissionType(e.target.value as typeof commissionType)}>
            <option value="none">No commission</option>
            <option value="percentage">Percentage (%)</option>
            <option value="fixed">Fixed amount</option>
          </select>
        </div>
        {commissionType !== "none" && (
          <div className="field">
            <label>{commissionType === "percentage" ? "Commission %" : "Commission amount"}</label>
            <input type="number" value={commissionValue} onChange={(e) => setCommissionValue(e.target.value)} min={0} step="0.01" />
          </div>
        )}
      </div>
      <div className="field">
        <label>Notes</label>
        <input value={notes} onChange={(e) => setNotes(e.target.value)} />
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        <button onClick={handleSave} disabled={submitting}>
          {submitting ? "Saving..." : "Save changes"}
        </button>
        <button type="button" className="secondary" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
