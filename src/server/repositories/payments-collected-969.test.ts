/**
 * Payments Collected and Credit Balance filters (#969), as FreshBooks has them
 * (https://support.freshbooks.com/hc/en-us/articles/115006895767): Clients, Payment Method,
 * Payment For (Invoices, Credit, Other Income, Checkout Links), All Currencies, and credit
 * applications listed with Method "Credit" and a "*" but left out of the total.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { eq, sql } from "drizzle-orm";
import * as schema from "../../db/schema";
import { createTestApp } from "../test-utils";
import { runReport } from "./reports";
import type { Report } from "./reports";
import { createTypedResource, executeResourceAction } from "./resources";
import { generateReportPdfBuffer, pdfWithFonts } from "../services/pdf-service";
import { readablePdf } from "../pdf-test-text";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const any = (v: unknown) => v as Record<string, any>;
const YEAR = { start: "2024-01-01", end: "2024-12-31" };
const card = (r: Report, label: string) =>
  Number(r.summaryCards?.find((c) => c.label === label)?.value);
const lines = (r: Report) => r.rows.filter((x) => x.kind === "line");

async function setup() {
  t = createTestApp();
  const db = t.db;
  db.insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "USD", rawJson: {} })
    .run();
  const acme = any(
    createTypedResource(db, "clients", { organization: "Acme Inc.", email: "jane@example.com" }),
  );
  const globex = any(
    createTypedResource(db, "clients", { organization: "Globex Ltd.", email: "sam@example.com" }),
  );
  const invoice = (clientSourceId: string, amount: number, currencyCode = "USD") =>
    any(
      createTypedResource(db, "invoices", {
        clientSourceId,
        status: "sent",
        currencyCode,
        createDate: "2024-03-01",
        dueDate: "2024-03-31",
        lines: [{ name: "Work", qty: 1, unitCost: amount }],
      }),
    );
  const pay = (inv: any, amount: number, type: string, date = "2024-03-10", extra = {}) =>
    any(
      createTypedResource(db, "payments", {
        invoiceSourceId: inv.sourceId,
        clientSourceId: inv.clientSourceId,
        amount,
        date,
        type,
        currencyCode: inv.currencyCode ?? "USD",
        ...extra,
      }),
    );
  const a1 = invoice(acme.sourceId, 100);
  const g1 = invoice(globex.sourceId, 200);
  pay(a1, 100, "Check");
  pay(g1, 200, "Credit Card", "2024-03-12");
  return { db, acme, globex, invoice, pay };
}

describe("Payments Collected filters (#969)", () => {
  it("keeps an overpayment refund with the payment that went over the total on a split day", async () => {
    const { db, acme, invoice, pay } = await setup();
    const inv = invoice(acme.sourceId, 100);
    pay(inv, 60, "Cash", "2024-07-02");
    pay(inv, 50, "Check", "2024-07-02");
    const credit = db
      .select()
      .from(schema.creditNotes)
      .all()
      .find((c) => c.creditType === "overpayment")!;
    await executeResourceAction(db, "creditNotes", credit.sourceId, "refund_credit", {
      amount: "10.00",
      date: "2024-07-03",
      method: "Bank Transfer",
    });
    const total = (paymentMethod: string) =>
      card(
        runReport(db, "payments-collected", {
          start: "2024-07-01",
          end: "2024-07-31",
          paymentMethod,
        }),
        "Total Collected",
      );
    expect(total("Cash")).toBe(60);
    expect(total("Check")).toBe(40);
  });

  it("Clients: only the chosen clients' payments", async () => {
    const { db, acme } = await setup();
    const all = runReport(db, "payments-collected", YEAR);
    expect(card(all, "Total Collected")).toBe(300);
    const one = runReport(db, "payments-collected", { ...YEAR, clients: acme.sourceId });
    expect(card(one, "Total Collected")).toBe(100);
    expect(lines(one).map((r) => r.cells[0])).toEqual(["Acme Inc."]);
  });

  it("Clients: a client Client Access hides is never accepted", async () => {
    const { db, acme, globex } = await setup();
    const onlyAcme = (id: string | null) => id === acme.sourceId;
    const r = runReport(
      db,
      "payments-collected",
      { ...YEAR, clients: globex.sourceId },
      { allowClient: onlyAcme },
    );
    expect(card(r, "Total Collected")).toBe(0);
    const both = runReport(
      db,
      "payments-collected",
      { ...YEAR, clients: `${acme.sourceId},${globex.sourceId}` },
      { allowClient: onlyAcme },
    );
    expect(card(both, "Total Collected")).toBe(100);
  });

  it("Payment Method: one method, any case, and the methods to pick from", async () => {
    const { db } = await setup();
    const r = runReport(db, "payments-collected", { ...YEAR, paymentMethod: "credit card" });
    expect(card(r, "Total Collected")).toBe(200);
    expect(lines(r)).toHaveLength(1);
    expect(r.paymentMethods?.map((m) => m.value)).toEqual(["Check", "Credit Card"]);
  });

  it("Payment Method (#996): matches any of several comma-separated methods, any case", async () => {
    const { db, acme, invoice, pay } = await setup();
    pay(invoice(acme.sourceId, 50), 50, "Cash", "2024-03-15");
    const r = runReport(db, "payments-collected", {
      ...YEAR,
      paymentMethod: "cash, credit card",
    });
    expect(card(r, "Total Collected")).toBe(250);
    expect(lines(r).map((x) => x.cells[3])).toEqual(["Cash", "Credit Card"]);
    // Every method in the period stays selectable, whichever are chosen.
    expect(r.paymentMethods?.map((m) => m.value)).toEqual(["Cash", "Check", "Credit Card"]);
  });

  it("links the client and the invoice number", async () => {
    const { db, acme } = await setup();
    const r = runReport(db, "payments-collected", { ...YEAR, clients: acme.sourceId });
    const row = lines(r)[0];
    expect(row.cellHrefs?.[0]).toBe(`/clients/${acme.sourceId}`);
    expect(row.cellHrefs?.[2]).toMatch(/^\/invoices\//);
  });

  it("Payment For Credit: a prepayment received on account; Invoices leaves it out", async () => {
    const { db, acme } = await setup();
    createTypedResource(db, "creditNotes", {
      clientSourceId: acme.sourceId,
      amount: 50,
      currencyCode: "USD",
      date: "2024-04-01",
      description: "Deposit",
      credit_type: "prepayment",
    });
    expect(card(runReport(db, "payments-collected", YEAR), "Total Collected")).toBe(350);
    const credit = runReport(db, "payments-collected", { ...YEAR, paymentFor: "credit" });
    expect(card(credit, "Total Collected")).toBe(50);
    expect(lines(credit).map((r) => r.cells[1])).toEqual(["Credit"]);
    const inv = runReport(db, "payments-collected", { ...YEAR, paymentFor: "invoice" });
    expect(card(inv, "Total Collected")).toBe(300);
  });

  it("lists credit refunds on their own day and filters them together with the credit they refund", async () => {
    const { db, acme } = await setup();
    // 1. Prepayment $100 on Apr 1, refunded $100 on Apr 10 (with method "Bank Transfer").
    const prepay = any(
      createTypedResource(db, "creditNotes", {
        clientSourceId: acme.sourceId,
        amount: 100,
        currencyCode: "USD",
        date: "2024-04-01",
        description: "Retainer deposit",
        credit_type: "prepayment",
      }),
    );
    await executeResourceAction(db, "creditNotes", prepay.sourceId, "refund_credit", {
      amount: "100.00",
      date: "2024-04-10",
      method: "Bank Transfer",
    });

    // Only Apr 1: +100 collected, no refund.
    const dayIn = runReport(db, "payments-collected", { start: "2024-04-01", end: "2024-04-01" });
    expect(card(dayIn, "Total Collected")).toBe(100);
    // Only Apr 10: -100 refund line.
    const dayOut = runReport(db, "payments-collected", { start: "2024-04-10", end: "2024-04-10" });
    expect(card(dayOut, "Total Collected")).toBe(-100);
    expect(card(dayOut, "Refunded")).toBe(100);
    expect(card(dayOut, "Payment Count")).toBe(0);
    expect(lines(dayOut)[0].cells[3]).toBe("Refund");
    // Full April: nets to 0, matching Cash change for April.
    const apr = runReport(db, "payments-collected", { start: "2024-04-01", end: "2024-04-30" });
    expect(card(apr, "Total Collected")).toBe(0);
    expect(card(apr, "Payment Count")).toBe(1);
    expect(card(apr, "Refunded")).toBe(100);
    // Payment For filter keeps or leaves out both together.
    expect(
      card(
        runReport(db, "payments-collected", {
          start: "2024-04-01",
          end: "2024-04-30",
          paymentFor: "credit",
        }),
        "Total Collected",
      ),
    ).toBe(0);
    expect(
      lines(
        runReport(db, "payments-collected", {
          start: "2024-04-01",
          end: "2024-04-30",
          paymentFor: "invoice",
        }),
      ),
    ).toHaveLength(0);
    // Payment Method filter keeps or leaves out both together ("Unspecified" for prepayment).
    const unspec = runReport(db, "payments-collected", {
      start: "2024-04-01",
      end: "2024-04-30",
      paymentMethod: "Unspecified",
    });
    expect(card(unspec, "Total Collected")).toBe(0);
    expect(lines(unspec)).toHaveLength(2);
    const bt = runReport(db, "payments-collected", {
      start: "2024-04-01",
      end: "2024-04-30",
      paymentMethod: "Bank Transfer",
    });
    expect(lines(bt)).toHaveLength(0);

    // 2. Invoice overpayment ($150 Check on $100 invoice -> $50 overpayment credit) refunded $50:
    // follows the invoice payment under paymentFor: "invoice" and paymentMethod: "Check".
    const inv = any(
      createTypedResource(db, "invoices", {
        clientSourceId: acme.sourceId,
        status: "sent",
        currencyCode: "USD",
        createDate: "2024-06-01",
        dueDate: "2024-06-30",
        lines: [{ name: "Work", qty: 1, unitCost: 100 }],
      }),
    );
    createTypedResource(db, "payments", {
      invoiceSourceId: inv.sourceId,
      clientSourceId: acme.sourceId,
      amount: 150,
      date: "2024-06-02",
      type: "Check",
      currencyCode: "USD",
    });
    const overCredit = db
      .select()
      .from(schema.creditNotes)
      .all()
      .find((c) => c.creditType === "overpayment")!;
    await executeResourceAction(db, "creditNotes", overCredit.sourceId, "refund_credit", {
      amount: "50.00",
      date: "2024-06-15",
      method: "Bank Transfer",
    });
    const jun = { start: "2024-06-01", end: "2024-06-30" };
    expect(card(runReport(db, "payments-collected", jun), "Total Collected")).toBe(100);
    expect(
      card(
        runReport(db, "payments-collected", { ...jun, paymentFor: "invoice" }),
        "Total Collected",
      ),
    ).toBe(100);
    expect(
      lines(runReport(db, "payments-collected", { ...jun, paymentFor: "credit" })),
    ).toHaveLength(0);
    expect(
      card(
        runReport(db, "payments-collected", { ...jun, paymentMethod: "Check" }),
        "Total Collected",
      ),
    ).toBe(100);
    expect(
      lines(runReport(db, "payments-collected", { ...jun, paymentMethod: "Bank Transfer" })),
    ).toHaveLength(0);
  });

  it("includes refunds of plain sales credit notes so Total Collected matches net cash", async () => {
    const { db, acme, invoice, pay } = await setup();
    const inv = invoice(acme.sourceId, 100);
    pay(inv, 100, "Bank Transfer", "2024-05-02");
    const cn = any(
      createTypedResource(db, "creditNotes", {
        clientSourceId: acme.sourceId,
        currencyCode: "USD",
        date: "2024-05-05",
        lines: [{ name: "Return", qty: 1, unitCost: 100 }],
      }),
    );
    await executeResourceAction(db, "creditNotes", cn.sourceId, "refund_credit", {
      amount: "100.00",
      date: "2024-05-10",
      method: "Bank Transfer",
    });
    const may = runReport(db, "payments-collected", { start: "2024-05-01", end: "2024-05-31" });
    expect(card(may, "Total Collected")).toBe(0);
    expect(card(may, "Refunded")).toBe(100);
    const mayBt = runReport(db, "payments-collected", {
      start: "2024-05-01",
      end: "2024-05-31",
      paymentMethod: "Bank Transfer",
    });
    expect(card(mayBt, "Total Collected")).toBe(0);
  });

  it("a credit applied to an invoice is listed with a *, but not totaled", async () => {
    const { db, acme, invoice } = await setup();
    createTypedResource(db, "creditNotes", {
      clientSourceId: acme.sourceId,
      amount: 40,
      currencyCode: "USD",
      date: "2024-03-02",
    });
    const inv = invoice(acme.sourceId, 40);
    await executeResourceAction(db, "invoices", inv.sourceId, "apply_credit", {});
    db.update(schema.payments)
      .set({ date: "2024-03-20" })
      .where(eq(schema.payments.invoiceSourceId, inv.sourceId))
      .run();
    const r = runReport(db, "payments-collected", YEAR);
    expect(card(r, "Total Collected")).toBe(300);
    expect(card(r, "Payment Count")).toBe(2);
    const applied = lines(r).find((x) => x.cells[3] === "Credit")!;
    expect(applied.label).toBe("2024-03-20*");
    expect(applied.cells[5]).toBe(40);
    expect(r.footnotes?.[0]).toMatch(/^\*A credit applied/);
    // Not with other income only.
    const other = runReport(db, "payments-collected", { ...YEAR, paymentFor: "other-income" });
    expect(lines(other)).toHaveLength(0);
  });

  it("Payment For Checkout Links: payments made through a checkout link", async () => {
    const { db, globex, invoice, pay } = await setup();
    const inv = invoice(globex.sourceId, 30);
    const p = pay(inv, 30, "Credit Card", "2024-05-01", {
      note: "Paid online via checkout link (Stripe ch_1)",
    });
    const links = runReport(db, "payments-collected", { ...YEAR, paymentFor: "checkout-links" });
    expect(card(links, "Total Collected")).toBe(30);
    expect(lines(links).map((r) => r.cells[1])).toEqual(["Checkout Link"]);
    // Marked on the payment (new payments) works too.
    db.update(schema.payments)
      .set({ note: "", rawJson: { checkout_link_source_id: "link1" } })
      .where(eq(schema.payments.sourceId, p.sourceId))
      .run();
    expect(
      card(
        runReport(db, "payments-collected", { ...YEAR, paymentFor: "checkout-links" }),
        "Total Collected",
      ),
    ).toBe(30);
    const inv2 = runReport(db, "payments-collected", { ...YEAR, paymentFor: "invoice" });
    expect(card(inv2, "Total Collected")).toBe(300);
  });

  it("All Currencies: each currency with its own lines and total", async () => {
    const { db, acme, invoice, pay } = await setup();
    pay(invoice(acme.sourceId, 80, "EUR"), 80, "Bank Transfer");
    const usd = runReport(db, "payments-collected", YEAR);
    expect(card(usd, "Total Collected")).toBe(300);
    const all = runReport(db, "payments-collected", { ...YEAR, allCurrencies: "1" });
    expect(all.rows.filter((r) => r.kind === "section").map((r) => r.label)).toEqual([
      "EUR",
      "USD",
    ]);
    const totals = all.rows.filter((r) => r.kind === "total");
    expect(totals.map((r) => [r.label, r.cells[5], r.pinned])).toEqual([
      ["Total Collected (EUR)", 80, true],
      ["Total Collected (USD)", 300, true],
    ]);
    expect(all.rows.find((r) => r.cells[3] === "Bank Transfer")?.currency).toBe("EUR");
    expect(
      all.summaryCards?.filter((c) => c.isMoney).map((c) => [c.label, c.value, c.currency]),
    ).toEqual([
      ["Total Collected (EUR)", 80, "EUR"],
      ["Total Collected (USD)", 300, "USD"],
    ]);
    expect(card(all, "Payment Count")).toBe(3);
  });
});

describe("Payments Collected review fixes (#997)", () => {
  it("All Currencies lists currencies only other income or a prepayment uses", async () => {
    const { db, acme } = await setup();
    createTypedResource(db, "otherIncomes", {
      sourceName: "Example Shop",
      categoryName: "Royalties",
      paymentType: "Bank Transfer",
      amount: 100,
      currencyCode: "EUR",
      date: "2024-05-01",
    });
    createTypedResource(db, "creditNotes", {
      clientSourceId: acme.sourceId,
      amount: 75,
      currencyCode: "GBP",
      date: "2024-05-02",
      credit_type: "prepayment",
    });
    const all = runReport(db, "payments-collected", { ...YEAR, allCurrencies: "1" });
    expect(all.rows.filter((r) => r.kind === "total").map((r) => [r.label, r.cells[5]])).toEqual([
      ["Total Collected (EUR)", 100],
      ["Total Collected (GBP)", 75],
      ["Total Collected (USD)", 300],
    ]);
  });

  it("a prepayment has the Unspecified payment method, so a method filter can keep it", async () => {
    const { db, acme } = await setup();
    createTypedResource(db, "creditNotes", {
      clientSourceId: acme.sourceId,
      amount: 50,
      currencyCode: "USD",
      date: "2024-04-01",
      credit_type: "prepayment",
    });
    const credit = runReport(db, "payments-collected", { ...YEAR, paymentFor: "credit" });
    expect(credit.paymentMethods?.map((m) => m.value)).toContain("Unspecified");
    const r = runReport(db, "payments-collected", {
      ...YEAR,
      paymentFor: "credit",
      paymentMethod: "Unspecified",
    });
    expect(card(r, "Total Collected")).toBe(50);
  });

  it("a payment with malformed raw JSON doesn't break the report", async () => {
    const { db } = await setup();
    db.run(sql`update payments set raw_json = 'not-json'`);
    expect(card(runReport(db, "payments-collected", YEAR), "Total Collected")).toBe(300);
  });

  it("the PDF prints each currency's rows with its own decimals", async () => {
    const { db, acme, invoice, pay } = await setup();
    pay(invoice(acme.sourceId, 12.345, "KWD"), 12.345, "Bank Transfer");
    const report = runReport(db, "payments-collected", { ...YEAR, allCurrencies: "1" });
    const bytes = await pdfWithFonts(() => generateReportPdfBuffer(db, report));
    const text = readablePdf(new Uint8Array(bytes!));
    expect(text).toContain("12.345");
    expect(text).not.toContain("12.35");
    expect(text).toContain("300.00");
  });
});

describe("Credit Balance (#969)", () => {
  it("leaves out clients Client Access hides, from the rows and the total", async () => {
    const { db, acme, globex } = await setup();
    for (const [client, amount] of [
      [acme, 110],
      [globex, 40],
    ] as const)
      createTypedResource(db, "creditNotes", {
        clientSourceId: client.sourceId,
        amount,
        currencyCode: "USD",
        date: "2024-04-01",
        credit_type: "prepayment",
      });
    const r = runReport(db, "credit-balance", YEAR, { allowClient: (id) => id === acme.sourceId });
    expect(r.rows.filter((x) => x.kind === "line").map((x) => x.label)).toEqual(["Acme Inc."]);
    expect(r.rows.some((x) => x.labelHref === `/clients/${globex.sourceId}`)).toBe(false);
    expect(r.rows.at(-1)?.cells.at(-1)).toBe(110);
  });

  it("links each client, and its footnote names prepayments", async () => {
    const { db, acme } = await setup();
    createTypedResource(db, "creditNotes", {
      clientSourceId: acme.sourceId,
      amount: 50,
      currencyCode: "USD",
      date: "2024-04-01",
      credit_type: "prepayment",
    });
    const r = runReport(db, "credit-balance", YEAR);
    const row = r.rows.find((x) => x.label === "Acme Inc.")!;
    expect(row.labelHref).toBe(`/clients/${acme.sourceId}`);
    expect(r.rows.at(-1)?.pinned).toBe(true);
    expect(r.footnotes?.[0]).toContain("prepayments");
  });
});
