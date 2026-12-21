/**
 * Profit and Loss and Revenue by Client options (#964), FreshBooks parity:
 * Break Down Totals, % of Income, change columns, Compare Totals on Revenue by Client, the Clients
 * filter and Total Outstanding, the COGS breakdown, margins and drill-down links.
 *
 *   Acme Inc.  invoice 2026-01-15: 100 (paid 40 on 2026-02-01), invoice 2026-04-10: 300
 *   Globex     invoice 2026-02-20: 200, invoice 2025-02-20: 50 (last year)
 *   Materials (COGS) 2026-01-20: 60, Freight (COGS) 2026-05-05: 20, Office 2026-03-03: 100
 *
 *   2026 accrual: income 600, COGS 80, gross profit 520, expenses 100, net profit 420
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { eq } from "drizzle-orm";
import * as schema from "../../db/schema";
import { createTestApp } from "../test-utils";
import { runReport } from "./reports";
import type { Report } from "./reports";
import { createTypedResource } from "./resources";
import { breakdownBuckets, percentOf, pickChangeColumns } from "./report-breakdown";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const YEAR = { start: "2026-01-01", end: "2026-12-31", currency: "USD" };
const any = (v: unknown) => v as Record<string, any>;

function books() {
  t = createTestApp();
  const db = t.db;
  db.insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "USD", rawJson: {} })
    .run();
  const acme = any(
    createTypedResource(db, "clients", {
      organization: "Acme Inc.",
      firstName: "Jane",
      lastName: "Doe",
      email: "jane@example.com",
    }),
  );
  const globex = any(
    createTypedResource(db, "clients", { organization: "Globex", email: "billing@example.com" }),
  );
  const invoice = (clientSourceId: string, createDate: string, unitCost: number) =>
    any(
      createTypedResource(db, "invoices", {
        clientSourceId,
        status: "sent",
        createDate,
        dueDate: createDate,
        lines: [{ name: "Work", qty: 1, unitCost }],
      }),
    );
  const a1 = invoice(acme.sourceId, "2026-01-15", 100);
  invoice(acme.sourceId, "2026-04-10", 300);
  invoice(globex.sourceId, "2026-02-20", 200);
  invoice(globex.sourceId, "2025-02-20", 50);
  createTypedResource(db, "payments", {
    invoiceSourceId: a1.sourceId,
    amount: 40,
    date: "2026-02-01",
  });
  const cat = (category: string, isCogs = false) =>
    any(createTypedResource(db, "expenseCategories", { category, isCogs }));
  const materials = cat("Materials", true);
  const freight = cat("Freight", true);
  const office = cat("Office");
  const expense = (categorySourceId: string, date: string, amount: number) =>
    createTypedResource(db, "expenses", { categorySourceId, date, amount, vendor: "Vendor" });
  expense(materials.sourceId, "2026-01-20", 60);
  expense(freight.sourceId, "2026-05-05", 20);
  expense(office.sourceId, "2026-03-03", 100);
  return { db, acme, globex };
}

const row = (r: Report, label: string) => r.rows.find((x) => x.label === label);
const keys = (r: Report) => r.columns.map((c) => c.key);

describe("Break Down Totals (#964)", () => {
  it("lays out months, quarters and years", () => {
    expect(breakdownBuckets("2026-01-01", "2026-12-31").buckets).toHaveLength(12);
    const q = breakdownBuckets("2026-01-01", "2026-12-31", "quarter").buckets!;
    expect(q.map((b) => b.label)).toEqual(["Q1 2026", "Q2 2026", "Q3 2026", "Q4 2026"]);
    expect(q[1]).toMatchObject({ start: "2026-04-01", end: "2026-06-30" });
    const y = breakdownBuckets("2024-01-01", "2026-12-31", "year").buckets!;
    expect(y.map((b) => b.label)).toEqual(["2024", "2025", "2026"]);
    // A fiscal year from July names its span.
    const fy = breakdownBuckets("2025-07-01", "2026-06-30", "quarter").buckets!;
    expect(fy.map((b) => b.label)).toEqual(["Q3 2025", "Q4 2025", "Q1 2026", "Q2 2026"]);
    expect(
      breakdownBuckets("2025-07-01", "2027-06-30", "year").buckets!.map((b) => b.label),
    ).toEqual(["Jul 25–Jun 26", "Jul 26–Jun 27"]);
    // Two years by month: 24 columns, labelled with the year.
    const m = breakdownBuckets("2025-01-01", "2026-12-31", "month").buckets!;
    expect(m).toHaveLength(24);
    expect(m[0].label).toBe("Jan 25");
    expect(breakdownBuckets("2026-01-01", "2026-12-31", "total").buckets).toBeNull();
    // A part quarter is named by its month.
    expect(
      breakdownBuckets("2026-01-01", "2026-04-30", "quarter").buckets!.map((b) => b.label),
    ).toEqual(["Q1 2026", "Apr 2026"]);
    expect(breakdownBuckets("1900-01-01", "2026-12-31", "month")).toEqual({
      buckets: null,
      tooLong: true,
    });
  });

  it("breaks Profit and Loss down by quarter, with the same totals", () => {
    const { db } = books();
    const pl = runReport(db, "profit-loss", { ...YEAR, groupBy: "quarter" });
    expect(keys(pl)).toEqual([
      "label",
      "quarter:2026-01",
      "quarter:2026-04",
      "quarter:2026-07",
      "quarter:2026-10",
      "total",
    ]);
    expect(row(pl, "Total Income")?.cells).toEqual([300, 300, 0, 0, 600]);
    expect(row(pl, "Cost of Goods Sold")?.cells).toEqual([60, 20, 0, 0, 80]);
    expect(row(pl, "Net Profit (USD)")?.cells).toEqual([140, 280, 0, 0, 420]);
    const totals = runReport(db, "profit-loss", { ...YEAR, groupBy: "total" });
    expect(keys(totals)).toEqual(["label", "total"]);
    expect(row(totals, "Net Profit (USD)")?.cells).toEqual([420]);
  });

  it("breaks Revenue by Client down by year over two years", () => {
    const { db } = books();
    const r = runReport(db, "revenue-by-client", {
      start: "2025-01-01",
      end: "2026-12-31",
      currency: "USD",
      groupBy: "year",
    });
    expect(r.columns.map((c) => c.label)).toEqual(["Client", "2025", "2026", "Total"]);
    expect(row(r, "Globex")?.cells).toEqual([50, 200, 250]);
    expect(row(r, "Total Revenue (USD)")?.cells).toEqual([50, 600, 650]);
  });

  it("says when a period is too long to break down", () => {
    const { db } = books();
    const pl = runReport(db, "profit-loss", {
      start: "1900-01-01",
      end: "2026-12-31",
      groupBy: "month",
    });
    expect(keys(pl)).toEqual(["label", "total"]);
    expect(pl.footnotes?.join(" ")).toContain("too long to break down by month");
  });
});

describe("Profit and Loss (#964)", () => {
  it("breaks Cost of Goods Sold down by category, and shows margins to a tenth", () => {
    const { db } = books();
    const pl = runReport(db, "profit-loss", { ...YEAR, groupBy: "total" });
    const i = pl.rows.findIndex((r) => r.label === "Cost of Goods Sold");
    expect(pl.rows.slice(i + 1, i + 3).map((r) => [r.label, r.cells, r.indentLevel])).toEqual([
      ["Freight", [20], 2],
      ["Materials", [60], 2],
    ]);
    // 520 / 600 and 420 / 600.
    expect(row(pl, "Gross Margin")?.cells).toEqual(["86.7%"]);
    expect(row(pl, "Net Profit Margin")?.cells).toEqual(["70%"]);
    // No income, no margin.
    const empty = runReport(db, "profit-loss", { start: "2030-01-01", end: "2030-12-31" });
    expect(row(empty, "Gross Margin")?.cells.at(-1)).toBe("—");
  });

  it("links Invoice and Payments to the period's records, each column to its own dates", () => {
    const { db } = books();
    const accrual = runReport(db, "profit-loss", YEAR);
    // Invoice Details counts what P&L does: no drafts, archived invoices kept.
    expect(row(accrual, "Invoice")?.href).toBe(
      "/reports/invoice-details?start=2026-01-01&end=2026-12-31&currency=USD",
    );
    const cash = runReport(db, "profit-loss", { ...YEAR, method: "cash", groupBy: "quarter" });
    const payments = row(cash, "Payments")!;
    expect(payments.href).toBe(
      "/reports/payments-collected?start=2026-01-01&end=2026-12-31&currency=USD",
    );
    expect(payments.cellHrefs?.[1]).toBe(
      "/reports/payments-collected?start=2026-04-01&end=2026-06-30&currency=USD",
    );
    expect(payments.cellHrefs?.at(-1)).toBe(payments.href);
    // Compared: each period's figure opens that period; the change columns open nothing.
    const compared = runReport(db, "profit-loss", { ...YEAR, compare: "previous-year" });
    expect(row(compared, "Invoice")?.cellHrefs).toEqual([
      "/reports/invoice-details?start=2026-01-01&end=2026-12-31&currency=USD",
      "/reports/invoice-details?start=2025-01-01&end=2025-12-31&currency=USD",
      null,
      null,
    ]);
  });

  it("shows COGS subcategories, and a lone Cost of Goods Sold parent's children", () => {
    const { db } = books();
    const cogs = any(
      createTypedResource(db, "expenseCategories", {
        category: "Cost of Goods Sold",
        isCogs: true,
      }),
    );
    const parts = any(
      createTypedResource(db, "expenseCategories", {
        category: "Parts",
        isCogs: true,
        parentSourceId: cogs.sourceId,
      }),
    );
    createTypedResource(db, "expenses", {
      categorySourceId: parts.sourceId,
      date: "2026-06-01",
      amount: 15,
      vendor: "Vendor",
    });
    const pl = runReport(db, "profit-loss", { ...YEAR, groupBy: "total" });
    const i = pl.rows.findIndex((r) => r.label === "Cost of Goods Sold");
    expect(pl.rows.slice(i + 1, i + 5).map((r) => [r.label, r.cells])).toEqual([
      ["Cost of Goods Sold", [15]],
      ["Cost of Goods Sold › Parts", [15]],
      ["Freight", [20]],
      ["Materials", [60]],
    ]);
    // Only that parent: its subcategories alone.
    const alone = runReport(db, "profit-loss", {
      start: "2026-06-01",
      end: "2026-06-30",
      groupBy: "total",
    });
    const j = alone.rows.findIndex((r) => r.label === "Cost of Goods Sold");
    expect(alone.rows[j + 1]).toMatchObject({ label: "Parts", cells: [15], indentLevel: 2 });
    expect(alone.rows[j + 2].label).toBe("Gross Profit");
  });

  it("adds % of Income, and keeps only the change columns asked for", () => {
    const { db } = books();
    const pl = runReport(db, "profit-loss", { ...YEAR, groupBy: "total", percentOfIncome: "show" });
    expect(pl.columns.at(-1)).toMatchObject({ key: "percentOfIncome", label: "% of Income" });
    expect(row(pl, "Total Income")?.cells).toEqual([600, "100%"]);
    expect(row(pl, "Total Expenses")?.cells).toEqual([100, "16.7%"]);
    expect(row(pl, "Gross Margin")?.cells).toEqual(["86.7%", ""]);

    const compared = runReport(db, "profit-loss", {
      ...YEAR,
      compare: "previous-year",
      changes: "percent",
      percentOfIncome: "show",
    });
    expect(keys(compared)).toEqual([
      "label",
      "current",
      "previous",
      "changePercent",
      "percentOfIncome",
    ]);
    // 600 this year, 50 last year: +1,100%; 600 of 600 income.
    expect(row(compared, "Total Income")?.cells).toEqual([600, 50, "+1100%", "100%"]);
    const none = runReport(db, "profit-loss", {
      ...YEAR,
      compare: "previous-year",
      changes: "none",
    });
    expect(keys(none)).toEqual(["label", "current", "previous"]);
  });
});

describe("Revenue by Client (#964)", () => {
  it("compares totals with the previous year", () => {
    const { db } = books();
    const r = runReport(db, "revenue-by-client", { ...YEAR, compare: "previous-year" });
    expect(keys(r)).toEqual(["label", "current", "previous", "change", "changePercent"]);
    expect(r.columns[0].label).toBe("Client");
    expect(row(r, "Globex")?.cells).toEqual([200, 50, 150, "+300%"]);
    expect(r.summaryCards?.find((c) => c.label === "Total Revenue Change")?.value).toBe(550);
  });

  it("filters to the chosen clients, within what the member may see", () => {
    const { db, acme, globex } = books();
    const r = runReport(db, "revenue-by-client", { ...YEAR, clients: acme.sourceId });
    expect(r.rows.map((x) => x.label)).toEqual(["Acme Inc.", "Total Revenue (USD)"]);
    expect(row(r, "Total Revenue (USD)")?.cells.at(-1)).toBe(400);
    // A member who can't see Acme can't filter to it.
    const hidden = runReport(
      db,
      "revenue-by-client",
      { ...YEAR, clients: `${acme.sourceId},${globex.sourceId}` },
      { allowClient: (id) => id === globex.sourceId },
    );
    expect(hidden.rows.map((x) => x.label)).toEqual(["Globex", "Total Revenue (USD)"]);
  });

  it("shows Total Outstanding on the period's invoices", () => {
    const { db } = books();
    const r = runReport(db, "revenue-by-client", {
      ...YEAR,
      revenueType: "outstanding",
      groupBy: "total",
    });
    // Acme: 60 left on the first invoice + 300; Globex: 200.
    expect(row(r, "Acme Inc.")?.cells).toEqual([360]);
    expect(row(r, "Globex")?.cells).toEqual([200]);
    expect(row(r, "Total Outstanding (USD)")?.cells).toEqual([560]);
    expect(r.subtitle).toBe("Total Outstanding (USD)");
  });

  it("links each client name to the client and amounts to Invoice Details, and shows primary contact", () => {
    const { db, acme, globex } = books();
    const r = runReport(db, "revenue-by-client", YEAR);
    expect(row(r, "Acme Inc.")).toMatchObject({
      labelHref: `/clients/${acme.sourceId}`,
      href: `/reports/invoice-details?clients=${acme.sourceId}&start=2026-01-01&end=2026-12-31&currency=USD`,
      sublabel: "Jane Doe",
      clickable: true,
    });
    expect(row(r, "Globex")).toMatchObject({
      labelHref: `/clients/${globex.sourceId}`,
      href: `/reports/invoice-details?clients=${globex.sourceId}&start=2026-01-01&end=2026-12-31&currency=USD`,
      sublabel: "billing@example.com",
    });
  });

  it("keeps two clients with the same name apart when comparing", () => {
    const { db, globex } = books();
    const twin = any(createTypedResource(db, "clients", { organization: "Globex" }));
    createTypedResource(db, "invoices", {
      clientSourceId: twin.sourceId,
      status: "sent",
      createDate: "2026-03-01",
      lines: [{ name: "Work", qty: 1, unitCost: 70 }],
    });
    const r = runReport(db, "revenue-by-client", { ...YEAR, compare: "previous-year" });
    const globexes = r.rows.filter((x) => x.label === "Globex");
    expect(globexes.map((x) => [x.cells[0], x.cells[1], x.labelHref])).toEqual([
      [200, 50, `/clients/${globex.sourceId}`],
      [70, 0, `/clients/${twin.sourceId}`],
    ]);
  });

  it("drops the empty-period notice when the other period has clients", () => {
    const { db } = books();
    for (const extra of [{}, { revenueType: "outstanding" }]) {
      const r = runReport(db, "revenue-by-client", {
        start: "2027-01-01",
        end: "2027-12-31",
        currency: "USD",
        compare: "previous-year",
        ...extra,
      });
      expect(r.rows.some((x) => x.pinned)).toBe(false);
      expect(r.rows.map((x) => x.label)).toContain("Acme Inc.");
    }
  });

  it("leaves invoices that are drafts by any status out of Total Outstanding", () => {
    const { db, acme } = books();
    const draft = any(
      createTypedResource(db, "invoices", {
        clientSourceId: acme.sourceId,
        status: "sent",
        createDate: "2026-07-01",
        lines: [{ name: "Work", qty: 1, unitCost: 120 }],
      }),
    );
    db.update(schema.invoices)
      .set({ v3Status: "draft" })
      .where(eq(schema.invoices.sourceId, draft.sourceId))
      .run();
    const r = runReport(db, "revenue-by-client", {
      ...YEAR,
      revenueType: "outstanding",
      groupBy: "total",
    });
    expect(row(r, "Acme Inc.")?.cells).toEqual([360]);
  });

  it("adds % of Income as each client's share", () => {
    const { db } = books();
    const r = runReport(db, "revenue-by-client", {
      ...YEAR,
      groupBy: "total",
      percentOfIncome: "show",
    });
    expect(row(r, "Acme Inc.")?.cells).toEqual([400, "66.7%"]);
    expect(row(r, "Total Revenue (USD)")?.cells).toEqual([600, "100%"]);
  });
});

describe("report-breakdown helpers", () => {
  it("percentOf rounds to a tenth and has no share of nothing", () => {
    expect(percentOf(1, 3)).toBe("33.3%");
    expect(percentOf(-50, 200)).toBe("-25%");
    expect(percentOf(5, 0)).toBe("—");
  });

  it("pickChangeColumns drops cells with their columns", () => {
    const columns = [
      { key: "label", label: "" },
      { key: "current", label: "A" },
      { key: "previous", label: "B" },
      { key: "change", label: "Change" },
      { key: "changePercent", label: "% Change" },
    ];
    const rows = [{ label: "x", cells: [3, 1, 2, "+200%"] }];
    expect(pickChangeColumns(columns, rows, "amount").rows[0].cells).toEqual([3, 1, 2]);
    expect(pickChangeColumns(columns, rows, undefined).rows[0].cells).toHaveLength(4);
  });
});

describe("P&L and Revenue by Client parity (#1003)", () => {
  it("groups P&L by transaction type with exact parity to By Account", () => {
    const { db, acme } = books();
    // Add credit note, other income, bill, COGS bill, manual journal entry, and rebilled expense.
    const travel = any(createTypedResource(db, "expenseCategories", { category: "Travel" }));
    const rebilled = any(
      createTypedResource(db, "expenses", {
        categorySourceId: travel.sourceId,
        clientSourceId: acme.sourceId,
        date: "2026-03-10",
        amount: 45,
        vendor: "Airline",
        billable: true,
      }),
    );
    createTypedResource(db, "invoices", {
      clientSourceId: acme.sourceId,
      status: "sent",
      createDate: "2026-03-15",
      dueDate: "2026-03-15",
      lines: [
        { name: "Consulting", qty: 1, unitCost: 250 },
        { name: "Rebilled Flight", qty: 1, unitCost: 45, expenseSourceId: rebilled.sourceId },
      ],
    });
    createTypedResource(db, "creditNotes", {
      clientSourceId: acme.sourceId,
      createDate: "2026-06-01",
      creditType: "goodwill",
      lines: [{ name: "Credit", qty: 1, unitCost: 30 }],
    });
    createTypedResource(db, "otherIncomes", {
      date: "2026-07-01",
      amount: 75,
      categoryName: "Interest",
      source: "Bank",
    });
    const vendor = any(createTypedResource(db, "billVendors", { name: "Supplier Co" }));
    const materialsCat = db
      .select()
      .from(schema.expenseCategories)
      .all()
      .find((c) => c.category === "Materials")!;
    createTypedResource(db, "bills", {
      vendor: vendor.sourceId,
      issueDate: "2026-08-01",
      dueDate: "2026-08-31",
      lines: [
        { description: "Raw stock", categorySourceId: materialsCat.sourceId, amount: 40 },
        { description: "Hosting", categorySourceId: travel.sourceId, amount: 90 },
      ],
    });
    const incomeAcct = any(
      createTypedResource(db, "journalEntryAccounts", {
        accountName: "Miscellaneous Revenue",
        accountNumber: "4900",
        accountType: "income",
      }),
    );
    const expAcct = any(
      createTypedResource(db, "journalEntryAccounts", {
        accountName: "Bank Fees",
        accountNumber: "6900",
        accountType: "expense",
      }),
    );
    const cashAcct = any(
      createTypedResource(db, "journalEntryAccounts", {
        accountName: "Operating Cash",
        accountNumber: "1010",
        accountType: "asset",
      }),
    );
    createTypedResource(db, "manualJournalEntries", {
      userEnteredDate: "2026-09-01",
      name: "Adjustments",
      currencyCode: "USD",
      lines: [
        { accountSourceId: cashAcct.sourceId, debit: 50, credit: 0 },
        { accountSourceId: incomeAcct.sourceId, debit: 0, credit: 50 },
        { accountSourceId: expAcct.sourceId, debit: 25, credit: 0 },
        { accountSourceId: cashAcct.sourceId, debit: 0, credit: 25 },
      ],
    });

    const byAcct = runReport(db, "profit-loss", { ...YEAR, groupBy: "quarter" });
    const byTx = runReport(db, "profit-loss", {
      ...YEAR,
      groupBy: "quarter",
      breakdown: "transactionType",
    });

    // Every headline total and margin must match By Account 100% across every quarter and total.
    for (const label of [
      "Total Income",
      "Cost of Goods Sold",
      "Gross Profit",
      "Gross Margin",
      "Total Expenses",
      "Net Profit (USD)",
      "Net Profit Margin",
    ]) {
      expect(row(byTx, label)?.cells).toEqual(row(byAcct, label)?.cells);
    }

    // Income lines grouped by source document type:
    // Invoices: 600 + 250 = 850, Billed Expenses: 45, Credit Notes: -30, Other Income: 75, Journal Entries: 50 => 990
    expect(row(byTx, "Invoices")?.cells.at(-1)).toBe(850);
    expect(row(byTx, "Billed Expenses")?.cells.at(-1)).toBe(45);
    expect(row(byTx, "Credit Notes")?.cells.at(-1)).toBe(-30);
    expect(row(byTx, "Other Income")?.cells.at(-1)).toBe(75);
    const incomeJournal = byTx.rows.find(
      (r) => r.label === "Journal Entries" && r.parentKey === "income",
    );
    expect(incomeJournal?.cells.at(-1)).toBe(50);
    expect(row(byTx, "Total Income")?.cells.at(-1)).toBe(990);

    // COGS grouped by source document type: Expenses 80 + Bills 40 = 120
    const cogsExp = byTx.rows.find((r) => r.label === "Expenses" && r.parentKey === "cogs");
    const cogsBills = byTx.rows.find((r) => r.label === "Bills" && r.parentKey === "cogs");
    expect(cogsExp?.cells.at(-1)).toBe(80);
    expect(cogsBills?.cells.at(-1)).toBe(40);
    expect(row(byTx, "Cost of Goods Sold")?.cells.at(-1)).toBe(120);

    // Operating Expenses grouped by source document type: Expenses (100 + 45) + Bills 90 + Journal Entries 25 = 260
    const opExp = byTx.rows.find((r) => r.label === "Expenses" && r.parentKey === "expenses");
    const opBills = byTx.rows.find((r) => r.label === "Bills" && r.parentKey === "expenses");
    const opJournal = byTx.rows.find(
      (r) => r.label === "Journal Entries" && r.parentKey === "expenses",
    );
    expect(opExp?.cells.at(-1)).toBe(145);
    expect(opBills?.cells.at(-1)).toBe(90);
    expect(opJournal?.cells.at(-1)).toBe(25);
    expect(row(byTx, "Total Expenses")?.cells.at(-1)).toBe(260);

    // And comparing periods keeps Income Journal Entries and Expense Journal Entries distinct!
    const comparedTx = runReport(db, "profit-loss", {
      ...YEAR,
      breakdown: "transactionType",
      compare: "previous-year",
    });
    const comparedJournals = comparedTx.rows.filter((r) => r.label === "Journal Entries");
    expect(comparedJournals).toHaveLength(2);
    expect(comparedJournals[0].cells[0]).toBe(50);
    expect(comparedJournals[1].cells[0]).toBe(25);
  });

  it("splits Billed Expenses under Sales in P&L without double-counting Total Income (accrual & cash)", () => {
    const { db, acme } = books();
    // Without rebilled expenses, the Billed Expenses row is omitted.
    const plain = runReport(db, "profit-loss", { ...YEAR, groupBy: "total" });
    expect(row(plain, "Billed Expenses")).toBeUndefined();
    expect(row(plain, "Invoice")?.cells).toEqual([600]);
    expect(row(plain, "Sales")?.cells).toEqual([600]);

    // Create a billable expense and rebill it alongside regular services on a discounted invoice.
    const office = db
      .select()
      .from(schema.expenseCategories)
      .all()
      .find((c) => c.category === "Office")!;
    const exp = any(
      createTypedResource(db, "expenses", {
        categorySourceId: office.sourceId,
        clientSourceId: acme.sourceId,
        date: "2026-04-01",
        amount: 100,
        vendor: "Courier",
        billable: true,
      }),
    );
    const inv = any(
      createTypedResource(db, "invoices", {
        clientSourceId: acme.sourceId,
        status: "sent",
        createDate: "2026-04-15",
        dueDate: "2026-04-15",
        discountValue: 10, // 10% invoice discount: 200 -> 180 regular, 100 -> 90 billed expenses
        lines: [
          { name: "Services", qty: 1, unitCost: 200 },
          { name: "Courier Rebill", qty: 1, unitCost: 100, expenseSourceId: exp.sourceId },
        ],
      }),
    );

    const accrual = runReport(db, "profit-loss", { ...YEAR, groupBy: "total" });
    expect(row(accrual, "Invoice")?.cells).toEqual([780]); // 600 + 180
    expect(row(accrual, "Billed Expenses")?.cells).toEqual([90]); // 100 - 10% discount
    expect(row(accrual, "Sales")?.cells).toEqual([870]); // 780 + 90 (exact, no double-counting)
    expect(row(accrual, "Total Income")?.cells).toEqual([870]);

    // Net Profit must equal Balance Sheet Current Year Earnings!
    const bs = runReport(db, "balance-sheet", { asOf: "2026-12-31", currency: "USD" });
    const cye = row(bs, "Current Year Earnings")?.cells.at(-1);
    expect(row(accrual, "Net Profit (USD)")?.cells.at(-1)).toBe(cye);

    // Cash basis: partial payment (50% = 135) splits proportionally into 90 Payments + 45 Billed Expenses.
    createTypedResource(db, "payments", {
      invoiceSourceId: inv.sourceId,
      amount: 135,
      date: "2026-05-01",
    });
    const cash = runReport(db, "profit-loss", { ...YEAR, method: "cash", groupBy: "total" });
    // Existing payment on a1 was 40; plus 90 regular from inv = 130; billed expenses = 45; Sales = 175.
    expect(row(cash, "Payments")?.cells).toEqual([130]);
    expect(row(cash, "Billed Expenses")?.cells).toEqual([45]);
    expect(row(cash, "Sales")?.cells).toEqual([175]);
    expect(row(cash, "Total Income")?.cells).toEqual([175]);
  });

  it("keeps side-by-side period columns when comparing with an explicit groupBy on P&L and Revenue by Client", () => {
    const { db } = books();
    // P&L with groupBy=quarter + compare=previous-year (+ % of Income)
    const plQ = runReport(db, "profit-loss", {
      ...YEAR,
      groupBy: "quarter",
      compare: "previous-year",
      percentOfIncome: "show",
    });
    expect(plQ.columns.map((c) => c.label)).toEqual([
      "",
      "Q1 2026",
      "Q1 2025",
      "Q2 2026",
      "Q2 2025",
      "Q3 2026",
      "Q3 2025",
      "Q4 2026",
      "Q4 2025",
      expect.stringContaining("2026"),
      expect.stringContaining("2025"),
      "Change",
      "% Change",
      "% of Income",
    ]);
    // 2026 Q1=300, Q2=300, Q3=0, Q4=0 (Total 600); 2025 Q1=50, Q2=0, Q3=0, Q4=0 (Total 50)
    expect(row(plQ, "Total Income")?.cells).toEqual([
      300,
      50,
      300,
      0,
      0,
      0,
      0,
      0,
      600,
      50,
      550,
      "+1100%",
      "100%",
    ]);
    // % of Income for Total Expenses (100 / 600 = 16.7%) uses current Total (cell index 8), not Q1!
    expect(row(plQ, "Total Expenses")?.cells.at(-1)).toBe("16.7%");
    // Invoice row preserves per-bucket cellHrefs for BOTH current and prior quarters!
    const invRow = row(plQ, "Invoice")!;
    expect(invRow.cellHrefs?.[0]).toBe(
      "/reports/invoice-details?start=2026-01-01&end=2026-03-31&currency=USD",
    );
    expect(invRow.cellHrefs?.[1]).toBe(
      "/reports/invoice-details?start=2025-01-01&end=2025-03-31&currency=USD",
    );
    expect(invRow.cellHrefs?.[8]).toBe(
      "/reports/invoice-details?start=2026-01-01&end=2026-12-31&currency=USD",
    );
    expect(invRow.cellHrefs?.[9]).toBe(
      "/reports/invoice-details?start=2025-01-01&end=2025-12-31&currency=USD",
    );
    expect(invRow.cellHrefs?.[10]).toBeNull();
    expect(invRow.cellHrefs?.[11]).toBeNull();

    // Revenue by Client with groupBy=quarter + compare=previous-year + changes=amount
    const revQ = runReport(db, "revenue-by-client", {
      ...YEAR,
      groupBy: "quarter",
      compare: "previous-year",
      changes: "amount",
    });
    expect(revQ.columns.map((c) => c.label)).toEqual([
      "Client",
      "Q1 2026",
      "Q1 2025",
      "Q2 2026",
      "Q2 2025",
      "Q3 2026",
      "Q3 2025",
      "Q4 2026",
      "Q4 2025",
      expect.stringContaining("2026"),
      expect.stringContaining("2025"),
      "Change",
    ]);
    expect(row(revQ, "Globex")?.cells).toEqual([200, 50, 0, 0, 0, 0, 0, 0, 200, 50, 150]);
    expect(row(revQ, "Total Revenue (USD)")?.cells).toEqual([
      300, 50, 300, 0, 0, 0, 0, 0, 600, 50, 550,
    ]);

    // Monthly comparison disambiguates same-month labels ("Jan 26" vs "Jan 25").
    const plM = runReport(db, "profit-loss", {
      start: "2026-01-01",
      end: "2026-03-31",
      currency: "USD",
      groupBy: "month",
      compare: "previous-year",
    });
    expect(plM.columns.slice(1, 7).map((c) => c.label)).toEqual([
      "Jan 26",
      "Jan 25",
      "Feb 26",
      "Feb 25",
      "Mar 26",
      "Mar 25",
    ]);
  });

  it("emits Revenue by Client drill-down URLs for accrual, cash, quarterly and compared views", () => {
    const { db, acme, globex } = books();

    // Accrual quarterly: each bucket links to invoice-details with that quarter's start/end.
    const accrualQ = runReport(db, "revenue-by-client", { ...YEAR, groupBy: "quarter" });
    const acmeAccrual = row(accrualQ, "Acme Inc.")!;
    expect(acmeAccrual.labelHref).toBe(`/clients/${acme.sourceId}`);
    expect(acmeAccrual.cellHrefs).toEqual([
      `/reports/invoice-details?clients=${acme.sourceId}&start=2026-01-01&end=2026-03-31&currency=USD`,
      `/reports/invoice-details?clients=${acme.sourceId}&start=2026-04-01&end=2026-06-30&currency=USD`,
      `/reports/invoice-details?clients=${acme.sourceId}&start=2026-07-01&end=2026-09-30&currency=USD`,
      `/reports/invoice-details?clients=${acme.sourceId}&start=2026-10-01&end=2026-12-31&currency=USD`,
      `/reports/invoice-details?clients=${acme.sourceId}&start=2026-01-01&end=2026-12-31&currency=USD`,
    ]);

    // Cash quarterly: each bucket links to payments-collected with that quarter's start/end.
    const cashQ = runReport(db, "revenue-by-client", {
      ...YEAR,
      method: "cash",
      groupBy: "quarter",
    });
    const acmeCash = row(cashQ, "Acme Inc.")!;
    expect(acmeCash.labelHref).toBe(`/clients/${acme.sourceId}`);
    expect(acmeCash.href).toBe(
      `/reports/payments-collected?clients=${acme.sourceId}&start=2026-01-01&end=2026-12-31&currency=USD`,
    );
    expect(acmeCash.cellHrefs?.[0]).toBe(
      `/reports/payments-collected?clients=${acme.sourceId}&start=2026-01-01&end=2026-03-31&currency=USD`,
    );

    // Compared totals: current & previous period cells link to their respective period dates.
    const compared = runReport(db, "revenue-by-client", { ...YEAR, compare: "previous-year" });
    const globexCompared = row(compared, "Globex")!;
    expect(globexCompared.labelHref).toBe(`/clients/${globex.sourceId}`);
    expect(globexCompared.cellHrefs).toEqual([
      `/reports/invoice-details?clients=${globex.sourceId}&start=2026-01-01&end=2026-12-31&currency=USD`,
      `/reports/invoice-details?clients=${globex.sourceId}&start=2025-01-01&end=2025-12-31&currency=USD`,
      null,
      null,
    ]);
  });

  it("emits collapsible section and parent category hierarchy metadata on P&L rows", () => {
    const { db } = books();
    const office = db
      .select()
      .from(schema.expenseCategories)
      .all()
      .find((c) => c.category === "Office")!;
    const supplies = any(
      createTypedResource(db, "expenseCategories", {
        category: "Paper",
        parentSourceId: office.sourceId,
      }),
    );
    createTypedResource(db, "expenses", {
      categorySourceId: supplies.sourceId,
      date: "2026-04-02",
      amount: 12,
      vendor: "Stationery",
    });
    const pl = runReport(db, "profit-loss", { ...YEAR, groupBy: "total" });
    expect(row(pl, "Income (Billed)*")?.rowKey).toBe("income");
    expect(row(pl, "Sales")).toMatchObject({ rowKey: "income:sales", parentKey: "income" });
    expect(row(pl, "Invoice")?.parentKey).toBe("income:sales");
    expect(row(pl, "Total Income")?.parentKey).toBeUndefined();
    expect(row(pl, "Cost of Goods Sold")?.rowKey).toBe("cogs");
    expect(row(pl, "Materials")?.parentKey).toBe("cogs");
    expect(row(pl, "Less Expenses")?.rowKey).toBe("expenses");
    expect(row(pl, "Office")).toMatchObject({ rowKey: "expenses:Office", parentKey: "expenses" });
    expect(row(pl, "Paper")?.parentKey).toBe("expenses:Office");
    expect(row(pl, "Total Expenses")?.parentKey).toBeUndefined();
  });
});
