import { describe, expect, it } from "vite-plus/test";
import { overpaymentSteps, splitInvoicePayments } from "./overpayment";

describe("splitInvoicePayments", () => {
  it("keeps a fils either side of the invoice total", () => {
    expect(splitInvoicePayments(10.004, 10.005, "KWD")).toEqual({ applied: 10.004, overpaid: 0 });
    expect(splitInvoicePayments(10.006, 10.005, "KWD")).toEqual({
      applied: 10.005,
      overpaid: 0.001,
    });
  });

  it("shows the total as paid and the rest as overpaid", () => {
    expect(splitInvoicePayments(250, 200)).toEqual({ applied: 200, overpaid: 50 });
  });
  it("leaves a partial or exact payment alone", () => {
    expect(splitInvoicePayments(40, 100)).toEqual({ applied: 40, overpaid: 0 });
    expect(splitInvoicePayments(100, 100)).toEqual({ applied: 100, overpaid: 0 });
  });
  it("works in cents", () => {
    expect(splitInvoicePayments(0.3, 0.1 + 0.2)).toEqual({ applied: 0.3, overpaid: 0 });
    expect(splitInvoicePayments(10.01, 10)).toEqual({ applied: 10, overpaid: 0.01 });
  });
});

describe("overpaymentSteps", () => {
  const moves = [
    { date: "2026-12-01", minor: 20 },
    { date: "2026-11-30", minor: 110 },
  ];
  it("adds each day's own excess", () => {
    expect(overpaymentSteps(100, 30, moves)).toEqual([
      { date: "2026-11-30", minor: 10 },
      { date: "2026-12-01", minor: 20 },
    ]);
  });
  it("goes no higher than a credit that isn't what the payments leave", () => {
    expect(overpaymentSteps(100, 15, moves)).toEqual([
      { date: "2026-11-30", minor: 10 },
      { date: "2026-12-01", minor: 5 },
    ]);
  });
});
