import { describe, expect, it } from "vite-plus/test";
import {
  normalizeOnlineStatus,
  onlineTxFromOrder,
  onlineTxSummary,
  refundedAmountOf,
} from "./online-payment-list";

describe("online payment status", () => {
  it("lists a partly refunded payment as partially refunded, not refunded", () => {
    expect(normalizeOnlineStatus("partially_refunded", "Unknown")).toBe("Partially Refunded");
    expect(normalizeOnlineStatus("refunded", "Unknown")).toBe("Refunded");
    expect(normalizeOnlineStatus("paid", "Unknown")).toBe("Succeeded");
    expect(normalizeOnlineStatus("", "Succeeded")).toBe("Succeeded");
    expect(normalizeOnlineStatus("mystery", "Succeeded")).toBe("Unknown");
  });

  it("reads the refunded amount from the order", () => {
    expect(refundedAmountOf({ refunded_amount: "15.00" })).toBe("15.00");
    expect(refundedAmountOf({ refunded_amount: "0.00" })).toBeNull();
    expect(refundedAmountOf({})).toBeNull();
    expect(refundedAmountOf(null)).toBeNull();
  });

  it("includes partially refunded payments in summary totals with collected, fee, and refunded amounts", () => {
    const summary = onlineTxSummary([
      onlineTxFromOrder({
        sourceId: "ord-1",
        status: "partially_refunded",
        amount: "100.00",
        feeAmount: "3.20",
        currencyCode: "USD",
        gateway: "Stripe",
        rawJson: { refunded_amount: "10.00" },
      }),
      onlineTxFromOrder({
        sourceId: "ord-2",
        status: "paid",
        amount: "50.00",
        feeAmount: "1.75",
        currencyCode: "USD",
        gateway: "Stripe",
        rawJson: {},
      }),
      onlineTxFromOrder({
        sourceId: "ord-3",
        status: "refunded",
        amount: "40.00",
        feeAmount: "1.46",
        currencyCode: "USD",
        gateway: "Stripe",
        rawJson: { refunded_amount: "40.00" },
      }),
    ]);
    expect(summary.totals).toEqual([
      { currency: "USD", gross: 150, refunded: 10, fees: 4.95, hasFees: true },
    ]);
  });
});
