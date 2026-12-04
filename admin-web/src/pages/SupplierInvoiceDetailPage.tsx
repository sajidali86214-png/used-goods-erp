import { useState, type FormEvent } from "react";
import { useParams, useNavigate, Link } from "react-router-dom";
import { useAuth } from "../auth/AuthContext";
import { useFetch } from "../api/useFetch";
import { api, ApiError } from "../api/client";
import { PhotoCapture, PhotoThumbnails, type UploadedPhoto } from "../components/PhotoCapture";

interface Account {
  id: string;
  label: string;
  kind: string;
}
interface InvoicePayment {
  id: string;
  amount: string;
  paidAt: string;
  reference: string | null;
  receiptUrl: string | null;
}

interface PoLineRef {
  id: string;
  unitPrice: string;
}
interface GrnLineRef {
  id: string;
  receivedQty: string;
  product: { skuCode: string; name: string };
  poLine: PoLineRef | null;
}
interface InvoiceLine {
  id: string;
  quantity: string;
  unitPrice: string;
  amount: string;
  varianceNotes: string | null;
  grnLine: GrnLineRef;
}
interface SupplierInvoiceDetail {
  id: string;
  supplier: { id: string; name: string };
  po: { id: string; poNumber: string } | null;
  amount: string;
  matchedAdvance: string;
  invoiceDate: string;
  dueDate: string | null;
  approvalStatus: string;
  approvedAt: string | null;
  hasVariance: boolean;
  isDisputed: boolean;
  lines: InvoiceLine[];
  payments: InvoicePayment[];
}

export function SupplierInvoiceDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { has } = useAuth();
  const invoice = useFetch<SupplierInvoiceDetail>(`/purchasing/invoices/${id}`, [id]);
  const accounts = useFetch<Account[]>("/settings/accounts");
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [disputeReason, setDisputeReason] = useState("");
  const [showDispute, setShowDispute] = useState(false);
  const [showPay, setShowPay] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [deleting, setDeleting] = useState(false);

  if (invoice.loading) return <p>Loading...</p>;
  if (!invoice.data) return <p>Supplier invoice not found.</p>;
  const inv = invoice.data;
  const alreadyPaid = inv.payments.reduce((sum, p) => sum + Number(p.amount), 0);
  const outstanding = Number(inv.amount) - Number(inv.matchedAdvance) - alreadyPaid;
  const canPay = has("finance.payment") && inv.approvalStatus === "approved" && !inv.isDisputed && outstanding > 0;

  async function handleApprove() {
    setError(null);
    setSubmitting(true);
    try {
      await api.post(`/purchasing/invoices/${id}/approve`);
      setSuccess("Invoice approved — Dr GRNI / Cr Accounts Payable posted.");
      invoice.reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not approve invoice");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleDispute() {
    setError(null);
    setSubmitting(true);
    try {
      await api.post(`/purchasing/invoices/${id}/dispute`, { reason: disputeReason });
      setSuccess("Invoice marked as disputed — it cannot be approved until this is resolved.");
      setShowDispute(false);
      setDisputeReason("");
      invoice.reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not dispute invoice");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleDelete() {
    if (!window.confirm("Permanently delete this supplier invoice? This cannot be undone — it removes its payments and ledger entries too.")) return;
    setError(null);
    setDeleting(true);
    try {
      await api.delete(`/purchasing/invoices/${id}`);
      navigate("/purchasing/invoices");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not delete this invoice");
      setDeleting(false);
    }
  }

  return (
    <div>
      <p>
        <Link to="/purchasing/invoices">← Back to supplier invoices</Link>
      </p>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <h1>Invoice — {inv.supplier.name}</h1>
        <div style={{ display: "flex", gap: 8 }}>
          {inv.approvalStatus === "pending_approval" && !inv.isDisputed && has("invoice.approve") && (
            <button onClick={handleApprove} disabled={submitting}>
              Approve
            </button>
          )}
          {inv.approvalStatus === "pending_approval" && !inv.isDisputed && has("finance.payment") && (
            <button className="secondary" onClick={() => setShowDispute((v) => !v)}>
              {showDispute ? "Cancel" : "Dispute"}
            </button>
          )}
          {canPay && (
            <button onClick={() => setShowPay((v) => !v)}>{showPay ? "Cancel" : "Record payment"}</button>
          )}
          {has("record.delete") && (
            <button className="secondary" onClick={handleDelete} disabled={deleting}>
              {deleting ? "Deleting..." : "Delete invoice"}
            </button>
          )}
        </div>
      </div>
      <p>
        {inv.po && <>PO {inv.po.poNumber} · </>}
        invoice date {new Date(inv.invoiceDate).toLocaleDateString()}
        {inv.dueDate && <> · due {new Date(inv.dueDate).toLocaleDateString()}</>}
      </p>
      <p>
        <span className="badge">{inv.approvalStatus}</span>
        {inv.hasVariance && <span className="badge" style={{ marginLeft: 6 }}>has variance</span>}
        {inv.isDisputed && <span className="badge" style={{ marginLeft: 6, background: "#b42318" }}>disputed</span>}
        {inv.approvalStatus === "approved" && (
          <span className="badge" style={{ marginLeft: 6 }}>
            {outstanding <= 0 ? "paid" : alreadyPaid > 0 ? "partially paid" : "unpaid"}
          </span>
        )}
      </p>

      {error && <div className="error-banner">{error}</div>}
      {success && <div className="success-banner">{success}</div>}

      {showDispute && (
        <div className="panel">
          <h4 style={{ marginTop: 0 }}>Dispute this invoice</h4>
          <div className="field">
            <label>Reason (required, audited)</label>
            <input value={disputeReason} onChange={(e) => setDisputeReason(e.target.value)} required />
          </div>
          <button disabled={submitting || !disputeReason} onClick={handleDispute}>
            Confirm dispute
          </button>
        </div>
      )}

      {showPay && (
        <PayInvoiceForm
          invoiceId={inv.id}
          outstanding={outstanding}
          accounts={accounts.data ?? []}
          onCancel={() => setShowPay(false)}
          onPaid={() => {
            setShowPay(false);
            setSuccess("Payment recorded — Dr Accounts Payable / Cr the paying account posted.");
            invoice.reload();
          }}
        />
      )}

      {inv.payments.length > 0 && (
        <div className="panel">
          <h3>Payments</h3>
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th>Amount</th>
                <th>Reference</th>
                <th>Evidence</th>
              </tr>
            </thead>
            <tbody>
              {inv.payments.map((p) => (
                <tr key={p.id}>
                  <td>{new Date(p.paidAt).toLocaleDateString()}</td>
                  <td>{Number(p.amount).toLocaleString()}</td>
                  <td>{p.reference ?? "—"}</td>
                  <td>
                    {p.receiptUrl ? (
                      <a href={p.receiptUrl} target="_blank" rel="noreferrer">
                        View
                      </a>
                    ) : (
                      "—"
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="panel">
        <h3>Three-way match</h3>
        <table>
          <thead>
            <tr>
              <th>SKU</th>
              <th>Received (GRN)</th>
              <th>PO price</th>
              <th>Invoiced qty</th>
              <th>Invoiced price</th>
              <th>Line amount</th>
              <th>Variance</th>
            </tr>
          </thead>
          <tbody>
            {inv.lines.map((line) => (
              <tr key={line.id}>
                <td>{line.grnLine.product.skuCode}</td>
                <td>{Number(line.grnLine.receivedQty).toLocaleString()}</td>
                <td>{line.grnLine.poLine ? Number(line.grnLine.poLine.unitPrice).toLocaleString() : "—"}</td>
                <td>{Number(line.quantity).toLocaleString()}</td>
                <td>{Number(line.unitPrice).toLocaleString()}</td>
                <td>{Number(line.amount).toLocaleString()}</td>
                <td>{line.varianceNotes ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p style={{ marginTop: 12 }}>
          <strong>Invoice total: {Number(inv.amount).toLocaleString()}</strong>
        </p>
      </div>
    </div>
  );
}

function PayInvoiceForm({
  invoiceId,
  outstanding,
  accounts,
  onCancel,
  onPaid,
}: {
  invoiceId: string;
  outstanding: number;
  accounts: Account[];
  onCancel: () => void;
  onPaid: () => void;
}) {
  const [amount, setAmount] = useState(outstanding.toFixed(2));
  const [paidAt, setPaidAt] = useState(() => new Date().toISOString().slice(0, 10));
  const [paymentMethodAccountId, setPaymentMethodAccountId] = useState("");
  const [reference, setReference] = useState("");
  const [receipt, setReceipt] = useState<UploadedPhoto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await api.post(`/purchasing/invoices/${invoiceId}/pay`, {
        amount: Number(amount),
        paidAt: new Date(paidAt).toISOString(),
        paymentMethodAccountId,
        reference: reference || undefined,
        receiptMediaAssetId: receipt?.id,
      });
      onPaid();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not record payment");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form className="panel" onSubmit={handleSubmit}>
      <h4 style={{ marginTop: 0 }}>Record payment — outstanding {outstanding.toLocaleString()}</h4>
      {error && <div className="error-banner">{error}</div>}
      <div className="form-row">
        <div className="field">
          <label>Amount</label>
          <input type="number" min={0} max={outstanding} step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} required />
        </div>
        <div className="field">
          <label>Pay from account</label>
          <select value={paymentMethodAccountId} onChange={(e) => setPaymentMethodAccountId(e.target.value)} required>
            <option value="">Select...</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label>Paid on</label>
          <input type="date" value={paidAt} onChange={(e) => setPaidAt(e.target.value)} required />
        </div>
        <div className="field">
          <label>Reference (optional)</label>
          <input value={reference} onChange={(e) => setReference(e.target.value)} />
        </div>
        <div className="field">
          <label>Payment transfer screenshot (optional)</label>
          <PhotoCapture kind="attachment" label={receipt ? "Replace screenshot" : "Attach screenshot"} onUploaded={setReceipt} />
          <PhotoThumbnails photos={receipt ? [receipt] : []} onRemove={() => setReceipt(null)} />
        </div>
      </div>
      <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
        <button type="submit" disabled={submitting || !paymentMethodAccountId || Number(amount) <= 0}>
          {submitting ? "Recording..." : "Record payment"}
        </button>
        <button type="button" className="secondary" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
