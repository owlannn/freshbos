/**
 * Overpayments become client credit (FreshBooks "Overpayment" credit type, issue #41).
 *
 * Amounts are worked out by hand in the comments. Accounting treatment checked here:
 *  - receive $300 on a $259.05 invoice: Dr Cash 300 / Cr AR 300, then Dr AR 40.95 / Cr Client Credits 40.95
 *  - apply the credit to another invoice: Dr Client Credits / Cr AR (no cash, no income)
 *  - refund the credit: Dr Client Credits / Cr Cash
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { sql } from "drizzle-orm";
import * as schema from "../../db/schema";
import { importDomainRecord } from "../../importers";
import { importRecordBatch, recordSourceExport, upsertSourceRecord } from "../../importers/records";
import { freshBooksFixtures } from "../freshbooks/fake-freshbooks";
import { loadClientStatement } from "../services/pdf-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { writeSettingsSection } from "../settings-store";
import { runReport } from "./reports";
import type { Report } from "./reports";
import {
  createTypedResource,
  deleteTypedResource,
  executeResourceAction,
  getResource,
  listResources,
  recomputeInvoiceBalances,
  updateTypedResource,
} from "./resources";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const YEAR = { start: "2024-01-01", end: "2024-12-31" };
const AS_OF = { asOf: "2024-12-31" };
const any = (v: unknown) => v as Record<string, any>;

function setup(total = 259.05, currencyCode = "USD") {
  t = createTestApp();
  t.db
    .insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "USD", rawJson: {} })
    .run();
  const db = t.db;
  const client = any(
    createTypedResource(db, "clients", { organization: "Acme Inc.", email: "jane@example.com" }),
  );
  const newInvoice = (amount: number, extra: Record<string, unknown> = {}) =>
    any(
      createTypedResource(db, "invoices", {
        clientSourceId: client.sourceId,
        status: "sent",
        createDate: "2024-03-01",
        dueDate: "2024-03-31",
        lines: [{ name: "Work", qty: 1, unitCost: amount }],
        ...extra,
      }),
    );
  // The acceptance-criteria invoice: 259.05 owed.
  const inv = newInvoice(total, { currencyCode });
  const pay = (
    invoiceSourceId: string,
    amount: number,
    date = "2024-03-10",
    extra: Record<string, unknown> = {},
  ) =>
    any(
      createTypedResource(db, "payments", {
        invoiceSourceId,
        amount,
        date,
        type: "Check",
        ...extra,
      }),
    );
  return { db, client, inv, newInvoice, pay };
}
type Ctx = ReturnType<typeof setup>;

const invoice = (db: Ctx["db"], id: string) => any(getResource(db, "invoices", id));
const credit = (db: Ctx["db"], id: string) => any(getResource(db, "creditNotes", id));
const overpaymentCredits = (db: Ctx["db"], all = false) =>
  db
    .select()
    .from(schema.creditNotes)
    .all()
    .filter((c) => c.creditType === "overpayment" && (all || c.visibilityState !== 1));
const clientCredit = (db: Ctx["db"], clientId: string) =>
  (
    any(getResource(db, "clients", clientId)).creditBalanceJson as Array<{
      amount: { amount: string; code: string };
    }>
  ).map((b) => `${b.amount.amount} ${b.amount.code}`);

const card = (r: Report, label: string) =>
  Number(r.summaryCards?.find((c) => c.label === label)?.value);
const rowCells = (r: Report, label: string | RegExp) =>
  r.rows.find((x) => (typeof label === "string" ? x.label === label : label.test(x.label)))
    ?.cells ?? [];
const bsLine = (r: Report, label: RegExp) => Number(rowCells(r, label)[0] ?? 0);

async function expectStatus(fn: () => unknown, status: number, message?: RegExp) {
  let err: any;
  try {
    await fn();
  } catch (e) {
    err = e;
  }
  expect(err, "expected the call to be refused").toBeTruthy();
  expect(err.status).toBe(status);
  if (message) expect(err.message).toMatch(message);
}

describe("an overpayment becomes client credit", () => {
  it("paying 300.00 on an invoice that owes 259.05 marks it paid and creates a 40.95 Overpayment credit", () => {
    const { db, client, inv, pay } = setup();
    pay(inv.sourceId, 300);
    const cur = invoice(db, inv.sourceId);
    expect([cur.paymentStatus, cur.outstanding, cur.paidAmount]).toEqual([
      "paid",
      "0.00",
      "300.00",
    ]);

    const credits = overpaymentCredits(db);
    expect(credits).toHaveLength(1);
    const cn = credits[0];
    expect([cn.amount, cn.remainingAmount, cn.currencyCode, cn.clientSourceId, cn.date]).toEqual([
      "40.95",
      "40.95",
      "USD",
      client.sourceId,
      "2024-03-10",
    ]);
    expect(any(cn.rawJson).overpayment_invoice_source_id).toBe(inv.sourceId);
    expect(clientCredit(db, client.sourceId)).toEqual(["40.95 USD"]);
  });

  it("an exact payment creates no credit, and a second payment that tips it over does", () => {
    const { db, inv, pay } = setup();
    pay(inv.sourceId, 259.05);
    expect(overpaymentCredits(db)).toHaveLength(0);
    pay(inv.sourceId, 10, "2024-04-02");
    const [cn] = overpaymentCredits(db);
    expect([cn.amount, cn.date]).toEqual(["10.00", "2024-04-02"]);
  });

  it("the credit can be applied to the client's next invoice; both update", async () => {
    const { db, client, inv, newInvoice, pay } = setup();
    pay(inv.sourceId, 300);
    const next = newInvoice(100);
    // No credit picked: apply_credit finds the client's available credit.
    const res = any(await executeResourceAction(db, "invoices", next.sourceId, "apply_credit", {}));
    expect(res.ok).toBe(true);
    expect(res.payment.amount).toBe("40.95");
    expect(res.payment.fromCredit).toBe(true);
    // 100 − 40.95 = 59.05 still owed.
    expect([res.data.paymentStatus, res.data.outstanding]).toEqual(["partial", "59.05"]);
    expect([res.creditNote.paidAmount, res.creditNote.remainingAmount]).toEqual(["40.95", "0.00"]);
    expect(clientCredit(db, client.sourceId)).toEqual(["0.00 USD"]);
    // The overpaid invoice is untouched.
    expect(invoice(db, inv.sourceId).paymentStatus).toBe("paid");
  });
});

describe("a credit application can be dated (FreshBooks: Apply Credit has a date)", () => {
  it("posts on the chosen date, so reports as of that date see the invoice paid", async () => {
    const { db, inv, newInvoice, pay } = setup();
    pay(inv.sourceId, 300); // 40.95 credit on 2024-03-10
    const next = newInvoice(100);
    const res = any(
      await executeResourceAction(db, "invoices", next.sourceId, "apply_credit", {
        amount: "40.95",
        date: "2024-03-15",
      }),
    );
    expect([res.payment.date, res.payment.amount]).toEqual(["2024-03-15", "40.95"]);
    expect(res.data.outstanding).toBe("59.05");
  });

  it("refuses a malformed date and a date inside the lock", async () => {
    const { db, inv, newInvoice, pay } = setup();
    pay(inv.sourceId, 300);
    const next = newInvoice(100);
    await expectStatus(
      () =>
        executeResourceAction(db, "invoices", next.sourceId, "apply_credit", {
          date: "15/03/2024",
        }),
      400,
      /YYYY-MM-DD/,
    );
    writeSettingsSection(db, "accounting", { financialLockDate: "2024-03-31" });
    await expectStatus(
      () =>
        executeResourceAction(db, "invoices", next.sourceId, "apply_credit", {
          date: "2024-03-20",
        }),
      409,
      /locked/i,
    );
    expect(invoice(db, next.sourceId).outstanding).toBe("100.00");
    const res = any(
      await executeResourceAction(db, "invoices", next.sourceId, "apply_credit", {
        date: "2024-04-02",
      }),
    );
    expect(res.payment.date).toBe("2024-04-02");
  });
});

describe("the credit follows the payments", () => {
  it("editing the payment resizes the credit, and removes it when nothing is overpaid", () => {
    const { db, client, inv, pay } = setup();
    const p = pay(inv.sourceId, 300);
    const [cn] = overpaymentCredits(db);

    updateTypedResource(db, "payments", p.sourceId, { amount: 280 });
    // 280 − 259.05 = 20.95
    expect(credit(db, cn.sourceId).amount).toBe("20.95");
    expect(clientCredit(db, client.sourceId)).toEqual(["20.95 USD"]);

    updateTypedResource(db, "payments", p.sourceId, { amount: 250 });
    expect(overpaymentCredits(db)).toHaveLength(0);
    expect(invoice(db, inv.sourceId).outstanding).toBe("9.05");
    expect(clientCredit(db, client.sourceId)).toEqual(["0.00 USD"]);

    // Overpaid again: the same credit comes back (one credit per invoice).
    updateTypedResource(db, "payments", p.sourceId, { amount: 300 });
    const again = overpaymentCredits(db);
    expect(again.map((c) => [c.sourceId, c.amount])).toEqual([[cn.sourceId, "40.95"]]);
    expect(overpaymentCredits(db, true)).toHaveLength(1);
  });

  it("deleting the payment removes an unspent credit", () => {
    const { db, client, inv, pay } = setup();
    const p = pay(inv.sourceId, 300);
    deleteTypedResource(db, "payments", p.sourceId);
    expect(overpaymentCredits(db)).toHaveLength(0);
    expect(clientCredit(db, client.sourceId)).toEqual(["0.00 USD"]);
    expect(invoice(db, inv.sourceId).outstanding).toBe("259.05");
  });

  it("moving the payment to another invoice moves the overpayment with it", () => {
    const { db, inv, newInvoice, pay } = setup();
    const other = newInvoice(200);
    const p = pay(inv.sourceId, 300);
    updateTypedResource(db, "payments", p.sourceId, { invoiceSourceId: other.sourceId });
    const credits = overpaymentCredits(db);
    // 300 − 200 = 100, now from the other invoice.
    expect(credits.map((c) => [c.amount, any(c.rawJson).overpayment_invoice_source_id])).toEqual([
      ["100.00", other.sourceId],
    ]);
    expect(invoice(db, inv.sourceId).outstanding).toBe("259.05");
  });

  it("a higher invoice total shrinks the credit; a lower one grows it", () => {
    const { db, inv, pay } = setup();
    pay(inv.sourceId, 300);
    updateTypedResource(db, "invoices", inv.sourceId, {
      lines: [{ name: "Work", qty: 1, unitCost: 280 }],
    });
    expect(overpaymentCredits(db)[0].amount).toBe("20.00");
    updateTypedResource(db, "invoices", inv.sourceId, {
      lines: [{ name: "Work", qty: 1, unitCost: 250 }],
    });
    expect(overpaymentCredits(db)[0].amount).toBe("50.00");
  });
});

describe("a spent credit can't be taken back", () => {
  async function spent() {
    const ctx = setup();
    const p = ctx.pay(ctx.inv.sourceId, 300);
    const next = ctx.newInvoice(100, { invoiceNumber: "0000042" });
    any(
      await executeResourceAction(ctx.db, "invoices", next.sourceId, "apply_credit", {
        amount: 30,
      }),
    );
    const [cn] = overpaymentCredits(ctx.db);
    return { ...ctx, p, next, cn };
  }

  it("refuses to delete the payment, naming where the credit went, and changes nothing", async () => {
    const { db, inv, p, cn } = await spent();
    await expectStatus(
      () => deleteTypedResource(db, "payments", p.sourceId),
      409,
      /applied to invoice #0000042 \(30\.00 USD\)/,
    );
    expect(invoice(db, inv.sourceId).paymentStatus).toBe("paid");
    expect(any(getResource(db, "payments", p.sourceId)).visibilityState).toBe(0);
    expect([credit(db, cn.sourceId).amount, credit(db, cn.sourceId).remainingAmount]).toEqual([
      "40.95",
      "10.95",
    ]);
  });

  it("refuses an edit that leaves less overpayment than was used, allows one that doesn't", async () => {
    const { db, p, cn } = await spent();
    // 280 → 20.95 overpaid, but 30.00 was used.
    await expectStatus(
      () => updateTypedResource(db, "payments", p.sourceId, { amount: 280 }),
      409,
      /already applied/,
    );
    expect(credit(db, cn.sourceId).amount).toBe("40.95");
    // 290 → 30.95 overpaid ≥ 30.00 used.
    updateTypedResource(db, "payments", p.sourceId, { amount: 290 });
    expect([credit(db, cn.sourceId).amount, credit(db, cn.sourceId).remainingAmount]).toEqual([
      "30.95",
      "0.95",
    ]);
  });

  it("refuses to move the payment away or to raise the invoice total past it", async () => {
    const { db, inv, p, newInvoice } = await spent();
    const other = newInvoice(500);
    await expectStatus(
      () => updateTypedResource(db, "payments", p.sourceId, { invoiceSourceId: other.sourceId }),
      409,
    );
    await expectStatus(
      () =>
        updateTypedResource(db, "invoices", inv.sourceId, {
          lines: [{ name: "Work", qty: 1, unitCost: 290 }],
        }),
      409,
    );
    expect(invoice(db, inv.sourceId).amount).toBe("259.05");
  });

  it("works again once the credit is taken off the other invoice", async () => {
    const { db, p, next } = await spent();
    const creditPay = (listResources(db, "payments") as any[]).find(
      (x) => x.invoiceSourceId === next.sourceId,
    );
    deleteTypedResource(db, "payments", creditPay.sourceId);
    deleteTypedResource(db, "payments", p.sourceId);
    expect(overpaymentCredits(db)).toHaveLength(0);
  });

  it("the credit itself can't be deleted or resized while the invoice is overpaid", async () => {
    const { db, inv, pay } = setup();
    pay(inv.sourceId, 300);
    const [cn] = overpaymentCredits(db);
    await expectStatus(
      () => deleteTypedResource(db, "creditNotes", cn.sourceId),
      409,
      /overpayment on invoice/,
    );
    await expectStatus(
      () => updateTypedResource(db, "creditNotes", cn.sourceId, { amount: 5 }),
      409,
    );
    // The description can still be edited.
    updateTypedResource(db, "creditNotes", cn.sourceId, { description: "Kept for the next order" });
    expect(credit(db, cn.sourceId).description).toBe("Kept for the next order");
  });
});

describe("refunding a credit", () => {
  it("reduces the credit, can't exceed what is left, and blocks taking the overpayment back", async () => {
    const { db, client, inv, pay } = setup();
    const p = pay(inv.sourceId, 300);
    const [cn] = overpaymentCredits(db);

    const res = any(
      await executeResourceAction(db, "creditNotes", cn.sourceId, "refund_credit", {
        amount: 15,
        date: "2024-04-01",
        method: "Check",
      }),
    );
    expect(res.ok).toBe(true);
    // 40.95 − 15 = 25.95
    expect([res.data.paidAmount, res.data.remainingAmount]).toEqual(["15.00", "25.95"]);
    expect(clientCredit(db, client.sourceId)).toEqual(["25.95 USD"]);

    await expectStatus(
      () => executeResourceAction(db, "creditNotes", cn.sourceId, "refund_credit", { amount: 30 }),
      400,
      /25\.95 USD remaining/,
    );
    await expectStatus(
      () => deleteTypedResource(db, "payments", p.sourceId),
      409,
      /refunded 15\.00 USD/,
    );

    // Undo the refund: the payment can go, and the credit with it.
    const refundId = res.refund.id;
    any(await executeResourceAction(db, "creditNotes", cn.sourceId, "delete_refund", { refundId }));
    deleteTypedResource(db, "payments", p.sourceId);
    expect(overpaymentCredits(db)).toHaveLength(0);
  });

  it("refunds the whole remaining credit by default", async () => {
    const { db, inv, pay } = setup();
    pay(inv.sourceId, 300);
    const [cn] = overpaymentCredits(db);
    const res = any(
      await executeResourceAction(db, "creditNotes", cn.sourceId, "refund_credit", {
        date: "2024-04-01",
      }),
    );
    expect(res.refund.amount).toBe("40.95");
    expect(res.data.remainingAmount).toBe("0.00");
  });
});

describe("the books", () => {
  // Invoice 259.05 (no tax), paid 300 on 2024-03-10. A second invoice of 100 gets 30 of the credit;
  // 5 of the credit is refunded on 2024-04-01. Left: 40.95 − 30 − 5 = 5.95.
  async function books() {
    const ctx = setup();
    ctx.pay(ctx.inv.sourceId, 300);
    const next = ctx.newInvoice(100);
    const [cn] = overpaymentCredits(ctx.db);
    any(
      await executeResourceAction(ctx.db, "invoices", next.sourceId, "apply_credit", {
        amount: 30,
      }),
    );
    ctx.db
      .update(schema.payments)
      .set({ date: "2024-03-20" })
      .where(sql`from_credit = 1`)
      .run();
    any(
      await executeResourceAction(ctx.db, "creditNotes", cn.sourceId, "refund_credit", {
        amount: 5,
        date: "2024-04-01",
      }),
    );
    return { ...ctx, next, cn };
  }

  it("profit and loss (accrual) only shows the invoices: overpayment and its use are not income", async () => {
    const { db } = await books();
    const pl = runReport(db, "profit-loss", YEAR);
    // 259.05 + 100 = 359.05
    expect(card(pl, "Total Income")).toBe(359.05);
    expect(card(pl, "Net Profit (USD)")).toBe(359.05);
    const bs = runReport(db, "balance-sheet", AS_OF);
    expect(bsLine(bs, /^Current Year Earnings/)).toBe(359.05);
  });

  it("balance sheet balances, with the unused credit as a Client Credits liability", async () => {
    const { db } = await books();
    const bs = runReport(db, "balance-sheet", AS_OF);
    // Cash 300 − 5 = 295. AR: invoice 1 settled (0), invoice 2 owes 100 − 30 = 70.
    expect(bsLine(bs, /^Cash/)).toBe(295);
    expect(bsLine(bs, /^Accounts Receivable/)).toBe(70);
    expect(bsLine(bs, /^Client Credits/)).toBe(5.95);
    expect(bsLine(bs, /^Total Assets/)).toBe(365);
    // 5.95 + 359.05 = 365
    expect(bsLine(bs, /^Total Liabilities & Equity/)).toBe(365);
    const tb = runReport(db, "trial-balance", AS_OF);
    expect(card(tb, "Total Debits")).toBe(card(tb, "Total Credits"));
  });

  it("before the credit is used, AR is zero and the whole 40.95 is a liability", () => {
    const { db, inv, pay } = setup();
    pay(inv.sourceId, 300);
    const bs = runReport(db, "balance-sheet", AS_OF);
    expect(bsLine(bs, /^Accounts Receivable/)).toBe(0);
    expect(bsLine(bs, /^Client Credits/)).toBe(40.95);
    expect(bsLine(bs, /^Cash/)).toBe(300);
    expect(card(runReport(db, "accounts-aging", AS_OF), "Total Outstanding")).toBe(0);
  });

  it("aging agrees with Accounts Receivable", async () => {
    const { db } = await books();
    const aging = runReport(db, "accounts-aging", AS_OF);
    expect(card(aging, "Total Outstanding")).toBe(70);
    expect(bsLine(runReport(db, "balance-sheet", AS_OF), /^Accounts Receivable/)).toBe(70);
  });

  it("payments collected and cash basis count the cash once, when it came in", async () => {
    const { db } = await books();
    const collected = runReport(db, "payments-collected", YEAR);
    // 300 received less 5 refunded from the overpayment credit = 295 net collected, matching Cash.
    expect(card(collected, "Total Collected")).toBe(295);
    expect(card(collected, "Refunded")).toBe(5);
    expect(card(collected, "Payment Count")).toBe(1);
    const cashPl = runReport(db, "profit-loss", { ...YEAR, method: "cash" });
    // The 40.95 paid beyond invoice 1 is client credit, a liability, not income. It becomes
    // income as it pays invoice 2 (30), and refunding 5 of it only reduces the liability:
    // 259.05 + 30 = 289.05. Cash on hand ties: 295 = 289.05 income + 5.95 Client Credits.
    expect(card(cashPl, "Total Income")).toBe(289.05);
    expect(
      card(cashPl, "Total Income") +
        bsLine(runReport(db, "balance-sheet", AS_OF), /^Client Credits/),
    ).toBeCloseTo(bsLine(runReport(db, "balance-sheet", AS_OF), /^Cash/), 2);
    const flow = runReport(db, "cash-flow", YEAR);
    expect(card(flow, "Total Cash In")).toBe(300);
    expect(card(flow, "Total Cash Out")).toBe(5);
  });

  it("the Credit Balance report shows issued, applied, refunded and remaining per client, matching the balance sheet", async () => {
    const { db } = await books();
    const cb = runReport(db, "credit-balance", YEAR);
    expect(rowCells(cb, "Acme Inc.")).toEqual([0, 40.95, 40.95, 30, 5, 5.95]);
    expect(card(cb, "Available Credit")).toBe(
      bsLine(runReport(db, "balance-sheet", AS_OF), /^Client Credits/),
    );
  });

  it("a credit note is still a sales reduction, unlike an overpayment", () => {
    const { db, client, inv, pay } = setup();
    pay(inv.sourceId, 300);
    createTypedResource(db, "creditNotes", {
      clientSourceId: client.sourceId,
      amount: 10,
      date: "2024-06-01",
    });
    // 259.05 − 10 = 249.05
    expect(card(runReport(db, "profit-loss", YEAR), "Total Income")).toBe(249.05);
    // Client Credits: 40.95 + 10 = 50.95
    expect(bsLine(runReport(db, "balance-sheet", AS_OF), /^Client Credits/)).toBe(50.95);
  });
});

describe("currencies", () => {
  it("the credit stays in the invoice's currency and only applies to invoices in that currency", async () => {
    const { db, client, newInvoice, pay } = setup();
    const eur = newInvoice(80, { currencyCode: "EUR" });
    pay(eur.sourceId, 100, "2024-03-10", { currencyCode: "EUR" });
    const [cn] = overpaymentCredits(db);
    expect([cn.amount, cn.currencyCode]).toEqual(["20.00", "EUR"]);
    expect(clientCredit(db, client.sourceId)).toContain("20.00 EUR");

    const usd = newInvoice(50);
    const auto = any(await executeResourceAction(db, "invoices", usd.sourceId, "apply_credit", {}));
    expect(auto.ok).toBe(false);
    await expectStatus(
      () =>
        executeResourceAction(db, "invoices", usd.sourceId, "apply_credit", {
          creditNoteSourceId: cn.sourceId,
        }),
      400,
      /EUR/,
    );

    const eur2 = newInvoice(50, { currencyCode: "EUR" });
    const ok = any(await executeResourceAction(db, "invoices", eur2.sourceId, "apply_credit", {}));
    expect([ok.ok, ok.payment.amount, ok.payment.currencyCode]).toEqual([true, "20.00", "EUR"]);

    // Each currency's books balance on their own.
    const bsEur = runReport(db, "balance-sheet", { currency: "EUR" });
    expect(bsLine(bsEur, /^Client Credits/)).toBe(0);
    expect(bsLine(bsEur, /^Accounts Receivable/)).toBe(30);
    expect(bsLine(bsEur, /^Total Assets/)).toBe(bsLine(bsEur, /^Total Liabilities & Equity/));
  });
});

describe("imported FreshBooks overpayment credits", () => {
  const identity = {
    userSourceId: "1",
    businessSourceId: "b1",
    accountSourceId: "1",
    baseCurrency: "USD",
    timezone: "UTC",
  };
  const importedAt = "2025-01-01T00:00:00Z";

  function book(paid = "140.00", code = "USD", creditDate = "2024-03-10") {
    const ctx = setup(100, code);
    const source = { sqlite: t!.sqlite, importedAt, identity };
    const meta = { exportId: "first", importedAt };
    recordSourceExport(t!.sqlite, { id: meta.exportId, createdAt: importedAt });
    const load = (endpointId: string, raw: Record<string, unknown>) => {
      importDomainRecord(source, endpointId, raw);
      upsertSourceRecord(t!.sqlite, meta, endpointId, raw);
    };
    upsertSourceRecord(t!.sqlite, meta, "invoices", {
      id: ctx.inv.sourceId,
      amount: { amount: "100.00", code },
    });
    load("payments", {
      id: 800,
      invoiceid: ctx.inv.sourceId,
      clientid: ctx.client.sourceId,
      amount: { amount: paid, code },
      type: "Check",
      date: "2024-03-10",
      overpaymentid: 900,
      vis_state: 0,
    });
    load("creditNotes", {
      id: 900,
      clientid: ctx.client.sourceId,
      credit_number: "CR-900",
      credit_type: "Overpayment",
      amount: { amount: "40", code },
      create_date: creditDate,
      vis_state: 0,
    });
    recomputeInvoiceBalances(ctx.db, ctx.inv.sourceId);
    return ctx;
  }

  it.each(["move", "delete payment", "add payment"])("%s matches a local overpayment", (step) => {
    function result(fromImport: boolean) {
      const { db, inv, client, pay } = fromImport ? book() : setup(100);
      const other = any(createTypedResource(db, "clients", { organization: "Initech" }));
      const id = fromImport ? "800" : pay(inv.sourceId, 140).sourceId;
      if (step === "move")
        updateTypedResource(db, "invoices", inv.sourceId, { clientSourceId: other.sourceId });
      else if (step === "delete payment") deleteTypedResource(db, "payments", id);
      else pay(inv.sourceId, 50, "2024-04-10");

      const sheet = runReport(db, "balance-sheet", AS_OF);
      const aging = runReport(db, "accounts-aging", AS_OF);
      const clients = [client, other].map(({ sourceId }) => {
        const { rows, ...totals } = loadClientStatement(db, sourceId, "USD", YEAR);
        return {
          credit: clientCredit(db, sourceId),
          totals,
          rows: rows.map(({ date, kind, chargeMinor, creditMinor, infoMinor, balanceMinor }) => [
            date,
            kind,
            chargeMinor,
            creditMinor,
            infoMinor,
            balanceMinor,
          ]),
        };
      });
      if (fromImport)
        expect(overpaymentCredits(db, true).map((c) => c.creditNumber)).toEqual(["CR-900"]);
      return {
        sheet: sheet.rows.map((r) => [r.label, r.cells]),
        aging: aging.rows.map((r) => [r.label, r.cells]),
        outstanding: card(aging, "Total Outstanding"),
        clients,
      };
    }
    const local = result(false);
    t!.close();
    expect(result(true)).toEqual(local);
  });

  it("keeps a split receipt intact through reads, unrelated saves and recomputation", async () => {
    const { db, inv, client } = book("100", "USD", "2024-03-09");
    updateTypedResource(db, "invoices", inv.sourceId, { notes: "Updated" });
    updateTypedResource(db, "payments", "800", { note: "Updated", amount: 100 });
    recomputeInvoiceBalances(db, inv.sourceId);
    expect(overpaymentCredits(db)).toMatchObject([
      {
        amount: "40",
        date: "2024-03-09",
        creditNumber: "CR-900",
        clientSourceId: client.sourceId,
      },
    ]);
    expect(bsLine(runReport(db, "balance-sheet", AS_OF), /^Cash/)).toBe(140);
    await expectStatus(
      () => deleteTypedResource(db, "creditNotes", "900"),
      409,
      /overpayment on invoice/,
    );
  });

  // $140 received for a $100 invoice, stored by FreshBooks as a $100 payment and a $40 credit.
  it.each([
    ["move", { credit: [0, 40], cash: 140, receivable: 0 }],
    ["add payment", { credit: [90, 0], cash: 190, receivable: 0 }],
    ["raise the total", { credit: [40, 0], cash: 140, receivable: 10 }],
    ["lower the total", { credit: [50, 0], cash: 140, receivable: 0 }],
    ["delete payment", { credit: [0, 0], cash: 0, receivable: 100 }],
    ["delete and restore payment", { credit: [40, 0], cash: 140, receivable: 0 }],
  ])("%s keeps the money of a split receipt", async (step, expected) => {
    const { db, inv, client, pay } = book("100");
    const other = any(createTypedResource(db, "clients", { organization: "Initech" }));
    const total = (unitCost: number) =>
      updateTypedResource(db, "invoices", inv.sourceId, {
        lines: [{ name: "Work", qty: 1, unitCost }],
      });
    if (step === "move")
      updateTypedResource(db, "invoices", inv.sourceId, { clientSourceId: other.sourceId });
    else if (step === "add payment") pay(inv.sourceId, 50, "2024-04-10");
    else if (step === "raise the total") total(110);
    else if (step === "lower the total") total(90);
    else {
      deleteTypedResource(db, "payments", "800");
      if (step === "delete and restore payment")
        await executeResourceAction(db, "payments", "800", "restore", {});
    }
    const sheet = runReport(db, "balance-sheet", AS_OF);
    expect({
      credit: [client, other].map((c) => Number.parseFloat(clientCredit(db, c.sourceId)[0])),
      cash: bsLine(sheet, /^Cash/),
      receivable: bsLine(sheet, /^Accounts Receivable/),
    }).toEqual(expected);
  });

  it("a split receipt's credit is still there to spend, and to protect, after a change", async () => {
    const { db, inv, newInvoice, pay } = book("100");
    const other = newInvoice(60);
    pay(inv.sourceId, 50, "2024-04-10");
    const apply = (amount: number, date: string) =>
      executeResourceAction(db, "invoices", other.sourceId, "apply_credit", { amount, date });
    // $40 came in March, the other $50 in April.
    await expectStatus(() => apply(41, "2024-03-20"), 409, /only 40.00 USD/);
    await apply(40, "2024-03-20");
    expect(credit(db, "900")).toMatchObject({ amount: "90.00", remainingAmount: "50.00" });
    await expectStatus(() => deleteTypedResource(db, "payments", "800"), 409, /already applied/);
    // A payment moved to another invoice takes nothing of the credit along.
    const next = newInvoice(100);
    updateTypedResource(db, "payments", "800", { invoiceSourceId: next.sourceId });
    expect(credit(db, "900").amount).toBe("40.00");
    expect(bsLine(runReport(db, "balance-sheet", AS_OF), /^Cash/)).toBe(190);
  });

  it("keeps the original cash date when another payment kept the credit open", async () => {
    const { db, inv, pay } = book("100");
    pay(inv.sourceId, 150, "2024-04-10");
    deleteTypedResource(db, "payments", "800");
    expect(credit(db, "900")).toMatchObject({ date: "2024-04-10", amount: "50.00" });
    await executeResourceAction(db, "payments", "800", "restore", {});
    expect(credit(db, "900")).toMatchObject({ date: "2024-03-10", amount: "190.00" });
    const march = runReport(db, "balance-sheet", { asOf: "2024-03-31" });
    expect(bsLine(march, /^Cash/)).toBe(140);
    expect(bsLine(march, /^Client Credits/)).toBe(40);
  });

  it("deleting and restoring a moved payment also updates its original split credit", async () => {
    const { db, newInvoice } = book("100");
    updateTypedResource(db, "payments", "800", { invoiceSourceId: newInvoice(100).sourceId });
    deleteTypedResource(db, "payments", "800");
    expect(bsLine(runReport(db, "balance-sheet", AS_OF), /^Cash/)).toBe(0);
    expect(overpaymentCredits(db)).toHaveLength(0);
    await executeResourceAction(db, "payments", "800", "restore", {});
    expect(overpaymentCredits(db)).toMatchObject([
      { creditNumber: "CR-900", remainingAmount: "40.00" },
    ]);
    await executeResourceAction(db, "creditNotes", "900", "refund_credit", {
      amount: 10,
      date: "2024-03-15",
    });
    await expectStatus(() => deleteTypedResource(db, "payments", "800"), 409, /already refunded/);
    expect(bsLine(runReport(db, "balance-sheet", AS_OF), /^Cash/)).toBe(130);
  });

  it("protects the locked cash part after a local edit", async () => {
    const { db, inv, pay } = book("100", "USD", "2024-02-28");
    pay(inv.sourceId, 50, "2024-04-10");
    writeSettingsSection(db, "accounting", { financialLockDate: "2024-02-29" });
    await expectStatus(() => deleteTypedResource(db, "payments", "800"), 409, /locked/i);
    expect(bsLine(runReport(db, "balance-sheet", { asOf: "2024-02-29" }), /^Cash/)).toBe(40);
  });

  it("cannot restore split cash into a closed month", async () => {
    const { db } = book("100", "USD", "2024-02-28");
    deleteTypedResource(db, "payments", "800");
    writeSettingsSection(db, "accounting", { financialLockDate: "2024-02-29" });
    await expectStatus(
      () => executeResourceAction(db, "payments", "800", "restore", {}),
      409,
      /locked/i,
    );
    expect(overpaymentCredits(db)).toHaveLength(0);
  });

  it("keeps a closed month's split cash with the original client", async () => {
    const { db, inv } = book("100", "USD", "2024-02-28");
    const other = any(createTypedResource(db, "clients", { organization: "Initech" }));
    writeSettingsSection(db, "accounting", { financialLockDate: "2024-02-29" });
    await expectStatus(
      () =>
        updateTypedResource(db, "invoices", inv.sourceId, {
          clientSourceId: other.sourceId,
        }),
      409,
      /locked/i,
    );
  });

  it("allows new receipts when only part of the imported credit is locked", () => {
    const { db, inv, pay } = book("120", "USD", "2024-02-28");
    const feb = { asOf: "2024-02-29" };
    const before = runReport(db, "balance-sheet", feb).rows;
    writeSettingsSection(db, "accounting", { financialLockDate: feb.asOf });
    pay(inv.sourceId, 50, "2024-04-10");
    expect(runReport(db, "balance-sheet", feb).rows).toEqual(before);
    expect(credit(db, "900").remainingAmount).toBe("90.00");
  });

  it("ignores imported payments with a text deletion flag when measuring the split", () => {
    const { db, inv, pay } = book("100");
    upsertSourceRecord(t!.sqlite, { exportId: "first", importedAt }, "payments", {
      id: 801,
      invoiceid: inv.sourceId,
      amount: { amount: "30", code: "USD" },
      vis_state: "1",
    });
    pay(inv.sourceId, 50, "2024-04-10");
    expect(credit(db, "900").remainingAmount).toBe("90.00");
  });

  it("includes split cash in the client's credit limit", () => {
    const { db, inv, pay, newInvoice } = book("100");
    pay(newInvoice(100).sourceId, 999999999.99);
    expect(() => pay(inv.sourceId, 60.01)).toThrow(/client's credit balance/);
    expect(credit(db, "900").remainingAmount).toBe("40.00");
    pay(inv.sourceId, 60);
    expect(credit(db, "900").remainingAmount).toBe("100.00");
  });

  it("rolls back changes that would take back applied or refunded money", async () => {
    const { db, inv, newInvoice } = book();
    const other = newInvoice(60);
    await executeResourceAction(db, "invoices", other.sourceId, "apply_credit", {
      amount: 20,
      date: "2024-03-15",
    });
    await executeResourceAction(db, "creditNotes", "900", "refund_credit", {
      amount: 10,
      date: "2024-03-16",
    });
    for (const change of [
      () => deleteTypedResource(db, "payments", "800"),
      () => updateTypedResource(db, "payments", "800", { amount: 129 }),
      () =>
        updateTypedResource(db, "invoices", inv.sourceId, {
          lines: [{ name: "Work", qty: 1, unitCost: 111 }],
        }),
    ]) {
      await expectStatus(change, 409, /already applied to invoice .* and refunded 10.00 USD/);
      expect(invoice(db, inv.sourceId)).toMatchObject({ amount: "100.00", paidAmount: "140.00" });
      expect(credit(db, "900").remainingAmount).toBe("10.00");
    }
    await expectStatus(
      () => updateTypedResource(db, "payments", "800", { date: "2024-04-01" }),
      409,
      /first used/,
    );
    updateTypedResource(db, "payments", "800", { amount: 130 });
    expect(credit(db, "900").remainingAmount).toBe("0.00");
  });

  it.each([
    ["JPY", "141", "41.00"],
    ["KWD", "140.001", "40.001"],
  ])("restores and resizes the same credit in %s", async (code, paid, left) => {
    const { db, inv } = book("140", code);
    updateTypedResource(db, "payments", "800", { amount: paid });
    expect(credit(db, "900").remainingAmount).toBe(left);
    deleteTypedResource(db, "payments", "800");
    expect(overpaymentCredits(db)).toHaveLength(0);
    deleteTypedResource(db, "invoices", inv.sourceId);
    await executeResourceAction(db, "invoices", inv.sourceId, "restore", {});
    await executeResourceAction(db, "payments", "800", "restore", {});
    expect(overpaymentCredits(db, true)).toMatchObject([
      {
        creditNumber: "CR-900",
        remainingAmount: left,
        visibilityState: 0,
      },
    ]);
  });

  it("does not rewrite a locked cash credit when changing an open payment", async () => {
    const { db } = book("100", "USD", "2024-02-28");
    writeSettingsSection(db, "accounting", { financialLockDate: "2024-02-29" });
    await expectStatus(() => deleteTypedResource(db, "payments", "800"), 409, /locked/i);
    expect(bsLine(runReport(db, "balance-sheet", { asOf: "2024-02-29" }), /^Cash/)).toBe(40);
  });

  it("can add a later overpayment without rewriting a locked month", () => {
    const { db, inv, pay } = book();
    const march = { asOf: "2024-03-31" };
    const before = runReport(db, "balance-sheet", march).rows;
    writeSettingsSection(db, "accounting", { financialLockDate: march.asOf });
    pay(inv.sourceId, 50, "2024-04-01");
    expect(runReport(db, "balance-sheet", march).rows).toEqual(before);
    expect(credit(db, "900").remainingAmount).toBe("90.00");
  });

  it("reconciles a stale credit when the invoice total changes", () => {
    const { db, inv } = book();
    db.update(schema.payments).set({ amount: "160.00" }).run();
    expect(credit(db, "900").remainingAmount).toBe("40.00");
    updateTypedResource(db, "invoices", inv.sourceId, {
      lines: [{ name: "Work", qty: 1, unitCost: 110 }],
    });
    expect(credit(db, "900").remainingAmount).toBe("50.00");
  });

  async function importedApp() {
    t = createTestApp();
    const app = t;
    await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const data = freshBooksFixtures();
    const ctx = { db: app.db, sqlite: app.sqlite, importedAt, identity };
    function run(exportId: string, mode: "merge" | "refresh") {
      recordSourceExport(app.sqlite, { id: exportId, createdAt: importedAt });
      for (const [key, id] of [
        ["clients", 6102],
        ["invoices", 73009],
        ["payments", 81006],
        ["creditNotes", 95002],
      ] as const) {
        const rows = data[key].filter((r) => Number(r.id) === id);
        const result = importRecordBatch(ctx, { exportId, mode }, key, rows);
        expect(result.imported + result.skipped).toBe(1);
      }
    }
    run("first", "merge");
    return { app, run };
  }

  it("updates an imported payment via the API, preserves edits on merge and replaces them on refresh", async () => {
    const { app, run } = await importedApp();
    expect(
      (await app.request("PUT", "/api/resources/payments/81006", { amount: 170 })).status,
    ).toBe(200);
    run("again", "merge");
    expect(credit(app.db, "95002").amount).toBe("70.00");
    run("overwrite", "refresh");
    expect(overpaymentCredits(app.db, true)).toMatchObject([
      { creditNumber: "CR-0002", amount: "50.00" },
    ]);
    expect(any(getResource(app.db, "payments", "81006")).amount).toBe("150.00");
  });

  it("counts a retried MCP payment once and only makes it available on its date", async () => {
    const { app } = await importedApp();
    const args = {
      clientRequestId: "second-receipt",
      data: { invoiceSourceId: "73009", amount: 50, date: "2025-04-02", type: "Check" },
    };
    for (const id of [1, 2]) {
      const res = await app.request(
        "POST",
        "/api/mcp",
        {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "create_payment", arguments: args },
        },
        { Accept: "application/json, text/event-stream" },
      );
      expect(res.json.result.isError, JSON.stringify(res.json.result.content)).toBeUndefined();
    }
    expect(credit(app.db, "95002").remainingAmount).toBe("100.00");
    await expectStatus(
      () =>
        executeResourceAction(app.db, "creditNotes", "95002", "refund_credit", {
          amount: 51,
          date: "2025-04-01",
        }),
      409,
      /only 50.00 USD/,
    );
    expect(credit(app.db, "95002").remainingAmount).toBe("100.00");
  });

  it("bulk restore reconciles a deleted imported invoice with a live payment", async () => {
    const { app } = await importedApp();
    app.db.update(schema.invoices).set({ visibilityState: 1 }).run();
    app.db.update(schema.creditNotes).set({ visibilityState: 1 }).run();
    const res = await app.request("POST", "/api/invoices/bulk", {
      action: "restore",
      sourceIds: ["73009"],
    });
    expect(res.json).toMatchObject({ done: 1, failed: [] });
    expect(overpaymentCredits(app.db)).toMatchObject([
      { creditNumber: "CR-0002", amount: "50.00" },
    ]);
  });

  it("a member limited to the old client cannot spend the moved credit", async () => {
    const { app } = await importedApp();
    const other = any(createTypedResource(app.db, "clients", { organization: "Initech" }));
    const invite = await app.request("POST", "/api/team-members", {
      firstName: "Jules",
      lastName: "Vale",
      email: "jules@example.com",
      role: "admin",
    });
    const owner = app.getCookie();
    app.setCookie("");
    const login = await app.request("POST", "/api/auth/reset-password", {
      token: new URL(invite.json.inviteUrl).searchParams.get("reset"),
      password: `pw-${crypto.randomUUID()}`,
    });
    expect(login.status).toBe(200);
    const member = app.getCookie();
    app.setCookie(owner);
    const access = await app.request("PUT", `/api/team-members/${invite.json.data.sourceId}`, {
      clientAccess: { mode: "specific", clientIds: ["6102"] },
    });
    expect(access.status).toBe(200);
    expect(
      (
        await app.request("PUT", "/api/resources/invoices/73009", {
          clientSourceId: other.sourceId,
        })
      ).status,
    ).toBe(200);
    app.setCookie(member);
    expect((await app.request("GET", "/api/resources/creditNotes/95002")).status).toBe(404);
    const refund = await app.request(
      "POST",
      "/api/resources/creditNotes/95002/actions/refund_credit",
      {
        amount: 10,
        date: "2025-04-02",
      },
    );
    expect(refund.status).toBe(404);
  });

  it("deleting an invoice retires a linked credit left by a previously deleted payment", () => {
    const { db, inv } = book();
    db.update(schema.payments).set({ visibilityState: 1 }).run();
    deleteTypedResource(db, "invoices", inv.sourceId);
    expect(overpaymentCredits(db)).toHaveLength(0);
  });

  it("keeps an unlinked import deletable", () => {
    const { db, client } = setup();
    importDomainRecord({ sqlite: t!.sqlite, importedAt, identity }, "creditNotes", {
      id: 900,
      clientid: client.sourceId,
      credit_type: "Overpayment",
      amount: { amount: "40", code: "USD" },
      create_date: "2024-03-10",
    });
    expect(overpaymentCredits(db)).toHaveLength(1);
    deleteTypedResource(db, "creditNotes", "900");
    expect(overpaymentCredits(db)).toHaveLength(0);
  });

  function imported(db: Ctx["db"], clientId: string, invoiceSourceId: string, amount: string) {
    db.insert(schema.creditNotes)
      .values({
        sourceId: "900",
        clientSourceId: clientId,
        creditNumber: "0000900",
        creditType: "overpayment",
        amount,
        paidAmount: "0.00",
        remainingAmount: amount,
        currencyCode: "USD",
        date: "2024-03-10",
        status: "created",
        visibilityState: 0,
        rawJson: {
          credit_type: "Overpayment",
          overpayment_invoice_source_id: invoiceSourceId,
          overpayment_source: "freshbooks",
        },
      })
      .run();
  }

  it("keeps FreshBooks' figures (no second credit) and the books balance either way the payment was recorded", () => {
    const { db, client, inv, pay } = setup();
    // FreshBooks recorded the payment for the invoice amount only; the extra 40.95 is the credit.
    imported(db, client.sourceId, inv.sourceId, "40.95");
    pay(inv.sourceId, 259.05);
    expect(overpaymentCredits(db).map((c) => c.sourceId)).toEqual(["900"]);
    const bs = runReport(db, "balance-sheet", AS_OF);
    // The credit's cash came in on account: Dr Cash 40.95 / Cr Client Credits 40.95.
    expect(bsLine(bs, /^Cash/)).toBe(300);
    expect(bsLine(bs, /^Accounts Receivable/)).toBe(0);
    expect(bsLine(bs, /^Client Credits/)).toBe(40.95);
    expect(bsLine(bs, /^Total Assets/)).toBe(bsLine(bs, /^Total Liabilities & Equity/));
    expect(card(runReport(db, "profit-loss", YEAR), "Total Income")).toBe(259.05);
  });

  it("when the imported payment includes the extra, the credit settles the receivable instead", () => {
    const { db, client, inv, pay } = setup();
    imported(db, client.sourceId, inv.sourceId, "40.95");
    pay(inv.sourceId, 300);
    expect(overpaymentCredits(db).map((c) => c.sourceId)).toEqual(["900"]);
    const bs = runReport(db, "balance-sheet", AS_OF);
    expect(bsLine(bs, /^Cash/)).toBe(300);
    expect(bsLine(bs, /^Accounts Receivable/)).toBe(0);
    expect(bsLine(bs, /^Client Credits/)).toBe(40.95);
  });
});
