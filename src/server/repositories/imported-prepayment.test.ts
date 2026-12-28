/**
 * Imported FreshBooks prepayments:
 *  - Money arriving is a payment with from_credit = false, no invoiceid, creditid of the
 *    prepayment credit, and type such as "Check", alongside the prepayment credit itself.
 *  - Using it is a payment with from_credit = true, an invoiceid, type "Credit", and no creditid.
 *
 * Cash basis reports must count income and sales tax when the prepayment pays an invoice (not when
 * the prepayment arrives), Payments Collected must show the funding payment's method and match its
 * Payment Method filter, and Balance Sheet / Trial Balance / Aging / Credit Balance / Client
 * Statement / Dashboard must all agree.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { eq } from "drizzle-orm";
import * as schema from "../../db/schema";
import { computeClientStatement } from "../../shared/client-statement";
import { resolveCreditApplications } from "../../shared/credits";
import { createTestApp } from "../test-utils";
import { writeSettingsSection } from "../settings-store";
import { findMatchCandidates } from "../services/reconciliation-service";
import { syncPeriodCloses } from "./period-closes";
import { runReport } from "./reports";
import type { Report } from "./reports";
import {
  createTypedResource,
  creditUsage,
  deleteTypedResource,
  executeResourceAction,
  recomputeCreditNoteBalance,
  summarizeDashboard,
  updateTypedResource,
} from "./resources";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const any = (v: unknown) => v as Record<string, any>;
const card = (r: Report, label: string) =>
  Number(r.summaryCards?.find((c) => c.label === label)?.value ?? 0);
const rowCell = (r: Report, match: RegExp, idx = 0) =>
  Number(r.rows.find((x) => match.test(x.label))?.cells[idx] ?? 0);
const lines = (r: Report) => r.rows.filter((x) => x.kind === "line");

const DEC = { start: "2025-12-01", end: "2025-12-31" };
const JAN = { start: "2026-01-01", end: "2026-01-31" };
const FEB = { start: "2026-02-01", end: "2026-02-28" };

function fmt(amount: number, currency: string): string {
  const decimals = currency === "KWD" ? 3 : 2;
  return amount.toFixed(decimals);
}

/** Seeds the brief's exact scenario in a chosen currency using real FreshBooks imported shapes. */
function seedImportedScenario(currency: "USD" | "JPY" | "KWD") {
  t = createTestApp();
  const db = t.db;
  db.insert(schema.businessSettings)
    .values({
      businessSourceId: "b1",
      companyName: "Northwind Co.",
      baseCurrency: currency,
      rawJson: {},
    })
    .run();
  db.insert(schema.taxes)
    .values({
      sourceId: "tax-hst",
      name: "HST",
      amount: "13",
      number: "HST-100",
      visibilityState: 0,
      rawJson: {},
    })
    .run();
  const acme = any(
    createTypedResource(db, "clients", {
      organization: "Acme Inc.",
      email: "jane@example.com",
      currencyCode: currency,
    }),
  );

  // 2025-12-10: Acme prepays 1,000 by check (credit_notes row + FreshBooks funding payment row).
  const prepaymentId = "95100";
  db.insert(schema.creditNotes)
    .values({
      sourceId: prepaymentId,
      clientSourceId: acme.sourceId,
      creditNumber: "CR-0100",
      creditType: "prepayment",
      description: "Prepayment",
      amount: fmt(1000, currency),
      paidAmount: fmt(1000, currency),
      remainingAmount: fmt(0, currency),
      currencyCode: currency,
      date: "2025-12-10",
      status: "created",
      displayStatus: "created",
      v3Status: "created",
      visibilityState: 0,
      rawJson: { credit_type: "prepayment", refunds: [] },
    })
    .run();
  db.insert(schema.payments)
    .values({
      sourceId: "81100",
      invoiceSourceId: null,
      clientSourceId: acme.sourceId,
      type: "Check",
      gateway: null,
      note: "Retainer check",
      creditNoteSourceId: prepaymentId,
      fromCredit: false,
      currencyCode: currency,
      amount: fmt(1000, currency),
      date: "2025-12-10",
      visibilityState: 0,
      rawJson: {
        id: 81100,
        invoiceid: null,
        clientid: acme.sourceId,
        creditid: 95100,
        from_credit: false,
        type: "Check",
        amount: { amount: fmt(1000, currency), code: currency },
        date: "2025-12-10",
      },
    })
    .run();

  // 2026-01-15: Invoice of 500 + 13% HST = 565, paid from the credit (from_credit: true, no creditid).
  const inv1 = any(
    createTypedResource(db, "invoices", {
      clientSourceId: acme.sourceId,
      status: "sent",
      currencyCode: currency,
      createDate: "2026-01-15",
      dueDate: "2026-02-14",
      lines: [{ name: "Design", qty: 1, unitCost: 500, taxName1: "HST", taxPercent1: 13 }],
    }),
  );
  db.insert(schema.payments)
    .values({
      sourceId: "81101",
      invoiceSourceId: inv1.sourceId,
      clientSourceId: acme.sourceId,
      type: "Credit",
      gateway: null,
      note: "",
      creditNoteSourceId: null,
      fromCredit: true,
      currencyCode: currency,
      amount: fmt(565, currency),
      date: "2026-01-15",
      visibilityState: 0,
      rawJson: {
        id: 81101,
        invoiceid: inv1.sourceId,
        clientid: acme.sourceId,
        creditid: null,
        from_credit: true,
        type: "Credit",
        amount: { amount: fmt(565, currency), code: currency },
        date: "2026-01-15",
      },
    })
    .run();
  db.update(schema.invoices)
    .set({
      paidAmount: fmt(565, currency),
      outstanding: fmt(0, currency),
      status: "paid",
      v3Status: "paid",
      displayStatus: "paid",
      paymentStatus: "paid",
      datePaid: "2026-01-15",
    })
    .where(eq(schema.invoices.sourceId, inv1.sourceId))
    .run();

  // 2026-02-03: Invoice of 600 without tax: 435 from the credit (no creditid), 165 by check.
  const inv2 = any(
    createTypedResource(db, "invoices", {
      clientSourceId: acme.sourceId,
      status: "sent",
      currencyCode: currency,
      createDate: "2026-02-03",
      dueDate: "2026-03-05",
      lines: [{ name: "Consulting", qty: 1, unitCost: 600 }],
    }),
  );
  db.insert(schema.payments)
    .values([
      {
        sourceId: "81102",
        invoiceSourceId: inv2.sourceId,
        clientSourceId: acme.sourceId,
        type: "Credit",
        gateway: null,
        note: "",
        creditNoteSourceId: null,
        fromCredit: true,
        currencyCode: currency,
        amount: fmt(435, currency),
        date: "2026-02-03",
        visibilityState: 0,
        rawJson: {
          id: 81102,
          invoiceid: inv2.sourceId,
          clientid: acme.sourceId,
          creditid: null,
          from_credit: true,
          type: "Credit",
          amount: { amount: fmt(435, currency), code: currency },
          date: "2026-02-03",
        },
      },
      {
        sourceId: "81103",
        invoiceSourceId: inv2.sourceId,
        clientSourceId: acme.sourceId,
        type: "Check",
        gateway: null,
        note: "Balance",
        creditNoteSourceId: null,
        fromCredit: false,
        currencyCode: currency,
        amount: fmt(165, currency),
        date: "2026-02-03",
        visibilityState: 0,
        rawJson: {
          id: 81103,
          invoiceid: inv2.sourceId,
          clientSourceId: acme.sourceId,
          creditid: null,
          from_credit: false,
          type: "Check",
          amount: { amount: fmt(165, currency), code: currency },
          date: "2026-02-03",
        },
      },
    ])
    .run();
  db.update(schema.invoices)
    .set({
      paidAmount: fmt(600, currency),
      outstanding: fmt(0, currency),
      status: "paid",
      v3Status: "paid",
      displayStatus: "paid",
      paymentStatus: "paid",
      datePaid: "2026-02-03",
    })
    .where(eq(schema.invoices.sourceId, inv2.sourceId))
    .run();

  return { db, acme, prepaymentId, inv1, inv2 };
}

describe.each(["USD", "JPY", "KWD"] as const)("imported prepayment in %s", (currency) => {
  it("counts cash P&L, cash Sales Tax, Payments Collected, Dashboard and ledger consistently", () => {
    const { db, acme, prepaymentId } = seedImportedScenario(currency);

    // Cash Profit and Loss: Dec 0, Jan 500, Feb 600.
    expect(
      card(runReport(db, "profit-loss", { ...DEC, currency, method: "cash" }), "Total Income"),
    ).toBe(0);
    expect(
      card(runReport(db, "profit-loss", { ...JAN, currency, method: "cash" }), "Total Income"),
    ).toBe(500);
    expect(
      card(runReport(db, "profit-loss", { ...FEB, currency, method: "cash" }), "Total Income"),
    ).toBe(600);

    // Cash Revenue by Client agrees with Cash P&L.
    expect(
      rowCell(runReport(db, "revenue-by-client", { ...DEC, currency, method: "cash" }), /Total/),
    ).toBe(0);
    expect(
      rowCell(runReport(db, "revenue-by-client", { ...JAN, currency, method: "cash" }), /Total/),
    ).toBe(500);
    expect(
      rowCell(runReport(db, "revenue-by-client", { ...FEB, currency, method: "cash" }), /Total/),
    ).toBe(600);

    // Cash Sales Tax Summary: Dec nothing; Jan invoiced 565, taxable 500, HST 65; Feb invoiced 600.
    const taxDec = runReport(db, "tax-summary", { ...DEC, currency, method: "cash" });
    expect(rowCell(taxDec, /Total Collected/, 1)).toBe(0);
    expect(rowCell(taxDec, /Net Tax Owing/, 2)).toBe(0);

    const taxJan = runReport(db, "tax-summary", { ...JAN, currency, method: "cash" });
    expect(rowCell(taxJan, /Total Collected/, 1)).toBe(565);
    expect(rowCell(taxJan, /^HST/, 1)).toBe(500);
    expect(rowCell(taxJan, /^HST/, 2)).toBe(65);

    const taxFeb = runReport(db, "tax-summary", { ...FEB, currency, method: "cash" });
    expect(rowCell(taxFeb, /Total Collected/, 1)).toBe(600);
    expect(rowCell(taxFeb, /Net Tax Owing/, 1)).toBe(0);
    expect(rowCell(taxFeb, /Net Tax Owing/, 2)).toBe(0);

    // Payments Collected: Dec 1,000 (with Method "Check"), Jan 0, Feb 165.
    const pcDec = runReport(db, "payments-collected", { ...DEC, currency });
    expect(card(pcDec, "Total Collected")).toBe(1000);
    expect(lines(pcDec)).toHaveLength(1);
    expect(lines(pcDec)[0].cells[1]).toBe("Credit");
    expect(lines(pcDec)[0].cells[3]).toBe("Check");
    const pcDecCheck = runReport(db, "payments-collected", {
      ...DEC,
      currency,
      paymentMethod: "Check",
    });
    expect(card(pcDecCheck, "Total Collected")).toBe(1000);
    expect(
      card(
        runReport(db, "payments-collected", { ...DEC, currency, paymentMethod: "Unspecified" }),
        "Total Collected",
      ),
    ).toBe(0);

    const pcJan = runReport(db, "payments-collected", { ...JAN, currency });
    expect(card(pcJan, "Total Collected")).toBe(0);

    const pcFeb = runReport(db, "payments-collected", { ...FEB, currency });
    expect(card(pcFeb, "Total Collected")).toBe(165);

    // Dashboard cash figures agree with Cash P&L.
    const dash2025 = summarizeDashboard(db, currency, { year: 2025 });
    const decMonth = dash2025.profitAndLoss.months.find((m) => m.month === "2025-12")!;
    expect(decMonth.cashCollected).toBe(0);
    const dash2026 = summarizeDashboard(db, currency, { year: 2026 });
    expect(dash2026.profitAndLoss.months.find((m) => m.month === "2026-01")!.cashCollected).toBe(
      500,
    );
    expect(dash2026.profitAndLoss.months.find((m) => m.month === "2026-02")!.cashCollected).toBe(
      600,
    );

    // Balance Sheet, Trial Balance, Accounts Aging, Credit Balance.
    const bsDec = runReport(db, "balance-sheet", { asOf: "2025-12-31", currency });
    expect(rowCell(bsDec, /^Cash/)).toBe(1000);
    expect(rowCell(bsDec, /^Accounts Receivable/)).toBe(0);
    expect(rowCell(bsDec, /^Client Credits/)).toBe(1000);

    const bsFeb = runReport(db, "balance-sheet", { asOf: "2026-02-28", currency });
    expect(rowCell(bsFeb, /^Cash/)).toBe(1165);
    expect(rowCell(bsFeb, /^Accounts Receivable/)).toBe(0);
    expect(rowCell(bsFeb, /^Client Credits/)).toBe(0);
    expect(rowCell(bsFeb, /^Total Assets/)).toBe(rowCell(bsFeb, /^Total Liabilities & Equity/));

    const tbFeb = runReport(db, "trial-balance", { asOf: "2026-02-28", currency });
    expect(card(tbFeb, "Total Debits")).toBe(card(tbFeb, "Total Credits"));

    const agingFeb = runReport(db, "accounts-aging", { asOf: "2026-02-28", currency });
    expect(card(agingFeb, "Total Outstanding")).toBe(0);

    const cb = runReport(db, "credit-balance", {
      start: "2025-12-01",
      end: "2026-02-28",
      currency,
    });
    const cbRow = cb.rows.find((x) => x.label === "Acme Inc.");
    expect(cbRow?.cells.map(Number)).toEqual([0, 1000, 0, 1000, 0, 0]);

    // Client statement: closing balance and unused credit balance both match on every date.
    const allInvs = db.select().from(schema.invoices).all();
    const allPays = db.select().from(schema.payments).all();
    const allCredits = db.select().from(schema.creditNotes).all();
    const stDec = computeClientStatement({
      currency,
      end: "2025-12-31",
      invoices: allInvs,
      payments: allPays,
      credits: allCredits,
    });
    const mult = currency === "KWD" ? 1000 : 100;
    expect(stDec.closingMinor).toBe(-1000 * mult);
    expect(stDec.creditBalanceMinor).toBe(1000 * mult);
    const stFeb = computeClientStatement({
      currency,
      end: "2026-02-28",
      invoices: allInvs,
      payments: allPays,
      credits: allCredits,
    });
    expect(stFeb.closingMinor).toBe(0);
    expect(stFeb.creditBalanceMinor).toBe(0);

    // creditUsage knows all 1,000 was spent by payments 81101 + 81102 (not 81100).
    const cn = db
      .select()
      .from(schema.creditNotes)
      .where(eq(schema.creditNotes.sourceId, prepaymentId))
      .get()!;
    expect(creditUsage(db, cn).usedMinor).toBe(1_000_000);
    expect(creditUsage(db, cn).remainingMinor).toBe(0);
  });
});

describe("imported prepayment edge cases", () => {
  it("handles two unlinked credit payments on one invoice", () => {
    const { db, inv1 } = seedImportedScenario("USD");
    // Split 81101 (565) into two unlinked credit payments on the same invoice (200 + 365).
    db.update(schema.payments)
      .set({ amount: "200.00" })
      .where(eq(schema.payments.sourceId, "81101"))
      .run();
    db.insert(schema.payments)
      .values({
        sourceId: "81101b",
        invoiceSourceId: inv1.sourceId,
        clientSourceId: inv1.clientSourceId,
        type: "Credit",
        creditNoteSourceId: null,
        fromCredit: true,
        currencyCode: "USD",
        amount: "365.00",
        date: "2026-01-15",
        visibilityState: 0,
        rawJson: {},
      })
      .run();

    expect(card(runReport(db, "profit-loss", { ...JAN, method: "cash" }), "Total Income")).toBe(
      500,
    );
    const taxJan = runReport(db, "tax-summary", { ...JAN, method: "cash" });
    expect(rowCell(taxJan, /Total Collected/, 1)).toBe(565);
    expect(rowCell(taxJan, /^HST/, 1)).toBe(500);
    expect(rowCell(taxJan, /^HST/, 2)).toBe(65);
  });

  it("matches oldest credit with money on that date across goodwill and prepayment", () => {
    const { db, acme } = seedImportedScenario("USD");
    // Add an older untaxed goodwill credit (200) on 2025-11-01.
    // On 2026-01-15, the 565 credit payment consumes 200 goodwill (not cash) + 365 prepayment (cash).
    // Invoice is 500 + 65 HST = 565.
    // Goodwill (untaxed 200) applied to taxed invoice: invoice's share of net+tax is settled,
    // and goodwill takes back 200 of net (so cash net = 500 - 200 = 300, HST = 65, total collected = 565 - 200 = 365).
    db.insert(schema.creditNotes)
      .values({
        sourceId: "95099",
        clientSourceId: acme.sourceId,
        creditNumber: "CR-0099",
        creditType: "goodwill",
        amount: "200.00",
        paidAmount: "200.00",
        remainingAmount: "0.00",
        currencyCode: "USD",
        date: "2025-11-01",
        status: "created",
        displayStatus: "created",
        v3Status: "created",
        visibilityState: 0,
        rawJson: { credit_type: "goodwill", refunds: [] },
      })
      .run();

    // On 2026-01-15: 200 goodwill + 365 prepayment. Cash income = 500 - 200 = 300.
    expect(card(runReport(db, "profit-loss", { ...JAN, method: "cash" }), "Total Income")).toBe(
      300,
    );
    const taxJan = runReport(db, "tax-summary", { ...JAN, method: "cash" });
    expect(rowCell(taxJan, /Total Collected/, 1)).toBe(365);
    expect(rowCell(taxJan, /^HST/, 1)).toBe(500);
    expect(rowCell(taxJan, /^HST/, 2)).toBe(65);
    // On 2026-02-03: 635 of prepayment still left -> 435 credit + 165 check = 600 cash income.
    expect(card(runReport(db, "profit-loss", { ...FEB, method: "cash" }), "Total Income")).toBe(
      600,
    );
  });

  it("excludes unmatched credit payments and reports them in a footnote", () => {
    const { db, prepaymentId } = seedImportedScenario("USD");
    // Delete the prepayment credit so 81101 and 81102 cannot be tied to any credit.
    db.update(schema.creditNotes)
      .set({ visibilityState: 1 })
      .where(eq(schema.creditNotes.sourceId, prepaymentId))
      .run();

    const plJan = runReport(db, "profit-loss", { ...JAN, method: "cash" });
    expect(card(plJan, "Total Income")).toBe(0);
    expect(plJan.footnotes?.some((f) => /could not be matched to a client credit/i.test(f))).toBe(
      true,
    );
    expect(plJan.footnotes?.some((f) => /565\.00/.test(f))).toBe(true);

    const taxJan = runReport(db, "tax-summary", { ...JAN, method: "cash" });
    expect(rowCell(taxJan, /Total Collected/, 1)).toBe(0);
    expect(taxJan.footnotes?.some((f) => /could not be matched to a client credit/i.test(f))).toBe(
      true,
    );

    const revJan = runReport(db, "revenue-by-client", { ...JAN, method: "cash" });
    expect(rowCell(revJan, /Total/)).toBe(0);
    expect(revJan.footnotes?.some((f) => /could not be matched to a client credit/i.test(f))).toBe(
      true,
    );
  });

  it("handles a partial refund and a deleted credit without breaking the sum", () => {
    const { db, acme, prepaymentId } = seedImportedScenario("USD");
    // Deleted older prepayment (must be ignored by FIFO).
    db.insert(schema.creditNotes)
      .values({
        sourceId: "95050",
        clientSourceId: acme.sourceId,
        creditNumber: "CR-0050",
        creditType: "prepayment",
        amount: "1000.00",
        currencyCode: "USD",
        date: "2025-11-15",
        status: "created",
        visibilityState: 1,
        rawJson: { credit_type: "prepayment", refunds: [] },
      })
      .run();

    // Raise prepayment to 1200 and refund 200 on 2025-12-20 -> 1000 left for Jan + Feb applications.
    db.update(schema.creditNotes)
      .set({
        amount: "1200.00",
        rawJson: {
          credit_type: "prepayment",
          refunds: [{ id: "ref-1", amount: "200.00", date: "2025-12-20", method: "Bank Transfer" }],
        },
      })
      .where(eq(schema.creditNotes.sourceId, prepaymentId))
      .run();
    db.update(schema.payments)
      .set({ amount: "1200.00" })
      .where(eq(schema.payments.sourceId, "81100"))
      .run();

    expect(card(runReport(db, "profit-loss", { ...JAN, method: "cash" }), "Total Income")).toBe(
      500,
    );
    expect(card(runReport(db, "profit-loss", { ...FEB, method: "cash" }), "Total Income")).toBe(
      600,
    );
    // Payments Collected in Dec: +1200 Check - 200 Refund = 1000, both kept by Check method filter.
    const pcDec = runReport(db, "payments-collected", { ...DEC, paymentMethod: "Check" });
    expect(card(pcDec, "Total Collected")).toBe(1000);
    expect(card(pcDec, "Refunded")).toBe(200);
  });

  /** Locks `through` with v0.8.37 settings (prepaymentsAsCash: true, no importedPrepaymentsMatched). */
  function lockBeforeFix(db: ReturnType<typeof createTestApp>["db"], through: string) {
    writeSettingsSection(db, "accounting", { financialLockDate: through });
    syncPeriodCloses(db);
    for (const close of db.select().from(schema.periodCloses).all()) {
      const oldSettings = { ...(close.settingsJson as Record<string, unknown>) };
      delete oldSettings.importedPrepaymentsMatched;
      db.update(schema.periodCloses)
        .set({ settingsJson: oldSettings })
        .where(eq(schema.periodCloses.id, close.id))
        .run();
    }
  }

  it("avoids double-counting income when a prepayment arrived in a period locked before this fix", () => {
    const { db } = seedImportedScenario("USD");
    lockBeforeFix(db, "2025-12-31");

    // Locked Dec 2025 keeps the old behavior (1000 income, "—" method on credit line, no reversal note).
    const plDec = runReport(db, "profit-loss", { ...DEC, method: "cash" });
    expect(card(plDec, "Total Income")).toBe(1000);
    expect(
      plDec.footnotes?.some((f) => /already counted as income in a locked period/i.test(f)),
    ).toBe(false);
    const revDec = runReport(db, "revenue-by-client", { ...DEC, method: "cash" });
    expect(rowCell(revDec, /Total/)).toBe(1000);
    expect(
      Boolean(
        revDec.footnotes?.some((f) => /already counted as income in a locked period/i.test(f)),
      ),
    ).toBe(false);
    const pcDec = runReport(db, "payments-collected", DEC);
    expect(
      lines(pcDec).find((r) => r.cells[1] === "Credit" && r.cells[3] !== "Credit")?.cells[3],
    ).toBe("—");

    // Open Jan 2026: invoice tax is reported in full (565 collected, 500 taxable, 65 HST), and
    // the 565 already counted in locked Dec is taken back out of income: 500 - 565 = -65.
    const plJan = runReport(db, "profit-loss", { ...JAN, method: "cash" });
    expect(card(plJan, "Total Income")).toBe(-65);
    expect(
      plJan.footnotes?.some((f) =>
        /565\.00 USD.*already counted as income in a locked period/i.test(f),
      ),
    ).toBe(true);
    const revJan = runReport(db, "revenue-by-client", { ...JAN, method: "cash" });
    expect(rowCell(revJan, /Total/)).toBe(-65);
    expect(
      revJan.footnotes?.some((f) =>
        /565\.00 USD.*already counted as income in a locked period/i.test(f),
      ),
    ).toBe(true);
    const taxJan = runReport(db, "tax-summary", { ...JAN, method: "cash" });
    expect(rowCell(taxJan, /Total Collected/, 1)).toBe(565);
    expect(rowCell(taxJan, /^HST/, 1)).toBe(500);
    expect(rowCell(taxJan, /^HST/, 2)).toBe(65);

    // Open Feb 2026: 600 - 435 = 165, total across Dec–Feb = 1000 - 65 + 165 = 1100.
    const plFeb = runReport(db, "profit-loss", { ...FEB, method: "cash" });
    expect(card(plFeb, "Total Income")).toBe(165);
    expect(
      plFeb.footnotes?.some((f) =>
        /435\.00 USD.*already counted as income in a locked period/i.test(f),
      ),
    ).toBe(true);
    const revFeb = runReport(db, "revenue-by-client", { ...FEB, method: "cash" });
    expect(rowCell(revFeb, /Total/)).toBe(165);
    expect(
      revFeb.footnotes?.some((f) =>
        /435\.00 USD.*already counted as income in a locked period/i.test(f),
      ),
    ).toBe(true);
    const plAll = runReport(db, "profit-loss", {
      start: "2025-12-01",
      end: "2026-02-28",
      method: "cash",
    });
    expect(card(plAll, "Total Income")).toBe(1100);

    // Dashboard monthly cash figures agree with Cash P&L.
    const dash2025 = summarizeDashboard(db, "USD", { year: 2025 });
    expect(dash2025.profitAndLoss.months.find((m) => m.month === "2025-12")!.cashCollected).toBe(
      1000,
    );
    const dash2026 = summarizeDashboard(db, "USD", { year: 2026 });
    expect(dash2026.profitAndLoss.months.find((m) => m.month === "2026-01")!.cashCollected).toBe(
      -65,
    );
    expect(dash2026.profitAndLoss.months.find((m) => m.month === "2026-02")!.cashCollected).toBe(
      165,
    );

    // Unlocking the period restores everything as if it had never been locked.
    writeSettingsSection(db, "accounting", { financialLockDate: "" });
    syncPeriodCloses(db);
    expect(card(runReport(db, "profit-loss", { ...DEC, method: "cash" }), "Total Income")).toBe(0);
    const plJanUnlocked = runReport(db, "profit-loss", { ...JAN, method: "cash" });
    expect(card(plJanUnlocked, "Total Income")).toBe(500);
    expect(
      plJanUnlocked.footnotes?.some((f) => /already counted as income in a locked period/i.test(f)),
    ).toBe(false);
    expect(card(runReport(db, "profit-loss", { ...FEB, method: "cash" }), "Total Income")).toBe(
      600,
    );
  });

  it("takes nothing out when the arrival was locked by a start-up backfill (prepaymentsAsCash false)", () => {
    const { db } = seedImportedScenario("USD");
    writeSettingsSection(db, "accounting", { financialLockDate: "2025-12-31" });
    syncPeriodCloses(db, { atStartup: true });

    // Start-up backfill kept pre-#390 behavior: Dec arrival counted as 0, so nothing is reversed later.
    expect(card(runReport(db, "profit-loss", { ...DEC, method: "cash" }), "Total Income")).toBe(0);
    const plJan = runReport(db, "profit-loss", { ...JAN, method: "cash" });
    expect(card(plJan, "Total Income")).toBe(500);
    expect(
      plJan.footnotes?.some((f) => /already counted as income in a locked period/i.test(f)),
    ).toBe(false);
    expect(card(runReport(db, "profit-loss", { ...FEB, method: "cash" }), "Total Income")).toBe(
      600,
    );
  });

  it("leaves a use inside the locked period untouched and only reverses open-period uses", () => {
    const { db } = seedImportedScenario("USD");
    lockBeforeFix(db, "2026-01-31");

    // Both Dec arrival and Jan use are inside the locked period: Dec = 1000, Jan = 0 (no note).
    expect(card(runReport(db, "profit-loss", { ...DEC, method: "cash" }), "Total Income")).toBe(
      1000,
    );
    const plJan = runReport(db, "profit-loss", { ...JAN, method: "cash" });
    expect(card(plJan, "Total Income")).toBe(0);
    expect(
      plJan.footnotes?.some((f) => /already counted as income in a locked period/i.test(f)),
    ).toBe(false);

    // Open Feb use (435 from locked prepayment + 165 check) reverses 435 -> 600 - 435 = 165.
    const plFeb = runReport(db, "profit-loss", { ...FEB, method: "cash" });
    expect(card(plFeb, "Total Income")).toBe(165);
    expect(
      plFeb.footnotes?.some((f) =>
        /435\.00 USD.*already counted as income in a locked period/i.test(f),
      ),
    ).toBe(true);
  });

  it("reverses only the locked prepayment slice when one use spans a locked and an unlocked prepayment", () => {
    const { db, acme, prepaymentId } = seedImportedScenario("USD");
    // Shrink the locked Dec prepayment to 300, and add an unlocked Jan prepayment of 700.
    db.update(schema.creditNotes)
      .set({ amount: "300.00", paidAmount: "300.00" })
      .where(eq(schema.creditNotes.sourceId, prepaymentId))
      .run();
    db.update(schema.payments)
      .set({ amount: "300.00" })
      .where(eq(schema.payments.sourceId, "81100"))
      .run();
    db.insert(schema.creditNotes)
      .values({
        sourceId: "95101",
        clientSourceId: acme.sourceId,
        creditNumber: "CR-0101",
        creditType: "prepayment",
        amount: "700.00",
        paidAmount: "700.00",
        remainingAmount: "0.00",
        currencyCode: "USD",
        date: "2026-01-05",
        status: "created",
        displayStatus: "created",
        v3Status: "created",
        visibilityState: 0,
        rawJson: { credit_type: "prepayment", refunds: [] },
      })
      .run();
    db.insert(schema.payments)
      .values({
        sourceId: "81104",
        invoiceSourceId: null,
        clientSourceId: acme.sourceId,
        type: "Check",
        creditNoteSourceId: "95101",
        fromCredit: false,
        currencyCode: "USD",
        amount: "700.00",
        date: "2026-01-05",
        visibilityState: 0,
        rawJson: {},
      })
      .run();

    lockBeforeFix(db, "2025-12-31");

    // Dec (locked): 300.
    expect(card(runReport(db, "profit-loss", { ...DEC, method: "cash" }), "Total Income")).toBe(
      300,
    );
    // Jan (open): 565 payment takes 300 from locked 95100 and 265 from open 95101.
    // Income: 500 - 300 = 200; HST: full 65; note names 300.00 USD.
    const plJan = runReport(db, "profit-loss", { ...JAN, method: "cash" });
    expect(card(plJan, "Total Income")).toBe(200);
    expect(
      plJan.footnotes?.some((f) =>
        /300\.00 USD.*already counted as income in a locked period/i.test(f),
      ),
    ).toBe(true);
    const taxJan = runReport(db, "tax-summary", { ...JAN, method: "cash" });
    expect(rowCell(taxJan, /Total Collected/, 1)).toBe(565);
    expect(rowCell(taxJan, /^HST/, 1)).toBe(500);
    expect(rowCell(taxJan, /^HST/, 2)).toBe(65);
    // Feb (open): 435 comes from open 95101 + 165 check = 600, no note.
    const plFeb = runReport(db, "profit-loss", { ...FEB, method: "cash" });
    expect(card(plFeb, "Total Income")).toBe(600);
    expect(
      plFeb.footnotes?.some((f) => /already counted as income in a locked period/i.test(f)),
    ).toBe(false);
    // Total across Dec–Feb = 300 + 200 + 600 = 1100.
    expect(
      card(
        runReport(db, "profit-loss", { start: "2025-12-01", end: "2026-02-28", method: "cash" }),
        "Total Income",
      ),
    ).toBe(1100);
  });

  it("reverses income when the rest of a locked prepayment is refunded in an open period", () => {
    const { db, prepaymentId } = seedImportedScenario("USD");
    // Remove Feb invoice/payments; refund the remaining 435 of the prepayment on 2026-02-05 instead.
    db.delete(schema.payments).where(eq(schema.payments.sourceId, "81102")).run();
    db.delete(schema.payments).where(eq(schema.payments.sourceId, "81103")).run();
    db.update(schema.creditNotes)
      .set({
        rawJson: {
          credit_type: "prepayment",
          refunds: [{ id: "ref-rest", amount: "435.00", date: "2026-02-05", method: "Check" }],
        },
      })
      .where(eq(schema.creditNotes.sourceId, prepaymentId))
      .run();

    lockBeforeFix(db, "2025-12-31");

    // Dec (locked): +1000. Jan (open): 500 - 565 = -65 (HST 65). Feb (open refund): -435.
    // Total across all periods: 1000 - 65 - 435 = 500 (exact pre-tax sale kept).
    expect(card(runReport(db, "profit-loss", { ...DEC, method: "cash" }), "Total Income")).toBe(
      1000,
    );
    expect(card(runReport(db, "profit-loss", { ...JAN, method: "cash" }), "Total Income")).toBe(
      -65,
    );
    const plFeb = runReport(db, "profit-loss", { ...FEB, method: "cash" });
    expect(card(plFeb, "Total Income")).toBe(-435);
    expect(
      plFeb.footnotes?.some((f) =>
        /435\.00 USD.*already counted as income in a locked period/i.test(f),
      ),
    ).toBe(true);
    const revFeb = runReport(db, "revenue-by-client", { ...FEB, method: "cash" });
    expect(rowCell(revFeb, /Total/)).toBe(-435);
    expect(
      revFeb.footnotes?.some((f) =>
        /435\.00 USD.*already counted as income in a locked period/i.test(f),
      ),
    ).toBe(true);
    expect(
      card(
        runReport(db, "profit-loss", { start: "2025-12-01", end: "2026-02-28", method: "cash" }),
        "Total Income",
      ),
    ).toBe(500);
  });

  it("keeps locked prepayment reversals isolated per currency", () => {
    const { db, acme } = seedImportedScenario("USD");
    // Add an EUR prepayment in locked Dec and an EUR invoice paid from it in open Jan.
    db.insert(schema.creditNotes)
      .values({
        sourceId: "95300",
        clientSourceId: acme.sourceId,
        creditNumber: "CR-EUR-1",
        creditType: "prepayment",
        amount: "200.00",
        paidAmount: "200.00",
        remainingAmount: "0.00",
        currencyCode: "EUR",
        date: "2025-12-12",
        status: "created",
        displayStatus: "created",
        v3Status: "created",
        visibilityState: 0,
        rawJson: { credit_type: "prepayment", refunds: [] },
      })
      .run();
    db.insert(schema.payments)
      .values({
        sourceId: "81300",
        invoiceSourceId: null,
        clientSourceId: acme.sourceId,
        type: "Bank Transfer",
        creditNoteSourceId: "95300",
        fromCredit: false,
        currencyCode: "EUR",
        amount: "200.00",
        date: "2025-12-12",
        visibilityState: 0,
        rawJson: {},
      })
      .run();
    const eurInv = any(
      createTypedResource(db, "invoices", {
        clientSourceId: acme.sourceId,
        status: "sent",
        currencyCode: "EUR",
        createDate: "2026-01-18",
        dueDate: "2026-02-17",
        lines: [{ name: "EU work", qty: 1, unitCost: 200 }],
      }),
    );
    db.insert(schema.payments)
      .values({
        sourceId: "81301",
        invoiceSourceId: eurInv.sourceId,
        clientSourceId: acme.sourceId,
        type: "Credit",
        creditNoteSourceId: null,
        fromCredit: true,
        currencyCode: "EUR",
        amount: "200.00",
        date: "2026-01-18",
        visibilityState: 0,
        rawJson: {},
      })
      .run();

    lockBeforeFix(db, "2025-12-31");

    const eurDec = runReport(db, "profit-loss", { ...DEC, currency: "EUR", method: "cash" });
    expect(card(eurDec, "Total Income")).toBe(200);
    const eurJan = runReport(db, "profit-loss", { ...JAN, currency: "EUR", method: "cash" });
    expect(card(eurJan, "Total Income")).toBe(0);
    expect(
      eurJan.footnotes?.some((f) =>
        /200\.00 EUR.*already counted as income in a locked period/i.test(f),
      ),
    ).toBe(true);
    // USD Jan only names the USD reversal (565.00 USD), never EUR.
    const usdJan = runReport(db, "profit-loss", { ...JAN, currency: "USD", method: "cash" });
    expect(card(usdJan, "Total Income")).toBe(-65);
    expect(
      usdJan.footnotes?.some((f) =>
        /565\.00 USD.*already counted as income in a locked period/i.test(f),
      ),
    ).toBe(true);
  });

  it("keeps new figures for a period locked after this fix", () => {
    const { db } = seedImportedScenario("USD");
    writeSettingsSection(db, "accounting", { financialLockDate: "2026-01-31" });
    syncPeriodCloses(db);

    expect(card(runReport(db, "profit-loss", { ...DEC, method: "cash" }), "Total Income")).toBe(0);
    expect(card(runReport(db, "profit-loss", { ...JAN, method: "cash" }), "Total Income")).toBe(
      500,
    );
    expect(rowCell(runReport(db, "tax-summary", { ...JAN, method: "cash" }), /^HST/, 2)).toBe(65);
  });

  it("refuses to put the money received for a prepayment on an invoice, which would spend it twice", () => {
    const { db, acme } = seedImportedScenario("USD");
    const inv = any(
      createTypedResource(db, "invoices", {
        clientSourceId: acme.sourceId,
        status: "sent",
        createDate: "2026-03-05",
        dueDate: "2026-04-04",
        lines: [{ name: "Support", qty: 1, unitCost: 1000 }],
      }),
    );
    expect(() =>
      updateTypedResource(db, "payments", "81100", { invoiceSourceId: inv.sourceId }),
    ).toThrow(/apply that credit to the invoice/i);
    const bs = runReport(db, "balance-sheet", { asOf: "2026-03-31" });
    expect(rowCell(bs, /^Client Credits/)).toBe(0);
    expect(rowCell(bs, /^Accounts Receivable/)).toBe(1000);
    // Its note can still be changed.
    updateTypedResource(db, "payments", "81100", { note: "Check 1042" });
  });

  it("keeps BosBooks-native credits with explicit creditNoteSourceId working as before", async () => {
    const { db, acme } = seedImportedScenario("USD");
    const nativePrepay = any(
      createTypedResource(db, "creditNotes", {
        clientSourceId: acme.sourceId,
        amount: 300,
        currencyCode: "USD",
        date: "2026-03-01",
        credit_type: "prepayment",
      }),
    );
    const inv3 = any(
      createTypedResource(db, "invoices", {
        clientSourceId: acme.sourceId,
        status: "sent",
        createDate: "2026-03-05",
        dueDate: "2026-04-04",
        lines: [{ name: "Support", qty: 1, unitCost: 300 }],
      }),
    );
    const applied = any(
      await executeResourceAction(db, "invoices", inv3.sourceId, "apply_credit", {
        creditNoteSourceId: nativePrepay.sourceId,
        amount: 300,
        date: "2026-03-10",
      }),
    );
    expect(applied.ok).toBe(true);
    expect(
      card(
        runReport(db, "profit-loss", { start: "2026-03-01", end: "2026-03-31", method: "cash" }),
        "Total Income",
      ),
    ).toBe(300);
  });

  it("stress: unused imported prepayment can be applied, used one cannot be deleted, limited client access and bank matching work", async () => {
    const { db, acme, prepaymentId } = seedImportedScenario("USD");
    // Used imported prepayment cannot be deleted (creditUsage sees unlinked payments 81101 + 81102).
    expect(() => deleteTypedResource(db, "creditNotes", prepaymentId)).toThrow(/already applied/i);

    // Another client with an unused imported prepayment (with funding payment) CAN apply it in BosBooks.
    const globex = any(
      createTypedResource(db, "clients", {
        organization: "Globex Ltd.",
        email: "sam@example.com",
        currencyCode: "USD",
      }),
    );
    db.insert(schema.creditNotes)
      .values({
        sourceId: "95200",
        clientSourceId: globex.sourceId,
        creditNumber: "CR-0200",
        creditType: "prepayment",
        amount: "400.00",
        paidAmount: "0.00",
        remainingAmount: "400.00",
        currencyCode: "USD",
        date: "2026-02-01",
        status: "created",
        visibilityState: 0,
        rawJson: { credit_type: "prepayment", refunds: [] },
      })
      .run();
    db.insert(schema.payments)
      .values({
        sourceId: "81200",
        invoiceSourceId: null,
        clientSourceId: globex.sourceId,
        type: "Check",
        creditNoteSourceId: "95200",
        fromCredit: false,
        currencyCode: "USD",
        amount: "400.00",
        date: "2026-02-01",
        visibilityState: 0,
        rawJson: {},
      })
      .run();
    const gInv = any(
      createTypedResource(db, "invoices", {
        clientSourceId: globex.sourceId,
        status: "sent",
        createDate: "2026-02-10",
        dueDate: "2026-03-10",
        lines: [{ name: "Audit", qty: 1, unitCost: 250 }],
      }),
    );
    const applyRes = any(
      await executeResourceAction(db, "invoices", gInv.sourceId, "apply_credit", {
        creditNoteSourceId: "95200",
        amount: 250,
        date: "2026-02-12",
      }),
    );
    expect(applyRes.ok).toBe(true);
    expect(applyRes.creditNote.remainingAmount).toBe("150.00");

    // Member with limited Client Access seeing only Acme gets Acme's exact figures.
    const revAcme = runReport(
      db,
      "revenue-by-client",
      { ...JAN, method: "cash" },
      { allowClient: (id) => id === acme.sourceId },
    );
    expect(rowCell(revAcme, /Total/)).toBe(500);
    const pcAcme = runReport(db, "payments-collected", DEC, {
      allowClient: (id) => id === acme.sourceId,
    });
    expect(card(pcAcme, "Total Collected")).toBe(1000);

    // Bank reconciliation: funding payment 81100 is matchable as a deposit; credit use 81101 is not.
    db.insert(schema.bankConnections)
      .values({
        sourceId: "conn-1",
        institutionName: "Example Bank",
        accountName: "Checking",
        currencyCode: "USD",
        rawJson: {},
      })
      .run();
    db.insert(schema.bankTransactions)
      .values([
        {
          sourceId: "btx-1",
          bankConnectionSourceId: "conn-1",
          date: "2025-12-10",
          amount: "-1000.00",
          currencyCode: "USD",
          merchant: "Acme Check",
          rawJson: {},
        },
        {
          sourceId: "btx-2",
          bankConnectionSourceId: "conn-1",
          date: "2026-01-15",
          amount: "-565.00",
          currencyCode: "USD",
          merchant: "No deposit",
          rawJson: {},
        },
      ])
      .run();
    const depCandidates = findMatchCandidates(db, "btx-1").candidates;
    expect(depCandidates.some((c) => c.type === "payment" && c.sourceId === "81100")).toBe(true);
    const creditCandidates = findMatchCandidates(db, "btx-2").candidates;
    expect(creditCandidates.some((c) => c.type === "payment" && c.sourceId === "81101")).toBe(
      false,
    );
  });

  it("stress: payment dated before credit or in another currency is not matched to it", () => {
    const { db, acme } = seedImportedScenario("USD");
    // Older EUR prepayment (2025-01-01) must never match USD credit payments.
    db.insert(schema.creditNotes)
      .values({
        sourceId: "95010",
        clientSourceId: acme.sourceId,
        creditNumber: "CR-EUR",
        creditType: "prepayment",
        amount: "5000.00",
        currencyCode: "EUR",
        date: "2025-01-01",
        status: "created",
        visibilityState: 0,
        rawJson: { credit_type: "prepayment", refunds: [] },
      })
      .run();
    // An unlinked USD credit payment dated BEFORE the 2025-12-10 prepayment cannot use it.
    const earlyInv = any(
      createTypedResource(db, "invoices", {
        clientSourceId: acme.sourceId,
        status: "sent",
        createDate: "2025-11-01",
        dueDate: "2025-12-01",
        lines: [{ name: "Early", qty: 1, unitCost: 100 }],
      }),
    );
    db.insert(schema.payments)
      .values({
        sourceId: "81099",
        invoiceSourceId: earlyInv.sourceId,
        clientSourceId: acme.sourceId,
        type: "Credit",
        creditNoteSourceId: null,
        fromCredit: true,
        currencyCode: "USD",
        amount: "100.00",
        date: "2025-11-05",
        visibilityState: 0,
        rawJson: {},
      })
      .run();

    const nov = runReport(db, "profit-loss", {
      start: "2025-11-01",
      end: "2025-11-30",
      method: "cash",
    });
    expect(card(nov, "Total Income")).toBe(0);
    expect(nov.footnotes?.some((f) => /could not be matched to a client credit/i.test(f))).toBe(
      true,
    );
    // And the 2025-12-10 prepayment still has its full 1,000 for Jan + Feb.
    expect(card(runReport(db, "profit-loss", { ...JAN, method: "cash" }), "Total Income")).toBe(
      500,
    );
    expect(card(runReport(db, "profit-loss", { ...FEB, method: "cash" }), "Total Income")).toBe(
      600,
    );
  });

  it("stress: deleting and restoring funding vs unlinked credit payments, and atStartup lock backfill", () => {
    const { db, prepaymentId } = seedImportedScenario("USD");

    // Deleting and restoring the funding payment (81100) works cleanly and restores the Check method.
    deleteTypedResource(db, "payments", "81100");
    expect(lines(runReport(db, "payments-collected", DEC))[0].cells[3]).toBe("—");
    updateTypedResource(db, "payments", "81100", { visibilityState: 0 });
    expect(lines(runReport(db, "payments-collected", DEC))[0].cells[3]).toBe("Check");

    // Deleting an unlinked credit application (81101) frees its credit back up; restoring without a credit id is refused.
    deleteTypedResource(db, "payments", "81101");
    const cn = db
      .select()
      .from(schema.creditNotes)
      .where(eq(schema.creditNotes.sourceId, prepaymentId))
      .get()!;
    expect(cn.remainingAmount).toBe("565.00");
    expect(card(runReport(db, "profit-loss", { ...JAN, method: "cash" }), "Total Income")).toBe(0);
    expect(() => updateTypedResource(db, "payments", "81101", { visibilityState: 0 })).toThrow(
      /credit note/i,
    );

    // Older database locked before period_closes existed: start-up backfill preserves locked figures.
    db.update(schema.payments)
      .set({ visibilityState: 0 })
      .where(eq(schema.payments.sourceId, "81101"))
      .run();
    writeSettingsSection(db, "accounting", { financialLockDate: "2026-01-31" });
    syncPeriodCloses(db, { atStartup: true });
    // Pre-#390 + pre-this-fix startup backfill: Jan 2026 stays at 0 (unlinked payment not matched in locked period).
    expect(card(runReport(db, "profit-loss", { ...JAN, method: "cash" }), "Total Income")).toBe(0);
    // Open Feb 2026 still gets the new rule: 435 credit + 165 check = 600.
    expect(card(runReport(db, "profit-loss", { ...FEB, method: "cash" }), "Total Income")).toBe(
      600,
    );
  });

  it("stress: mixed goodwill + prepayment split in JPY and KWD stays exact to the minor unit", () => {
    for (const currency of ["JPY", "KWD"] as const) {
      t?.close();
      const { db, acme } = seedImportedScenario(currency);
      db.insert(schema.creditNotes)
        .values({
          sourceId: "95099",
          clientSourceId: acme.sourceId,
          creditNumber: "CR-0099",
          creditType: "goodwill",
          amount: fmt(200, currency),
          paidAmount: fmt(200, currency),
          remainingAmount: fmt(0, currency),
          currencyCode: currency,
          date: "2025-11-01",
          status: "created",
          displayStatus: "created",
          v3Status: "created",
          visibilityState: 0,
          rawJson: { credit_type: "goodwill", refunds: [] },
        })
        .run();

      expect(
        card(runReport(db, "profit-loss", { ...JAN, currency, method: "cash" }), "Total Income"),
      ).toBe(300);
      const taxJan = runReport(db, "tax-summary", { ...JAN, currency, method: "cash" });
      expect(rowCell(taxJan, /Total Collected/, 1)).toBe(365);
      expect(rowCell(taxJan, /^HST/, 1)).toBe(500);
      expect(rowCell(taxJan, /^HST/, 2)).toBe(65);
    }
  });

  /** Inserts an imported credit's original FreshBooks JSON into `source_records`. */
  function seedSourceCredit(
    db: ReturnType<typeof createTestApp>["db"],
    sourceId: string,
    raw: Record<string, unknown>,
  ) {
    if (!db.select().from(schema.sourceExports).all().length) {
      db.insert(schema.sourceExports)
        .values({
          id: "exp-1",
          accountId: "acct-1",
          businessId: "b1",
          manifestJson: {},
          createdAt: "2026-01-01T00:00:00Z",
        })
        .run();
    }
    db.insert(schema.sourceRecords)
      .values({
        id: `sr-credit-${sourceId}`,
        exportId: "exp-1",
        endpointId: "creditNotes",
        sourceId,
        rawJson: raw,
        importedAt: "2026-01-01T00:00:00Z",
      })
      .run();
  }

  it("gives unlinked uses to credits FreshBooks marked as used before an older unused goodwill credit", async () => {
    const { db, acme, prepaymentId } = seedImportedScenario("USD");
    // Remove Feb payments so only the single Jan 565 use exists (the reviewer's exact example).
    db.delete(schema.payments).where(eq(schema.payments.sourceId, "81102")).run();
    db.delete(schema.payments).where(eq(schema.payments.sourceId, "81103")).run();
    db.update(schema.creditNotes)
      .set({ paidAmount: "565.00", remainingAmount: "435.00" })
      .where(eq(schema.creditNotes.sourceId, prepaymentId))
      .run();

    // Older unused goodwill credit of 200 from Nov 1 (paid: 0 in FreshBooks).
    db.insert(schema.creditNotes)
      .values({
        sourceId: "95099",
        clientSourceId: acme.sourceId,
        creditNumber: "CR-0099",
        creditType: "goodwill",
        amount: "200.00",
        paidAmount: "0.00",
        remainingAmount: "200.00",
        currencyCode: "USD",
        date: "2025-11-01",
        status: "created",
        displayStatus: "created",
        v3Status: "created",
        visibilityState: 0,
        rawJson: { credit_type: "goodwill", paid: { amount: "0.00", code: "USD" }, refunds: [] },
      })
      .run();
    seedSourceCredit(db, "95099", {
      creditid: 95099,
      credit_type: "goodwill",
      amount: { amount: "200.00", code: "USD" },
      paid: { amount: "0.00", code: "USD" },
    });
    seedSourceCredit(db, prepaymentId, {
      creditid: 95100,
      credit_type: "prepayment",
      amount: { amount: "1000.00", code: "USD" },
      paid: { amount: "565.00", code: "USD" },
    });

    // January cash income is 500 (all 565 came from the prepayment, not the unused goodwill).
    expect(card(runReport(db, "profit-loss", { ...JAN, method: "cash" }), "Total Income")).toBe(
      500,
    );
    expect(rowCell(runReport(db, "tax-summary", { ...JAN, method: "cash" }), /^HST/, 2)).toBe(65);

    // recomputeCreditNoteBalance overwrites credit_notes.raw_json.paid with the remaining amount;
    // matching still reads FreshBooks' original paid from source_records.
    recomputeCreditNoteBalance(db, prepaymentId);
    recomputeCreditNoteBalance(db, "95099");
    expect(card(runReport(db, "profit-loss", { ...JAN, method: "cash" }), "Total Income")).toBe(
      500,
    );

    // Apply Credit still works for the full 200 of goodwill.
    const newInv = any(
      createTypedResource(db, "invoices", {
        clientSourceId: acme.sourceId,
        status: "sent",
        createDate: "2026-03-01",
        dueDate: "2026-03-31",
        lines: [{ name: "Follow-up", qty: 1, unitCost: 200 }],
      }),
    );
    const applied = any(
      await executeResourceAction(db, "invoices", newInv.sourceId, "apply_credit", {
        creditNoteSourceId: "95099",
        date: "2026-03-02",
      }),
    );
    expect(applied.ok).toBe(true);
    expect(applied.payment.amount).toBe("200.00");
    expect(applied.creditNote.remainingAmount).toBe("0.00");
  });

  it.each([
    { reading: "paid means used (565)", prepayPaid: "565.00" },
    { reading: "paid means received (1000)", prepayPaid: "1000.00" },
  ])(
    "handles a partly used prepayment with an older unused goodwill credit when $reading",
    async ({ prepayPaid }) => {
      const { db, acme, prepaymentId } = seedImportedScenario("USD");
      db.delete(schema.payments).where(eq(schema.payments.sourceId, "81102")).run();
      db.delete(schema.payments).where(eq(schema.payments.sourceId, "81103")).run();
      db.insert(schema.creditNotes)
        .values({
          sourceId: "95099",
          clientSourceId: acme.sourceId,
          creditNumber: "CR-0099",
          creditType: "goodwill",
          amount: "200.00",
          paidAmount: "0.00",
          remainingAmount: "200.00",
          currencyCode: "USD",
          date: "2025-11-01",
          status: "created",
          displayStatus: "created",
          v3Status: "created",
          visibilityState: 0,
          rawJson: { credit_type: "goodwill", refunds: [] },
        })
        .run();
      seedSourceCredit(db, "95099", {
        creditid: 95099,
        credit_type: "goodwill",
        amount: { amount: "200.00", code: "USD" },
        paid: { amount: "0.00", code: "USD" },
      });
      seedSourceCredit(db, prepaymentId, {
        creditid: 95100,
        credit_type: "prepayment",
        amount: { amount: "1000.00", code: "USD" },
        paid: { amount: prepayPaid, code: "USD" },
      });

      // Under both readings, Jan cash income is 500, HST is 65, prepayment has 435 left, goodwill has 200 left.
      expect(card(runReport(db, "profit-loss", { ...JAN, method: "cash" }), "Total Income")).toBe(
        500,
      );
      expect(rowCell(runReport(db, "tax-summary", { ...JAN, method: "cash" }), /^HST/, 2)).toBe(65);
      const gw = db
        .select()
        .from(schema.creditNotes)
        .where(eq(schema.creditNotes.sourceId, "95099"))
        .get()!;
      const pp = db
        .select()
        .from(schema.creditNotes)
        .where(eq(schema.creditNotes.sourceId, prepaymentId))
        .get()!;
      expect(creditUsage(db, gw).remainingMinor).toBe(200_000);
      expect(creditUsage(db, pp).remainingMinor).toBe(435_000);

      // A credit made in BosBooks (no source_records row) dated earlier does not steal priority
      // from the imported prepayment either.
      const localGoodwill = any(
        createTypedResource(db, "creditNotes", {
          clientSourceId: acme.sourceId,
          amount: 100,
          currencyCode: "USD",
          date: "2025-10-01",
          description: "Local credit",
        }),
      );
      expect(card(runReport(db, "profit-loss", { ...JAN, method: "cash" }), "Total Income")).toBe(
        500,
      );
      const localRow = db
        .select()
        .from(schema.creditNotes)
        .where(eq(schema.creditNotes.sourceId, localGoodwill.sourceId))
        .get()!;
      expect(creditUsage(db, localRow).remainingMinor).toBe(100_000);
    },
  );

  it("keeps January and an older unused goodwill credit as they are when the rest of the prepayment is applied in BosBooks", async () => {
    const { db, acme, prepaymentId } = seedImportedScenario("USD");
    db.delete(schema.payments).where(eq(schema.payments.sourceId, "81102")).run();
    db.delete(schema.payments).where(eq(schema.payments.sourceId, "81103")).run();
    db.insert(schema.creditNotes)
      .values({
        sourceId: "95099",
        clientSourceId: acme.sourceId,
        creditNumber: "CR-0099",
        creditType: "goodwill",
        amount: "200.00",
        paidAmount: "0.00",
        remainingAmount: "200.00",
        currencyCode: "USD",
        date: "2025-11-01",
        status: "created",
        visibilityState: 0,
        rawJson: { credit_type: "goodwill", refunds: [] },
      })
      .run();
    seedSourceCredit(db, "95099", { creditid: 95099, paid: { amount: "0.00", code: "USD" } });
    seedSourceCredit(db, prepaymentId, {
      creditid: 95100,
      paid: { amount: "565.00", code: "USD" },
    });
    const apply = async (creditNoteSourceId: string, amount: number) => {
      const inv = any(
        createTypedResource(db, "invoices", {
          clientSourceId: acme.sourceId,
          status: "sent",
          createDate: "2026-03-01",
          dueDate: "2026-03-31",
          lines: [{ name: "Follow-up", qty: 1, unitCost: amount }],
        }),
      );
      return any(
        await executeResourceAction(db, "invoices", inv.sourceId, "apply_credit", {
          creditNoteSourceId,
          amount,
          date: "2026-03-02",
        }),
      );
    };
    const january = () =>
      card(runReport(db, "profit-loss", { ...JAN, method: "cash" }), "Total Income");
    expect(january()).toBe(500);

    expect((await apply(prepaymentId, 435)).ok).toBe(true);
    expect(january()).toBe(500);
    const goodwill = await apply("95099", 200);
    expect(goodwill.ok).toBe(true);
    expect(goodwill.creditNote.remainingAmount).toBe("0.00");
    expect(january()).toBe(500);
  });

  it("doesn't count a use FreshBooks itself linked to a credit twice", () => {
    const base = { clientSourceId: "c1", currencyCode: "USD" };
    // Goodwill of 400: FreshBooks used 200 of it and named the credit on that payment.
    const slices = resolveCreditApplications(
      [
        { ...base, sourceId: "1", amount: "400.00", date: "2025-11-01" },
        { ...base, sourceId: "2", amount: "1000.00", date: "2025-12-10" },
      ],
      [
        {
          ...base,
          sourceId: "10",
          invoiceSourceId: "100",
          creditNoteSourceId: "1",
          fromCredit: true,
          amount: "200.00",
          date: "2025-11-05",
        },
        {
          ...base,
          sourceId: "11",
          invoiceSourceId: "101",
          fromCredit: true,
          amount: "565.00",
          date: "2026-01-15",
        },
      ],
      "USD",
      new Map([
        ["1", 200_000],
        ["2", 565_000],
      ]),
      new Set(["10"]),
    );
    expect(slices.get("11")).toEqual([{ creditNoteSourceId: "2", amountThousandths: 565_000 }]);
  });

  it("subtracts explicit uses from imported paid and falls back to older credits for overflow", () => {
    const { db, acme, prepaymentId } = seedImportedScenario("USD");
    db.delete(schema.payments).where(eq(schema.payments.sourceId, "81102")).run();
    db.delete(schema.payments).where(eq(schema.payments.sourceId, "81103")).run();

    // Older goodwill 200 with imported paid 200, already spent by an explicit payment (creditid set).
    db.insert(schema.creditNotes)
      .values({
        sourceId: "95098",
        clientSourceId: acme.sourceId,
        creditNumber: "CR-0098",
        creditType: "goodwill",
        amount: "200.00",
        paidAmount: "200.00",
        remainingAmount: "0.00",
        currencyCode: "USD",
        date: "2025-11-01",
        status: "created",
        displayStatus: "created",
        v3Status: "created",
        visibilityState: 0,
        rawJson: { credit_type: "goodwill", refunds: [] },
      })
      .run();
    seedSourceCredit(db, "95098", {
      creditid: 95098,
      credit_type: "goodwill",
      amount: { amount: "200.00", code: "USD" },
      paid: { amount: "200.00", code: "USD" },
    });
    const invOld = any(
      createTypedResource(db, "invoices", {
        clientSourceId: acme.sourceId,
        status: "sent",
        createDate: "2025-11-05",
        dueDate: "2025-12-05",
        lines: [{ name: "Prior", qty: 1, unitCost: 200 }],
      }),
    );
    db.insert(schema.payments)
      .values({
        sourceId: "81098",
        invoiceSourceId: invOld.sourceId,
        clientSourceId: acme.sourceId,
        type: "Credit",
        creditNoteSourceId: "95098",
        fromCredit: true,
        currencyCode: "USD",
        amount: "200.00",
        date: "2025-11-05",
        visibilityState: 0,
        rawJson: {},
      })
      .run();

    // Second older unused goodwill (200, imported paid 0).
    db.insert(schema.creditNotes)
      .values({
        sourceId: "95099",
        clientSourceId: acme.sourceId,
        creditNumber: "CR-0099",
        creditType: "goodwill",
        amount: "200.00",
        paidAmount: "0.00",
        remainingAmount: "200.00",
        currencyCode: "USD",
        date: "2025-11-10",
        status: "created",
        displayStatus: "created",
        v3Status: "created",
        visibilityState: 0,
        rawJson: { credit_type: "goodwill", refunds: [] },
      })
      .run();
    seedSourceCredit(db, "95099", {
      creditid: 95099,
      credit_type: "goodwill",
      amount: { amount: "200.00", code: "USD" },
      paid: { amount: "0.00", code: "USD" },
    });
    seedSourceCredit(db, prepaymentId, {
      creditid: 95100,
      credit_type: "prepayment",
      amount: { amount: "1000.00", code: "USD" },
      paid: { amount: "1000.00", code: "USD" },
    });

    // Feb invoice of 600 paid fully by unlinked credit: 435 left of prepayment + 165 fallback to 95099.
    const invFeb = any(
      createTypedResource(db, "invoices", {
        clientSourceId: acme.sourceId,
        status: "sent",
        createDate: "2026-02-03",
        dueDate: "2026-03-05",
        lines: [{ name: "Overflow", qty: 1, unitCost: 600 }],
      }),
    );
    db.insert(schema.payments)
      .values({
        sourceId: "81105",
        invoiceSourceId: invFeb.sourceId,
        clientSourceId: acme.sourceId,
        type: "Credit",
        creditNoteSourceId: null,
        fromCredit: true,
        currencyCode: "USD",
        amount: "600.00",
        date: "2026-02-03",
        visibilityState: 0,
        rawJson: {},
      })
      .run();

    // Jan: 565 all from prepayment -> 500 cash income.
    expect(card(runReport(db, "profit-loss", { ...JAN, method: "cash" }), "Total Income")).toBe(
      500,
    );
    // Feb: 435 from prepayment (cash) + 165 from goodwill 95099 (not cash) -> 435 cash income.
    expect(card(runReport(db, "profit-loss", { ...FEB, method: "cash" }), "Total Income")).toBe(
      435,
    );
    const gwUnused = db
      .select()
      .from(schema.creditNotes)
      .where(eq(schema.creditNotes.sourceId, "95099"))
      .get()!;
    expect(creditUsage(db, gwUnused).remainingMinor).toBe(35_000);
  });
});
