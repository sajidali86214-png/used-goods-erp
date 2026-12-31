// Human labels for backend codes (docs/06-fleek-order-flow.md Part F5) — one
// place to translate a stage/type/code into display text, so every screen
// reads the same words for the same thing.
const LABELS: Record<string, string> = {
  // Order tabs / Fleek stages
  all: "All",
  accepted: "Accepted",
  dispatched: "Waiting QC",
  awaiting_payout: "Awaiting payout",
  in_transit: "In transit",
  delivered: "Delivered",
  cancelled: "Cancelled",
  closed: "Closed",
  refunds: "Refunds",
  needs_attention: "Needs attention",

  // QC results
  all_approved: "All approved",
  partly_approved: "Partly approved",
  rejected: "Rejected",

  // Bundle types
  custom: "Custom bundle",
  direct: "Direct bundle",

  // Fleek payout line types
  order_settlement: "Order settlement",
  shipping: "Shipping",
  refund_deduction: "Refund deduction",
  cancellation_fee: "Cancellation fee",
  other_deduction: "Other deduction",

  // Refund settlement method
  bank: "Bank",
  fleek_deduction: "Deducted from next payout",
};

export function labelFor(code: string | null | undefined): string {
  if (!code) return "—";
  return LABELS[code] ?? code;
}
