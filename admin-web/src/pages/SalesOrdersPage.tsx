import { useState, useEffect, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useAuth } from "../auth/AuthContext";
import { useFetch } from "../api/useFetch";
import { api, ApiError } from "../api/client";
import { useDraft } from "../lib/useDraft";
import { DraftStatus } from "../components/DraftStatus";
import { labelFor } from "../lib/labels";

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
  flowType: string;
  defaultCommissionPct: string | null;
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
  channelId: string;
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
  // One tab taxonomy for every channel (docs/06-fleek-order-flow.md Part F1)
  // — see salesOrderService.ts's deriveOrderTab.
  tab: string;
  isFleek: boolean;
  hasOpenRefund: boolean;
  needsAttention: boolean;
}

interface StageCount {
  total: number;
  fleek: number;
  other: number;
}

const TABS = [
  "all",
  "accepted",
  "dispatched",
  "awaiting_payout",
  "in_transit",
  "delivered",
  "refunds",
  "cancelled",
  "needs_attention",
] as const;

/** For a Fleek order sitting in an actionable stage, the next action lives on the order detail page (F3) — this just names it. */
function nextStepLabel(order: SalesOrder): string | null {
  if (!order.isFleek) return null;
  switch (order.tab) {
    case "accepted":
      return "Dispatch";
    case "dispatched":
      return "Enter QC result";
    case "awaiting_payout":
      return "Record payout";
    case "in_transit":
      return "Mark delivered";
    case "delivered":
      return "Add refund";
    default:
      return null;
  }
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
  // Fleek-only — hidden unless the selected channel's flowType is "fleek".
  bundleType: "custom" | "direct";
  estimatedShipping: string;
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
    bundleType: "custom",
    estimatedShipping: "",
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
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = searchParams.get("tab") ?? "all";
  const page = Math.max(1, Number(searchParams.get("page")) || 1);
  const channelFilterId = searchParams.get("channelId") ?? "";

  function setTab(next: string) {
    setSearchParams((p) => {
      p.set("tab", next);
      p.delete("page");
      return p;
    });
  }
  function setPage(next: number) {
    setSearchParams((p) => {
      p.set("page", String(next));
      return p;
    });
  }
  function setChannelFilterId(next: string) {
    setSearchParams((p) => {
      if (next) p.set("channelId", next);
      else p.delete("channelId");
      p.delete("page");
      return p;
    });
  }

  const ordersQuery = new URLSearchParams();
  if (tab !== "all") ordersQuery.set("tab", tab);
  if (channelFilterId) ordersQuery.set("channelId", channelFilterId);
  ordersQuery.set("page", String(page));
  ordersQuery.set("pageSize", "25");
  const ordersPage = useFetch<{ orders: SalesOrder[]; total: number; page: number; pageSize: number }>(
    `/sales/orders?${ordersQuery.toString()}`,
    [tab, channelFilterId, page],
  );
  const orders = { ...ordersPage, data: ordersPage.data?.orders };
  const stageCounts = useFetch<Record<string, StageCount>>("/sales/orders/stage-counts", [ordersPage.data]);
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
  const selectedChannel = channels.data?.find((c) => c.id === channelId);
  const isFleekChannel = selectedChannel?.flowType === "fleek";

  function setChannelId(v: string) {
    const channel = channels.data?.find((c) => c.id === v);
    const patch: Partial<NewOrderDraft> = { channelId: v };
    if (channel?.flowType === "fleek") {
      // Part F2: a Fleek order's currency is always GBP, and commission
      // defaults from the channel (still editable) rather than "no commission".
      const gbp = currencies.data?.find((c) => c.code === "GBP");
      if (gbp) patch.currencyId = gbp.id;
      if (channel.defaultCommissionPct) {
        patch.commissionType = "percentage";
        patch.commissionValue = channel.defaultCommissionPct;
      }
    }
    patchDraft(patch);
    if (patch.currencyId) void setCurrencyId(patch.currencyId);
  }
  const pkrCurrency = currencies.data?.find((c) => c.code === "PKR");
  const selectedCurrency = currencies.data?.find((c) => c.id === currencyId);
  const isNonPkrCurrency = !!selectedCurrency && selectedCurrency.code !== "PKR";
  // A Fleek order never shows a rate field — acceptFleekOrder locks the
  // latest daily-refreshed rate itself (the owner's choice, Part C1).
  const showExchangeRateFields = isNonPkrCurrency && !isFleekChannel;
  const setBundleType = (v: NewOrderDraft["bundleType"]) => patchDraft({ bundleType: v, estimatedShipping: v === "direct" ? "" : draft.estimatedShipping });
  const setEstimatedShipping = (v: string) => patchDraft({ estimatedShipping: v });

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
        exchangeRate: showExchangeRateFields ? Number(exchangeRate) : undefined,
        exchangeRateSource: showExchangeRateFields ? exchangeRateSource || undefined : undefined,
        isManualOverride: showExchangeRateFields ? exchangeRateIsManual : undefined,
        overrideReason: showExchangeRateFields && exchangeRateIsManual ? exchangeRateSource : undefined,
        shippingPerUnit: shippingPerUnit ? Number(shippingPerUnit) : undefined,
        commissionType: commissionType === "none" ? undefined : commissionType,
        commissionValue: commissionType === "none" ? undefined : Number(commissionValue) || 0,
        bundleType: isFleekChannel ? draft.bundleType : undefined,
        estimatedShipping: isFleekChannel && draft.bundleType === "custom" && draft.estimatedShipping ? Number(draft.estimatedShipping) : undefined,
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
              <label>{isFleekChannel ? "Fleek order ID (required)" : "Platform order # (Fleek, Poshmark, etc. — optional)"}</label>
              <input
                value={externalOrderId}
                onChange={(e) => setExternalOrderId(e.target.value)}
                placeholder="e.g. the order ID shown on the selling platform"
                required={isFleekChannel}
              />
              {isFleekChannel && <p style={{ fontSize: 12, color: "var(--text-muted)" }}>A duplicate Fleek order ID is rejected.</p>}
            </div>
            <div className="field">
              <label>Currency{isFleekChannel && " (always GBP for Fleek)"}</label>
              <select value={currencyId} onChange={(e) => setCurrencyId(e.target.value)} required disabled={isFleekChannel}>
                <option value="">Select...</option>
                {currencies.data?.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.code}
                  </option>
                ))}
              </select>
            </div>
            {showExchangeRateFields && (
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
          {isFleekChannel && (
            <p style={{ fontSize: 12, color: "var(--text-muted)" }}>
              The GBP → PKR rate locks automatically from the latest daily rate once this order is accepted — nothing to enter here.
            </p>
          )}
          {showExchangeRateFields && (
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
          {isFleekChannel && (
            <div className="form-row">
              <div className="field">
                <label>Bundle type</label>
                <select value={draft.bundleType} onChange={(e) => setBundleType(e.target.value as NewOrderDraft["bundleType"])}>
                  <option value="custom">Custom bundle (we pay shipping, Fleek deducts it from the payout)</option>
                  <option value="direct">Direct bundle (customer pays Fleek directly — never in our books)</option>
                </select>
              </div>
              {draft.bundleType === "custom" && (
                <div className="field">
                  <label>Estimated shipping (£, optional — actual is entered at payout)</label>
                  <input type="number" value={draft.estimatedShipping} onChange={(e) => setEstimatedShipping(e.target.value)} min={0} step="0.01" />
                </div>
              )}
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
            {!isFleekChannel && (
              <div className="field">
                <label>Shipping per piece (optional)</label>
                <input type="number" value={shippingPerUnit} onChange={(e) => setShippingPerUnit(e.target.value)} min={0} step="0.01" />
                {shippingPerUnitNum > 0 && (
                  <p style={{ fontSize: 12, color: "var(--text-muted)" }}>
                    {shippingPerUnitNum} × {totalQuantityPreview} pcs = {shippingTotalPreview.toLocaleString()} total shipping
                  </p>
                )}
              </div>
            )}
            <div className="field">
              <label>Commission{isFleekChannel && " (from channel default, editable)"}</label>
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

          {isFleekChannel && totalQuantityPreview > 0 ? (
            <p style={{ fontSize: 12, color: "var(--text-muted)" }}>
              Order value £{subtotalPreview.toLocaleString()} · Commission £{commissionAmountPreview.toLocaleString()}
              {draft.bundleType === "custom" && draft.estimatedShipping && ` · Est. shipping £${(Number(draft.estimatedShipping) || 0).toLocaleString()}`} ·{" "}
              <strong>
                Expected payout £
                {(
                  subtotalPreview -
                  commissionAmountPreview -
                  (draft.bundleType === "custom" ? Number(draft.estimatedShipping) || 0 : 0)
                ).toLocaleString()}
              </strong>{" "}
              ({totalQuantityPreview} pcs)
            </p>
          ) : (
            totalQuantityPreview > 0 && (
              <p style={{ fontSize: 12, color: "var(--text-muted)" }}>
                Gross {grossPreview.toLocaleString()}
                {discountAmountPreview > 0 && ` − discount ${discountAmountPreview.toLocaleString()}`} = subtotal {subtotalPreview.toLocaleString()} −
                shipping {shippingTotalPreview.toLocaleString()}
                {commissionType !== "none" && ` − commission ${commissionAmountPreview.toLocaleString()} (on ${commissionBasePreview.toLocaleString()})`}{" "}
                = <strong>net {netTotalPreview.toLocaleString()} {selectedCurrency?.code ?? ""}</strong> ({totalQuantityPreview} pcs across{" "}
                {lines.length} line
                {lines.length === 1 ? "" : "s"})
                {showExchangeRateFields && exchangeRate && (
                  <> — ≈ {(netTotalPreview * (Number(exchangeRate) || 0)).toLocaleString()} PKR at the rate above</>
                )}
              </p>
            )
          )}

          <button type="submit" disabled={submitting}>
            {submitting ? "Creating..." : "Create order"}
          </button>
        </form>
      )}

      <div className="tabs">
        {TABS.map((t) => {
          const count = stageCounts.data?.[t];
          return (
            <button key={t} type="button" className={tab === t ? "active" : ""} onClick={() => setTab(t)}>
              {labelFor(t)}
              {count && count.total > 0 ? ` (${count.total})` : ""}
            </button>
          );
        })}
      </div>

      <div className="panel" style={{ display: "flex", gap: 12, alignItems: "flex-end" }}>
        <div className="field" style={{ marginBottom: 0, maxWidth: 260 }}>
          <label>Channel</label>
          <select value={channelFilterId} onChange={(e) => setChannelFilterId(e.target.value)}>
            <option value="">All channels</option>
            {channels.data?.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
          </select>
        </div>
        {stageCounts.data?.[tab] && (
          <p style={{ fontSize: 12, color: "var(--text-muted)", margin: 0 }}>
            {stageCounts.data[tab]!.total} order{stageCounts.data[tab]!.total === 1 ? "" : "s"} in this tab — {stageCounts.data[tab]!.fleek} Fleek ·{" "}
            {stageCounts.data[tab]!.other} other channels
          </p>
        )}
      </div>

      <div className="panel">
        {orders.loading && <p>Loading...</p>}
        {orders.error && <div className="error-banner">{orders.error}</div>}
        {orders.data && (
          <>
            <table>
              <thead>
                <tr>
                  <th>Order #</th>
                  <th>Platform Order #</th>
                  <th>Customer</th>
                  <th>Channel</th>
                  <th>Stage</th>
                  <th>Payment Status</th>
                  <th>Total Pieces</th>
                  <th>Order Amount</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {orders.data.map((o) => {
                  const editable = (o.orderStatus === "Draft" || o.orderStatus === "Booked") && o.paymentStatusDisplay === "Unpaid";
                  const nextStep = nextStepLabel(o);
                  const channel = channels.data?.find((c) => c.id === o.channelId);
                  return (
                    <tr key={o.id}>
                      <td>
                        <Link to={`/sales/${o.id}`}>{o.orderNumber}</Link>
                      </td>
                      <td>{o.externalOrderId ?? "—"}</td>
                      <td>
                        <Link to={`/customers/${o.customer.id}`}>{o.customer.name}</Link>
                      </td>
                      <td>{channel?.label ?? "—"}</td>
                      <td>
                        <span className="badge">{labelFor(o.tab)}</span>
                        {o.hasOpenRefund && <span className="badge" style={{ marginLeft: 4, background: "#fef2f2", color: "var(--danger)" }}>Refund</span>}
                        {o.needsAttention && <span className="badge" style={{ marginLeft: 4, background: "#fffbeb", color: "#b45309" }}>Attention</span>}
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
                        {nextStep && (
                          <>
                            {" · "}
                            <Link to={o.tab === "awaiting_payout" ? "/finance?tab=fleek-payouts" : `/sales/${o.id}`}>{nextStep} →</Link>
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 12 }}>
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                Page {ordersPage.data?.page ?? page} of {Math.max(1, Math.ceil((ordersPage.data?.total ?? 0) / (ordersPage.data?.pageSize ?? 25)))} (
                {ordersPage.data?.total ?? 0} orders)
              </span>
              <div style={{ display: "flex", gap: 6 }}>
                <button type="button" className="secondary" disabled={page <= 1} onClick={() => setPage(page - 1)}>
                  ← Prev
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={page * (ordersPage.data?.pageSize ?? 25) >= (ordersPage.data?.total ?? 0)}
                  onClick={() => setPage(page + 1)}
                >
                  Next →
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

