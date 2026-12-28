import { describe, expect, it } from "vite-plus/test";
import {
  computeClientStatement,
  computeClientStatements,
  endSentence,
  statementCsvRows,
  statementCurrencies,
} from "./client-statement";
import { documentTranslator } from "./document-i18n";

const inv = (sourceId: string, amount: string, createDate: string, extra = {}) => ({
  sourceId,
  invoiceNumber: sourceId,
  amount,
  createDate,
  status: "sent",
  ...extra,
});

describe("computeClientStatement", () => {
  it("counts card payments, credit notes and credit refunds, and skips drafts and other currencies", () => {
    const st = computeClientStatement({
      currency: "USD",
      invoices: [
        inv("0001", "300.00", "2026-01-05"),
        inv("0002", "999.00", "2026-01-06", { status: "draft" }),
        inv("0003", "500.00", "2026-01-07", { currencyCode: "EUR" }),
      ],
      payments: [
        {
          sourceId: "p1",
          invoiceSourceId: "0001",
          amount: "100.00",
          date: "2026-01-10",
          type: "Credit Card",
        },
        // Applying a credit moves credit the statement already counted.
        {
          sourceId: "p2",
          invoiceSourceId: "0001",
          amount: "40.00",
          date: "2026-01-12",
          type: "Credit",
          fromCredit: true,
        },
      ],
      credits: [
        {
          sourceId: "c1",
          creditNumber: "C1",
          creditType: "credit",
          amount: "40.00",
          date: "2026-01-11",
          rawJson: { refunds: [] },
        },
        {
          sourceId: "c2",
          creditNumber: "C2",
          creditType: "credit",
          amount: "25.00",
          date: "2026-01-11",
          rawJson: { refunds: [{ id: "r1", amount: "5.00", date: "2026-01-20" }] },
        },
        {
          sourceId: "c3",
          creditNumber: "C3",
          amount: "70.00",
          date: "2026-01-11",
          status: "draft",
        },
      ],
    });
    expect(st.rows.map((r) => [r.kind, r.balanceMinor])).toEqual([
      ["invoice", 30000],
      ["payment", 20000],
      ["credit_note", 16000],
      ["credit_note", 13500],
      ["credit_refund", 14000],
    ]);
    expect(st).toMatchObject({
      invoicedMinor: 30000,
      paidMinor: 10000,
      creditedMinor: 6000,
      closingMinor: 14000,
      creditBalanceMinor: 2000,
    });
  });

  it("counts a payment as received when its method is only called Credit", () => {
    const st = computeClientStatement({
      currency: "USD",
      invoices: [inv("0001", "100.00", "2026-02-01")],
      payments: [
        {
          sourceId: "p1",
          invoiceSourceId: "0001",
          amount: "100.00",
          date: "2026-02-05",
          type: "Credit",
          fromCredit: false,
        },
      ],
      credits: [],
    });
    expect([st.paidMinor, st.closingMinor, st.creditBalanceMinor]).toEqual([10000, 0, 0]);
  });

  it("brings earlier activity forward and leaves out later activity", () => {
    const st = computeClientStatement({
      currency: "USD",
      start: "2026-02-01",
      end: "2026-02-28",
      invoices: [
        inv("0001", "100.00", "2026-01-15"),
        inv("0002", "50.00", "2026-02-10"),
        inv("0003", "70.00", "2026-03-01"),
      ],
      payments: [{ sourceId: "p1", amount: "30.00", date: "2026-02-20", type: "Cash" }],
      credits: [],
    });
    expect(st).toMatchObject({
      start: "2026-02-01",
      end: "2026-02-28",
      openingMinor: 10000,
      invoicedMinor: 5000,
      paidMinor: 3000,
      closingMinor: 12000,
    });
    expect(st.rows.map((r) => r.balanceMinor)).toEqual([15000, 12000]);
  });

  it("exports a refund as a line of its own, also when all of the payment went back", () => {
    const st = computeClientStatement({
      currency: "USD",
      invoices: [inv("0001", "100.00", "2026-01-05")],
      payments: [
        {
          sourceId: "p1",
          invoiceSourceId: "0001",
          amount: "0.00",
          received: 100,
          refunds: [{ date: "2026-02-20", amount: 100 }],
          date: "2026-01-10",
          type: "Credit Card",
        },
      ],
      credits: [],
    });
    expect(
      statementCsvRows(st, documentTranslator("en"), "2026-02-28").map((r) => [
        r.Date,
        r.Document,
        r.Description,
        r.Amount,
        r["Payment / Credit"],
        r.Balance,
      ]),
    ).toEqual([
      ["2026-01-05", "Invoice #0001", "", "100.00", "", "100.00"],
      ["2026-01-10", "Payment (Credit Card)", "Applied to invoice #0001", "", "100.00", "0.00"],
      ["2026-02-20", "Refund", "Invoice #0001", "100.00", "", "100.00"],
      ["2026-02-28", "Balance Due (USD)", undefined, undefined, undefined, "100.00"],
    ]);
  });

  it("ignores a period that isn't a date", () => {
    const st = computeClientStatement({
      currency: "USD",
      start: "nope",
      invoices: [inv("0001", "100.00", "2026-01-15")],
      payments: [],
      credits: [],
    });
    expect(st.start).toBeNull();
    expect(st.closingMinor).toBe(10000);
  });
});

describe("endSentence", () => {
  it("doesn't double a period", () => {
    expect(`${endSentence("Statement of Account for Acme Inc.")} Please pay.`).toBe(
      "Statement of Account for Acme Inc. Please pay.",
    );
    expect(endSentence("Statement of Account for Acme")).toBe("Statement of Account for Acme.");
  });
});

describe("online payments kept as credit, and other currencies", () => {
  it("counts a payment for a deleted invoice (kept as credit) as received", () => {
    const st = computeClientStatement({
      currency: "USD",
      invoices: [
        inv("0001", "100.00", "2026-01-05"),
        inv("0002", "45.00", "2026-01-06", { visibilityState: 1 }),
      ],
      payments: [],
      credits: [
        {
          sourceId: "c11",
          creditNumber: "0000011",
          creditType: "overpayment",
          amount: "45.00",
          date: "2026-01-08",
          description: "Stripe payment for deleted invoice #0002 (pi_test)",
          rawJson: {
            unapplied_payment: {
              gateway: "Stripe",
              invoice_number: "0002",
              invoice_source_id: "0002",
            },
          },
        },
      ],
    });
    expect(st.paidMinor).toBe(4500);
    expect(st.closingMinor).toBe(5500);
    expect(st.rows.map((r) => [r.kind, r.method, r.creditMinor])).toEqual([
      ["invoice", null, 0],
      ["payment", "Stripe", 4500],
    ]);
  });

  it("gives each other currency its own statement, the client's currency first", () => {
    const [cad, eur, usd, ...rest] = computeClientStatements({
      currency: "CAD",
      invoices: [
        inv("0001", "100.00", "2026-01-05"),
        inv("0002", "50.00", "2026-01-06", { currencyCode: "USD" }),
        inv("0003", "20.00", "2026-01-07", { currencyCode: "EUR" }),
        inv("0004", "70.00", "2026-01-07", { currencyCode: "GBP", status: "draft" }),
      ],
      payments: [
        // Stored without a currency: the client's own, never on another currency's statement.
        { sourceId: "p1", invoiceSourceId: "0001", amount: "30.00", date: "2026-01-10" },
        {
          sourceId: "p2",
          invoiceSourceId: "0002",
          amount: "50.00",
          date: "2026-01-10",
          currencyCode: "USD",
        },
      ],
      credits: [],
    });
    expect(rest).toEqual([]);
    expect([cad.currency, cad.closingMinor, cad.rows.length]).toEqual(["CAD", 7000, 2]);
    expect([eur.currency, eur.closingMinor]).toEqual(["EUR", 2000]);
    expect([usd.currency, usd.closingMinor, usd.paidMinor]).toEqual(["USD", 0, 5000]);
  });
});

describe("statement currencies and invoice links (#968)", () => {
  it("lists the client's currency first, then the others it has records in", () => {
    const input = {
      currency: "cad",
      invoices: [
        inv("1", "10", "2026-01-01", { currencyCode: "USD" }),
        inv("2", "10", "2026-01-01", { currencyCode: "GBP", status: "draft" }),
        inv("3", "10", "2026-01-01", { currencyCode: "EUR", visibilityState: 1 }),
      ],
      payments: [{ sourceId: "p", amount: "5", date: "2026-01-02", currencyCode: "AUD" }],
      credits: [],
    };
    expect(statementCurrencies(input)).toEqual(["CAD", "AUD", "USD"]);
  });

  it("gives invoice rows their id and due date, and payments their invoice", () => {
    const st = computeClientStatement({
      currency: "USD",
      invoices: [
        inv("i1", "100", "2026-01-01", { invoiceNumber: "0001", dueDate: "2026-01-31" }),
        inv("i2", "100", "2026-01-01", { invoiceNumber: "0002", visibilityState: 1 }),
      ],
      payments: [
        { sourceId: "p1", invoiceSourceId: "i1", amount: "40", date: "2026-01-05" },
        { sourceId: "p2", invoiceSourceId: "i2", amount: "10", date: "2026-01-06" },
      ],
      credits: [],
    });
    expect(st.rows.map((r) => [r.kind, r.number, r.invoiceSourceId, r.dueDate])).toEqual([
      ["invoice", "0001", "i1", "2026-01-31"],
      ["payment", "0001", "i1", null],
      // A deleted invoice isn't linked.
      ["payment", "0002", null, null],
    ]);
  });
});

describe("statement creditBalanceMinor and CSV summary (#1022)", () => {
  it("computes unused credit as of the statement end date across credit notes, prepayments, overpayments, applications and refunds", () => {
    const base = {
      currency: "USD",
      invoices: [inv("inv-1", "100.00", "2026-01-01"), inv("inv-2", "100.00", "2026-02-01")],
      payments: [
        // Overpays inv-1 by $30 on 2026-01-10.
        {
          sourceId: "p1",
          invoiceSourceId: "inv-1",
          amount: "130.00",
          date: "2026-01-10",
          type: "Check",
        },
        // Applies the $30 overpayment credit to inv-2 on 2026-02-15.
        {
          sourceId: "p2",
          invoiceSourceId: "inv-2",
          amount: "30.00",
          date: "2026-02-15",
          type: "Credit",
          fromCredit: true,
          creditNoteSourceId: "cn-over",
        },
      ],
      credits: [
        {
          sourceId: "cn-over",
          creditNumber: "C-OVER",
          creditType: "overpayment",
          amount: "30.00",
          date: "2026-01-10",
          rawJson: { overpayment_invoice_source_id: "inv-1" },
        },
        {
          sourceId: "cn-note",
          creditNumber: "C-NOTE",
          creditType: "credit",
          amount: "50.00",
          date: "2026-02-05",
          rawJson: { refunds: [{ id: "r1", amount: "15.00", date: "2026-03-01" }] },
        },
        {
          sourceId: "cn-prepay",
          creditNumber: "C-PREPAY",
          creditType: "prepayment",
          amount: "25.00",
          date: "2026-03-10",
        },
        // Other currency credit must not bleed into USD credit balance.
        {
          sourceId: "cn-eur",
          creditNumber: "C-EUR",
          creditType: "credit",
          currencyCode: "EUR",
          amount: "90.00",
          date: "2026-01-05",
        },
      ],
    };

    // Before any credit exists.
    expect(computeClientStatement({ ...base, end: "2026-01-09" }).creditBalanceMinor).toBe(0);
    // After $30 overpayment on Jan 10.
    expect(computeClientStatement({ ...base, end: "2026-01-31" }).creditBalanceMinor).toBe(3000);
    // After $50 credit note on Feb 5, before the $30 overpayment is applied on Feb 15.
    expect(computeClientStatement({ ...base, end: "2026-02-10" }).creditBalanceMinor).toBe(8000);
    // After $30 applied on Feb 15, before $15 refund on Mar 1.
    expect(computeClientStatement({ ...base, end: "2026-02-28" }).creditBalanceMinor).toBe(5000);
    // After $15 refund on Mar 1, before $25 prepayment on Mar 10.
    expect(computeClientStatement({ ...base, end: "2026-03-05" }).creditBalanceMinor).toBe(3500);
    // After $25 prepayment on Mar 10 (and open-ended).
    expect(computeClientStatement({ ...base, end: "2026-03-31" }).creditBalanceMinor).toBe(6000);
    expect(computeClientStatement(base).creditBalanceMinor).toBe(6000);

    // EUR statement only counts the EUR credit.
    const eur = computeClientStatement({ ...base, currency: "EUR", defaultCurrency: "USD" });
    expect(eur.creditBalanceMinor).toBe(9000);

    // CSV export includes Credit Balance (USD) when non-zero and omits it when zero.
    const t = documentTranslator("en");
    const withCredit = statementCsvRows(
      computeClientStatement({ ...base, end: "2026-03-31" }),
      t,
      "2026-03-31",
    );
    expect(withCredit.at(-1)).toEqual({
      Date: "2026-03-31",
      Document: "Credit Balance (USD)",
      Balance: "60.00",
    });
    const withoutCredit = statementCsvRows(
      computeClientStatement({ ...base, end: "2026-01-09" }),
      t,
      "2026-01-09",
    );
    expect(withoutCredit.some((r) => String(r.Document).startsWith("Credit Balance"))).toBe(false);
  });

  it("splits multi-payment invoice overpayments across payment dates for historical end dates", () => {
    const base = {
      currency: "USD",
      invoices: [inv("inv-1", "100.00", "2026-01-01")],
      payments: [
        {
          sourceId: "p1",
          invoiceSourceId: "inv-1",
          amount: "120.00",
          date: "2026-01-10",
          type: "Check",
        },
        {
          sourceId: "p2",
          invoiceSourceId: "inv-1",
          amount: "30.00",
          date: "2026-02-05",
          type: "Check",
        },
      ],
      credits: [
        {
          sourceId: "cn-over",
          creditNumber: "C-OVER",
          creditType: "overpayment",
          amount: "50.00",
          date: "2026-01-10",
          rawJson: { overpayment_invoice_source_id: "inv-1" },
        },
      ],
    };
    expect(computeClientStatement({ ...base, end: "2026-01-31" }).creditBalanceMinor).toBe(2000);
    expect(computeClientStatement({ ...base, end: "2026-02-28" }).creditBalanceMinor).toBe(5000);
  });
});
