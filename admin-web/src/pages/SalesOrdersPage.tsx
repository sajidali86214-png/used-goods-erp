import { useState, useEffect, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../auth/AuthContext";
import { useFetch } from "../api/useFetch";
import { api, ApiError } from "../api/client";
import { useDraft } from "../lib/useDraft";
import { DraftStatus } from "../components/DraftStatus";

interface Customer {
  id: string;
  name: string;
  contact: string | null;
  address: string | null;
  city: string | null;
  country: string | null;
}
interface Channel {
  id: string;
  code: string;
  label: string;
}
interface Currency {
  id: string;
  code: string;
}
interface Product {
  id: string;
  skuCode: string;
  name: string;
}
interface Grade {
  id: string;
  code: string;
}
interface DeliveryProgress {
  state: "Not Started" | "QC Pending" | "Ready to Dispatch" | "Partially Delivered" | "Delivered";
  deliveredQuantity: string;
  totalQuantity: string;
}
interface SalesOrder {
  id: string;
  orderNumber: string;
  externalOrderId: string | null;
  currencyId: string;
  customer: Customer;
  lines: { quantity: string }[];
  costSummary: { netTotal: string };
  // Always derived server-side from real transactions — never a free-form
  // label a user can set to anything (see salesOrderService.ts's
  // deriveOrderStatus/deriveDeliveryProgress/derivePaymentStatusDisplay).
  orderStatus: string;
  deliveryProgress: DeliveryProgress;
  paymentStatusDisplay: string;
}

interface NewOrderLine {
  productId: string;
  quantity: string;
  unitPrice: string;
  discountType: "none" | "percentage" | "fixed";
  discountValue: string;
  gradeRequirementType: "none" | "allowed_set" | "exact_composition";
  allowedGradeIds: string[];
  exactQtyByGrade: Record<string, string>;
}

function emptyOrderLine(): NewOrderLine {
  return {
    productId: "",
    quantity: "",
    unitPrice: "",
    discountType: "none",
    discountValue: "",
    gradeRequirementType: "none",
    allowedGradeIds: [],
    exactQtyByGrade: {},
  };
}

interface NewOrderDraft {
  showForm: boolean;
  externalOrderId: string;
  customerId: string;
  channelId: string;
  currencyId: string;
  // Only used/required when currencyId isn't PKR — see handleCurrencyChange.
  exchangeRate: string;
  exchangeRateSource: string;
  exchangeRateIsManual: boolean;
  shippingPerUnit: string;
  commissionType: "none" | "percentage" | "fixed";
  commissionValue: string;
  lines: NewOrderLine[];
}

function emptyNewOrderDraft(): NewOrderDraft {
  return {
    showForm: false,
    externalOrderId: "",
    customerId: "",
    channelId: "",
    currencyId: "",
    exchangeRate: "",
    exchangeRateSource: "",
    exchangeRateIsManual: false,
    shippingPerUnit: "",
    commissionType: "none",
    commissionValue: "",
    lines: [emptyOrderLine()],
  };
}

interface NewCustomerDraft {
  name: string;
  address: string;
  city: string;
  country: string;
  phone: string;
}
function emptyNewCustomerDraft(): NewCustomerDraft {
  return { name: "", address: "", city: "", country: "", phone: "" };
}

function lineDiscountAmount(line: NewOrderLine): number {
  const gross = (Number(line.quantity) || 0) * (Number(line.unitPrice) || 0);
  const discountValueNum = Number(line.discountValue) || 0;
  if (line.discountType === "percentage") return (gross * discountValueNum) / 100;
  if (line.discountType === "fixed") return discountValueNum;
  return 0;
}

function lineTotal(line: NewOrderLine): number {
  const gross = (Number(line.quantity) || 0) * (Number(line.unitPrice) || 0);
  return gross - lineDiscountAmount(line);
}

export function SalesOrdersPage() {
  const { has } = useAuth();
  // The backend now paginates this list (docs/06-fleek-order-flow.md Part C11)
  // — { orders, total, page, pageSize } instead of a bare array. Part F
  // redesigns this page around that (tabs, stage counts, real pagination);
  // this just unwraps .orders so the page still works until then.
  const ordersPage = useFetch<{ orders: SalesOrder[]; total: number; page: number; pageSize: number }>("/sales/orders");
  const orders = { ...ordersPage, data: ordersPage.data?.orders };
  const customers = useFetch<Customer[]>("/customers");
  const channels = useFetch<Channel[]>("/settings/channels");
  const currencies = useFetch<Currency[]>("/settings/currencies");
  const products = useFetch<Product[]>("/products");
  const grades = useFetch<Grade[]>("/settings/grades");

  const [draft, setDraft, clearDraft, draftSavedAt] = useDraft<NewOrderDraft>("new-sales-order", emptyNewOrderDraft());
  const {
    showForm,
    externalOrderId,
    customerId,
    channelId,
    currencyId,
    exchangeRate,
    exchangeRateSource,
    exchangeRateIsManual,
    shippingPerUnit,
    commissionType,
    commissionValue,
    lines,
  } = draft;

  function patchDraft(patch: Partial<NewOrderDraft>) {
    setDraft((d) => ({ ...d, ...patch }));
  }
  function setShowForm(update: boolean | ((prev: boolean) => boolean)) {
    setDraft((d) => ({ ...d, showForm: typeof update === "function" ? update(d.showForm) : update }));
  }
  const setExternalOrderId = (v: string) => patchDraft({ externalOrderId: v });
  const setCustomerId = (v: string) => patchDraft({ customerId: v });
  const setChannelId = (v: string) => patchDraft({ channelId: v });
  const pkrCurrency = currencies.data?.find((c) => c.code === "PKR");
  const selectedCurrency = currencies.data?.find((c) => c.id === currencyId);
  const isNonPkrCurrency = !!selectedCurrency && selectedCurrency.code !== "PKR";

  async function setCurrencyId(v: string) {
    patchDraft({ currencyId: v, exchangeRate: "", exchangeRateSource: "", exchangeRateIsManual: false });
    const currency = currencies.data?.find((c) => c.id === v);
    if (!currency || !pkrCurrency || currency.code === "PKR") return;
    try {
      const latest = await api.get<{ rate: string } | null>(
        `/finance/exchange-rates/latest?fromCurrencyId=${v}&toCurrencyId=${pkrCurrency.id}`,
      );
      if (latest) {
        patchDraft({ exchangeRate: latest.rate, exchangeRateSource: "Auto-fetched latest rate", exchangeRateIsManual: false });
      }
    } catch {
      // No latest rate captured yet for this pair — field stays blank, user enters one manually.
    }
  }
  const setShippingPerUnit = (v: string) => patchDraft({ shippingPerUnit: v });
  const setCommissionType = (v: NewOrderDraft["commissionType"]) => patchDraft({ commissionType: v });
  const setCommissionValue = (v: string) => patchDraft({ commissionValue: v });

  function updateLine(index: number, patch: Partial<NewOrderLine>) {
    setDraft((d) => ({ ...d, lines: d.lines.map((l, i) => (i === index ? { ...l, ...patch } : l)) }));
  }
  function addLine() {
    setDraft((d) => ({ ...d, lines: [...d.lines, emptyOrderLine()] }));
  }
  function removeLine(index: number) {
    setDraft((d) => ({ ...d, lines: d.lines.length > 1 ? d.lines.filter((_, i) => i !== index) : d.lines }));
  }
  function toggleAllowedGrade(index: number, gradeId: string) {
    updateLine(index, {
      allowedGradeIds: lines[index]!.allowedGradeIds.includes(gradeId)
        ? lines[index]!.allowedGradeIds.filter((g) => g !== gradeId)
        : [...lines[index]!.allowedGradeIds, gradeId],
    });
  }
  function setExactQty(index: number, gradeId: string, value: string) {
    updateLine(index, { exactQtyByGrade: { ...lines[index]!.exactQtyByGrade, [gradeId]: value } });
  }

  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  const [showNewCustomer, setShowNewCustomer] = useState(false);
  const [newCustomerDraft, setNewCustomerDraft, clearNewCustomerDraft, newCustomerDraftSavedAt] = useDraft<NewCustomerDraft>(
    "new-sales-order-customer",
    emptyNewCustomerDraft(),
  );
  const { name: newCustomerName, address: newCustomerAddress, city: newCustomerCity, country: newCustomerCountry, phone: newCustomerPhone } =
    newCustomerDraft;
  const setNewCustomerName = (v: string) => setNewCustomerDraft((d) => ({ ...d, name: v }));
  const setNewCustomerAddress = (v: string) => setNewCustomerDraft((d) => ({ ...d, address: v }));
  const setNewCustomerCity = (v: string) => setNewCustomerDraft((d) => ({ ...d, city: v }));
  const setNewCustomerCountry = (v: string) => setNewCustomerDraft((d) => ({ ...d, country: v }));
  const setNewCustomerPhone = (v: string) => setNewCustomerDraft((d) => ({ ...d, phone: v }));
  const [customerError, setCustomerError] = useState<string | null>(null);
  const [savingCustomer, setSavingCustomer] = useState(false);

  function customerLabel(c: Customer) {
    const locality = [c.city, c.country].filter(Boolean).join(", ");
    const parts = [c.name, c.address, locality, c.contact].filter(Boolean);
    return parts.join(" — ");
  }

  async function handleCreateCustomer(e: FormEvent) {
    e.preventDefault();
    setCustomerError(null);
    setSavingCustomer(true);
    try {
      const created = await api.post<Customer>("/customers", {
        name: newCustomerName,
        address: newCustomerAddress || undefined,
        city: newCustomerCity || undefined,
        country: newCustomerCountry || undefined,
        contact: newCustomerPhone || undefined,
      });
      await customers.reload();
      setCustomerId(created.id);
      setShowNewCustomer(false);
      clearNewCustomerDraft();
    } catch (err) {
      setCustomerError(err instanceof ApiError ? err.message : "Could not create customer");
    } finally {
      setSavingCustomer(false);
    }
  }

  const totalQuantityPreview = lines.reduce((sum, l) => sum + (Number(l.quantity) || 0), 0);
  const grossPreview = lines.reduce((sum, l) => sum + (Number(l.quantity) || 0) * (Number(l.unitPrice) || 0), 0);
  const discountAmountPreview = lines.reduce((sum, l) => sum + lineDiscountAmount(l), 0);
  const shippingPerUnitNum = Number(shippingPerUnit) || 0;
  const subtotalPreview = grossPreview - discountAmountPreview;
  const shippingTotalPreview = shippingPerUnitNum * totalQuantityPreview;
  const commissionBasePreview = subtotalPreview - shippingTotalPreview;
  const commissionValueNum = Number(commissionValue) || 0;
  const commissionAmountPreview =
    commissionType === "percentage" ? (commissionBasePreview * commissionValueNum) / 100 : commissionType === "fixed" ? commissionValueNum : 0;
  const netTotalPreview = subtotalPreview - shippingTotalPreview - commissionAmountPreview;

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const created = await api.post<SalesOrder>("/sales/orders", {
        customerId,
        channelId,
        externalOrderId: externalOrderId || undefined,
        currencyId,
        exchangeRate: isNonPkrCurrency ? Number(exchangeRate) : undefined,
        exchangeRateSource: isNonPkrCurrency ? exchangeRateSource || undefined : undefined,
        isManualOverride: isNonPkrCurrency ? exchangeRateIsManual : undefined,
        overrideReason: isNonPkrCurrency && exchangeRateIsManual ? exchangeRateSource : undefined,
        shippingPerUnit: shippingPerUnit ? Number(shippingPerUnit) : undefined,
        commissionType: commissionType === "none" ? undefined : commissionType,
        commissionValue: commissionType === "none" ? undefined : Number(commissionValue) || 0,
        lines: lines.map((line) => ({
          productId: line.productId,
          quantity: Number(line.quantity),
          unitPrice: line.unitPrice ? Number(line.unitPrice) : undefined,
          discountType: line.discountType === "none" ? undefined : line.discountType,
          discountValue: line.discountType === "none" ? undefined : Number(line.discountValue) || 0,
          gradeRequirementType: line.gradeRequirementType,
          allowedGradeIds: line.gradeRequirementType === "allowed_set" ? line.allowedGradeIds : undefined,
          exactGradeQuantities:
            line.gradeRequirementType === "exact_composition"
              ? Object.fromEntries(Object.entries(line.exactQtyByGrade).filter(([, v]) => Number(v) > 0).map(([k, v]) => [k, Number(v)]))
              : undefined,
        })),
      });
      clearDraft();
      setSuccessMessage(`Order ${created.orderNumber} created.`);
      orders.reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not create order");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <h1>Sales Orders</h1>
        {has("order.create") && (
          <button
            onClick={() => {
              setShowForm((v) => !v);
              setSuccessMessage(null);
            }}
          >
            {showForm ? "Cancel" : "+ New order"}
          </button>
        )}
      </div>

      {successMessage && !showForm && <div className="panel success-banner">{successMessage}</div>}

      {showForm && (
        <form className="panel" onSubmit={handleCreate}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <h3 style={{ margin: 0 }}>New sales order</h3>
            <DraftStatus lastSavedAt={draftSavedAt} />
          </div>
          <p style={{ color: "var(--text-muted)", fontSize: 12 }}>The order number is assigned automatically once created.</p>
          {error && <div className="error-banner">{error}</div>}
          <div className="form-row">
            <div className="field">
              <label>Customer — name, address, city, country, phone</label>
              <div style={{ display: "flex", gap: 6 }}>
                <select value={customerId} onChange={(e) => setCustomerId(e.target.value)} required style={{ flex: 1 }}>
                  <option value="">Select...</option>
                  {customers.data?.map((c) => (
                    <option key={c.id} value={c.id}>
                      {customerLabel(c)}
                    </option>
                  ))}
                </select>
                <button type="button" className="secondary" onClick={() => setShowNewCustomer((v) => !v)}>
                  {showNewCustomer ? "Cancel" : "+ New"}
                </button>
              </div>
            </div>
            <div className="field">
              <label>Channel</label>
              <select value={channelId} onChange={(e) => setChannelId(e.target.value)} required>
                <option value="">Select...</option>
                {channels.data?.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {showNewCustomer && (
            <div className="panel" style={{ marginBottom: 12 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <h4 style={{ margin: 0 }}>New customer</h4>
                <DraftStatus lastSavedAt={newCustomerDraftSavedAt} />
              </div>
              {customerError && <div className="error-banner">{customerError}</div>}
              <div className="form-row">
                <div className="field">
                  <label>Name</label>
                  <input value={newCustomerName} onChange={(e) => setNewCustomerName(e.target.value)} required />
                </div>
                <div className="field">
                  <label>Address</label>
                  <input value={newCustomerAddress} onChange={(e) => setNewCustomerAddress(e.target.value)} />
                </div>
              </div>
              <div className="form-row">
                <div className="field">
                  <label>City</label>
                  <input value={newCustomerCity} onChange={(e) => setNewCustomerCity(e.target.value)} />
                </div>
                <div className="field">
                  <label>Country</label>
                  <input value={newCustomerCountry} onChange={(e) => setNewCustomerCountry(e.target.value)} />
                </div>
                <div className="field">
                  <label>Phone number</label>
                  <input value={newCustomerPhone} onChange={(e) => setNewCustomerPhone(e.target.value)} />
                </div>
              </div>
              <button type="button" disabled={savingCustomer || !newCustomerName} onClick={handleCreateCustomer}>
                {savingCustomer ? "Saving..." : "Save customer"}
              </button>
            </div>
          )}
          <div className="form-row">
            <div className="field">
              <label>Platform order # (Fleek, Poshmark, etc. — optional)</label>
              <input
                value={externalOrderId}
                onChange={(e) => setExternalOrderId(e.target.value)}
                placeholder="e.g. the order ID shown on the selling platform"
              />
            </div>
            <div className="field">
              <label>Currency</label>
              <select value={currencyId} onChange={(e) => setCurrencyId(e.target.value)} required>
                <option value="">Select...</option>
                {currencies.data?.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.code}
                  </option>
                ))}
              </select>
            </div>
            {isNonPkrCurrency && (
              <div className="field" style={{ maxWidth: 200 }}>
                <label>
                  Exchange rate (1 {selectedCurrency!.code} = ? PKR)
                </label>
                <input
                  type="number"
                  min={0.000001}
                  step="0.000001"
                  value={exchangeRate}
                  onChange={(e) => patchDraft({ exchangeRate: e.target.value, exchangeRateIsManual: true })}
                  required
                />
              </div>
            )}
          </div>
          {isNonPkrCurrency && (
            <div className="form-row">
              <div className="field">
                <label>{exchangeRateIsManual ? "Reason for this rate (required — you changed it)" : "Rate source"}</label>
                <input
                  value={exchangeRateSource}
                  onChange={(e) => patchDraft({ exchangeRateSource: e.target.value })}
                  placeholder={exchangeRateIsManual ? "e.g. bank rate quoted today, customer-agreed rate" : undefined}
                  required={exchangeRateIsManual}
                />
              </div>
            </div>
          )}
          <p style={{ color: "var(--text-muted)", fontSize: 12 }}>Line items (mixed-grade, no ratio promised, unless a grade requirement is set per line):</p>
          {lines.map((line, index) => (
            <div key={index} className="panel" style={{ marginBottom: 12 }}>
              <div className="form-row">
                <div className="field">
                  <label>Product</label>
                  <select value={line.productId} onChange={(e) => updateLine(index, { productId: e.target.value })} required>
                    <option value="">Select...</option>
                    {products.data?.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.skuCode} — {p.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="field">
                  <label>Quantity</label>
                  <input type="number" value={line.quantity} onChange={(e) => updateLine(index, { quantity: e.target.value })} required min={1} />
                </div>
                <div className="field">
                  <label>Unit price (optional)</label>
                  <input type="number" value={line.unitPrice} onChange={(e) => updateLine(index, { unitPrice: e.target.value })} min={0} step="0.01" />
                </div>
                <div className="field" style={{ maxWidth: 140 }}>
                  <label>Line total</label>
                  <p style={{ margin: "6px 0", fontWeight: 600 }}>{lineTotal(line).toLocaleString()}</p>
                </div>
                {lines.length > 1 && (
                  <div className="field" style={{ justifyContent: "flex-end" }}>
                    <label>&nbsp;</label>
                    <button type="button" className="secondary" onClick={() => removeLine(index)}>
                      Remove
                    </button>
                  </div>
                )}
              </div>

              <div className="form-row">
                <div className="field">
                  <label>Discount</label>
                  <select value={line.discountType} onChange={(e) => updateLine(index, { discountType: e.target.value as NewOrderLine["discountType"] })}>
                    <option value="none">No discount</option>
                    <option value="percentage">Percentage (%)</option>
                    <option value="fixed">Fixed amount</option>
                  </select>
                </div>
                {line.discountType !== "none" && (
                  <div className="field">
                    <label>{line.discountType === "percentage" ? "Discount %" : "Discount amount"}</label>
                    <input
                      type="number"
                      value={line.discountValue}
                      onChange={(e) => updateLine(index, { discountValue: e.target.value })}
                      min={0}
                      step="0.01"
                    />
                  </div>
                )}
                <div className="field">
                  <label>Grade requirement</label>
                  <select
                    value={line.gradeRequirementType}
                    onChange={(e) => updateLine(index, { gradeRequirementType: e.target.value as NewOrderLine["gradeRequirementType"] })}
                  >
                    <option value="none">None — mixed grade, no ratio promised</option>
                    <option value="allowed_set">Allowed grades only</option>
                    <option value="exact_composition">Exact composition</option>
                  </select>
                </div>
              </div>

              {line.gradeRequirementType === "allowed_set" && (
                <div className="field">
                  <label>Which grades are allowed?</label>
                  <div style={{ display: "flex", gap: 10 }}>
                    {grades.data?.map((g) => (
                      <label key={g.id} style={{ display: "flex", gap: 4, alignItems: "center", fontSize: 13 }}>
                        <input
                          type="checkbox"
                          style={{ width: "auto" }}
                          checked={line.allowedGradeIds.includes(g.id)}
                          onChange={() => toggleAllowedGrade(index, g.id)}
                        />
                        {g.code}
                      </label>
                    ))}
                  </div>
                </div>
              )}

              {line.gradeRequirementType === "exact_composition" && (
                <div className="field">
                  <label>Required quantity per grade (must sum to the line quantity)</label>
                  <div style={{ display: "flex", gap: 10 }}>
                    {grades.data?.map((g) => (
                      <div key={g.id} style={{ display: "flex", gap: 4, alignItems: "center" }}>
                        <span style={{ fontSize: 12 }}>{g.code}</span>
                        <input
                          type="number"
                          style={{ width: 60 }}
                          min={0}
                          value={line.exactQtyByGrade[g.id] ?? ""}
                          onChange={(e) => setExactQty(index, g.id, e.target.value)}
                        />
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ))}
          <div style={{ marginBottom: 12 }}>
            <button type="button" className="secondary" onClick={addLine}>
              + Add line
            </button>
          </div>

          <div className="form-row">
            <div className="field">
              <label>Shipping per piece (optional)</label>
              <input type="number" value={shippingPerUnit} onChange={(e) => setShippingPerUnit(e.target.value)} min={0} step="0.01" />
              {shippingPerUnitNum > 0 && (
                <p style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  {shippingPerUnitNum} × {totalQuantityPreview} pcs = {shippingTotalPreview.toLocaleString()} total shipping
                </p>
              )}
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

          {totalQuantityPreview > 0 && (
            <p style={{ fontSize: 12, color: "var(--text-muted)" }}>
              Gross {grossPreview.toLocaleString()}
              {discountAmountPreview > 0 && ` − discount ${discountAmountPreview.toLocaleString()}`} = subtotal {subtotalPreview.toLocaleString()} −
              shipping {shippingTotalPreview.toLocaleString()}
              {commissionType !== "none" && ` − commission ${commissionAmountPreview.toLocaleString()} (on ${commissionBasePreview.toLocaleString()})`}{" "}
              = <strong>net {netTotalPreview.toLocaleString()} {selectedCurrency?.code ?? ""}</strong> ({totalQuantityPreview} pcs across{" "}
              {lines.length} line
              {lines.length === 1 ? "" : "s"})
              {isNonPkrCurrency && exchangeRate && (
                <> — ≈ {(netTotalPreview * (Number(exchangeRate) || 0)).toLocaleString()} PKR at the rate above</>
              )}
            </p>
          )}

          <button type="submit" disabled={submitting}>
            {submitting ? "Creating..." : "Create order"}
          </button>
        </form>
      )}

      <div className="panel">
        {orders.loading && <p>Loading...</p>}
        {orders.error && <div className="error-banner">{orders.error}</div>}
        {orders.data && (
          <table>
            <thead>
              <tr>
                <th>Order #</th>
                <th>Platform Order #</th>
                <th>Customer</th>
                <th>Order Status</th>
                <th>Delivery Progress</th>
                <th>Payment Status</th>
                <th>Total Pieces</th>
                <th>Order Amount</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {orders.data.map((o) => {
                const editable = (o.orderStatus === "Draft" || o.orderStatus === "Booked") && o.paymentStatusDisplay === "Unpaid";
                return (
                  <tr key={o.id}>
                    <td>
                      <Link to={`/sales/${o.id}`}>{o.orderNumber}</Link>
                    </td>
                    <td>{o.externalOrderId ?? "—"}</td>
                    <td>
                      <Link to={`/customers/${o.customer.id}`}>{o.customer.name}</Link>
                    </td>
                    <td>
                      <span className="badge">{o.orderStatus}</span>
                    </td>
                    <td>
                      <span className="badge">{o.deliveryProgress.state}</span>{" "}
                      {Number(o.deliveryProgress.deliveredQuantity)} / {Number(o.deliveryProgress.totalQuantity)}
                    </td>
                    <td>
                      <span className="badge">{o.paymentStatusDisplay}</span>
                    </td>
                    <td>{o.lines.reduce((sum, l) => sum + Number(l.quantity), 0).toLocaleString()}</td>
                    <td>
                      {Number(o.costSummary?.netTotal ?? 0).toLocaleString()}{" "}
                      {currencies.data?.find((c) => c.id === o.currencyId)?.code ?? ""}
                    </td>
                    <td>
                      <Link to={`/sales/${o.id}`}>View</Link>
                      {editable && has("order.create") && (
                        <>
                          {" · "}
                          <Link to={`/sales/${o.id}`}>Edit</Link>
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

