/**
 * Three-decimal currencies (#460): the places #481 and #491 left that still cut KWD to cents. Bank
 * accounts and transactions, bill totals and bill payments, the dashboard, Profit and Loss
 * comparisons, project expense billing, agreements and a bill's audit trail all keep the fils.
 * Fictional data only.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { expenseBilledAmount } from "../../shared/project-expenses";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { readablePdf } from "../pdf-test-text";
import { generateInvoicePdfBuffer, renderInvoicePdfHtml } from "../services/pdf-service";
import { mergeComparisonRows } from "./report-compare";
import { runReport } from "./reports";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function kwdApp() {
  t = createTestApp();
  expect(
    (
      await t.request("POST", "/api/setup", {
        business: { ...TEST_BUSINESS, country: "KW", currency: "KWD" },
        owner: TEST_OWNER,
      })
    ).status,
  ).toBe(200);
  return t;
}

describe("three-decimal currencies keep their fils (#460)", () => {
  it("saves a bank account's balance and its transactions to the fils", async () => {
    const app = await kwdApp();
    const acct = await app.request("POST", "/api/resources/bankConnections", {
      institutionName: "Example Bank",
      currencyCode: "KWD",
      balance: "1234.567",
    });
    expect(acct.status, JSON.stringify(acct.json)).toBeLessThan(300);
    expect(acct.json.data.balance).toBe("1234.567");
    const tx = await app.request("POST", "/api/resources/bankTransactions", {
      bankConnectionSourceId: acct.json.data.sourceId,
      date: "2026-03-01",
      merchant: "Paper Co",
      amount: "-3.335",
    });
    expect(tx.status, JSON.stringify(tx.json)).toBeLessThan(300);
    expect(tx.json.data.amount).toBe("-3.335");
    const edited = await app.request(
      "PUT",
      `/api/resources/bankTransactions/${tx.json.data.sourceId}`,
      { amount: "-3.336" },
    );
    expect(edited.status, JSON.stringify(edited.json)).toBeLessThan(300);
    expect(
      app.db.select().from(schema.bankTransactions).get()?.amount,
      JSON.stringify(edited.json),
    ).toBe("-3.336");
  });

  it("totals open bills in thousandths, so a KWD bill owes 2.225, not 2.23", async () => {
    const app = await kwdApp();
    const bill = await app.request("POST", "/api/resources/bills", {
      billNumber: "B-1",
      issueDate: "2026-03-01",
      dueDate: "2026-03-02",
      currencyCode: "KWD",
      lines: [{ description: "Supplies", amount: "2.225" }],
    });
    expect(bill.status, JSON.stringify(bill.json)).toBeLessThan(300);
    const page = (await app.request("GET", "/api/bills/list?limit=5")).json.data;
    expect(page.totals.outstanding).toEqual({ KWD: 2225 });
    expect(page.totals.overdue).toEqual({ KWD: 2225 });
    // A part-payment of 1.001 leaves 1.224.
    const paid = await app.request("POST", "/api/resources/billPayments", {
      billSourceId: bill.json.data.sourceId,
      amount: "1.001",
      currencyCode: "KWD",
      date: "2026-03-05",
      type: "Check",
    });
    expect(paid.status, JSON.stringify(paid.json)).toBeLessThan(300);
    const after = (await app.request("GET", "/api/bills/list?limit=5")).json.data;
    expect(after.totals.outstanding).toEqual({ KWD: 1224 });
  });

  it("shows the dashboard's draft, paid and invoiced totals to the fils", async () => {
    const app = await kwdApp();
    const client = (
      await app.request("POST", "/api/resources/clients", {
        organization: "Acme Inc.",
        email: "jane@example.com",
        currencyCode: "KWD",
      })
    ).json.data;
    const invoice = (unitCost: string, status: string) =>
      app.request("POST", "/api/resources/invoices", {
        clientSourceId: client.sourceId,
        currencyCode: "KWD",
        status,
        createDate: "2026-03-01",
        dueDate: "2026-03-31",
        lines: [{ name: "Work", qty: 1, unitCost }],
      });
    expect((await invoice("1.005", "draft")).status).toBeLessThan(300);
    const sent = (await invoice("2.335", "sent")).json.data;
    await app.request("POST", "/api/resources/payments", {
      invoiceSourceId: sent.sourceId,
      amount: "1.115",
      date: "2026-03-10",
      type: "Check",
      currencyCode: "KWD",
    });
    const dash = (await app.request("GET", "/api/dashboard?year=2026&currency=KWD")).json;
    const kwd = (dash.data ?? dash).byCurrency?.KWD ?? (dash.data ?? dash).totals?.KWD;
    expect(kwd, JSON.stringify(kwd)).toMatchObject({
      draft: 1.005,
      paid: 1.115,
      invoicedTotal: 2.335,
    });
  });

  it("keeps balances under 0.005 in the books, so they still balance", async () => {
    const app = await kwdApp();
    const add = async (resource: string, body: Record<string, unknown>) => {
      const res = await app.request("POST", `/api/resources/${resource}`, {
        currencyCode: "KWD",
        ...body,
      });
      expect(res.status, JSON.stringify(res.json)).toBeLessThan(300);
      return String(res.json.data.sourceId);
    };
    // 0.002 left on an invoice, 0.003 left on a bill, and 0.004 put in by the owner.
    const client = await add("clients", { organization: "Acme Inc." });
    const invoice = await add("invoices", {
      clientSourceId: client,
      status: "sent",
      createDate: "2026-03-01",
      dueDate: "2026-03-31",
      lines: [{ name: "Work", qty: 1, unitCost: "10.002" }],
    });
    await add("payments", { invoiceSourceId: invoice, amount: "10.000", date: "2026-03-10" });
    const bill = await add("bills", {
      issueDate: "2026-03-01",
      dueDate: "2026-03-31",
      lines: [{ description: "Supplies", amount: "2.003" }],
    });
    await add("billPayments", { billSourceId: bill, amount: "2.000", date: "2026-03-10" });
    const accounts = (await app.request("GET", "/api/resources/journalEntryAccounts")).json
      .data as Array<{ sourceId: string; accountName: string }>;
    const account = (name: string) => accounts.find((a) => a.accountName === name)!.sourceId;
    await add("manualJournalEntries", {
      name: "Owner investment",
      userEnteredDate: "2026-03-14",
      lines: [
        { accountSourceId: account("Cash"), debit: "0.004" },
        { accountSourceId: account("Owner's Equity"), credit: "0.004" },
      ],
    });

    const report = (kind: string, start: string, end: string) =>
      runReport(app.db, kind, { start, end, asOf: end, currency: "KWD", method: "accrual" });
    const cells = (r: ReturnType<typeof report>, name: string) =>
      r.rows.find((x) => x.label.startsWith(name))?.cells;
    const tb = report("trial-balance", "2026-01-01", "2026-12-31");
    expect(cells(tb, "Accounts Receivable")).toEqual(["ASSET", 0.002, 0]);
    expect(cells(tb, "Accounts Payable")).toEqual(["LIABILITY", 0, 0.003]);
    expect(cells(tb, "Owner's Equity")).toEqual(["EQUITY", 0, 0.004]);
    const bs = report("balance-sheet", "2026-01-01", "2026-12-31");
    const total = (label: string) => Number(bs.summaryCards?.find((c) => c.label === label)?.value);
    expect(cells(bs, "Accounts Receivable")).toEqual([0.002]);
    expect(total("Total Liabilities")).toBe(0.003);
    expect(total("Total Assets")).toBe(8.006);
    expect(total("Total Equity")).toBe(8.003);
    // The year after has no entries, only what each account starts with.
    const gl = report("general-ledger", "2027-01-01", "2027-12-31");
    expect(JSON.stringify(gl.rows)).toContain("Accounts Receivable");
  });

  it("keeps two-decimal reports balanced on half-cent and split opening balances", async () => {
    t = createTestApp();
    expect(
      (
        await t.request("POST", "/api/setup", {
          business: TEST_BUSINESS,
          owner: TEST_OWNER,
        })
      ).status,
    ).toBe(200);
    await t.request("GET", "/api/resources/journalEntryAccounts");
    const accounts = t.db.select().from(schema.journalEntryAccounts).all();
    const asset = accounts.find((a) => a.accountType === "asset")!;
    const liab = accounts.find((a) => a.accountType === "liability")!;
    const row = (
      sourceId: string,
      entryId: string,
      date: string,
      acct: typeof asset,
      subAccountName: string,
      debitAmount: string,
      creditAmount: string,
    ) => ({
      sourceId,
      entryId,
      accountSourceId: acct.sourceId,
      accountName: acct.accountName,
      accountNumber: acct.accountNumber,
      accountType: acct.accountType,
      subAccountName,
      userEnteredDate: date,
      description: "Imported balance",
      detailType: "manual-journal-entry",
      debitAmount,
      creditAmount,
      currencyCode: "USD",
      rawJson: {},
    });
    for (const entry of [
      row("hc-1", "hc", "2026-03-01", asset, "Half Pos", "0.005", "0.00"),
      row("hc-2", "hc", "2026-03-01", asset, "Half Neg", "0.00", "0.005"),
      row("s8-1", "s8a", "2026-03-02", asset, "Split 008", "10.004", "0.00"),
      row("s8-2", "s8b", "2026-03-03", asset, "Split 008", "0.00", "9.996"),
      row("s8-3", "s8a", "2026-03-02", liab, "Split 008 Liab", "0.00", "10.004"),
      row("s8-4", "s8b", "2026-03-03", liab, "Split 008 Liab", "9.996", "0.00"),
      row("s1-1", "s1a", "2026-03-04", asset, "Split 001", "10.005", "0.00"),
      row("s1-2", "s1b", "2026-03-05", asset, "Split 001", "0.00", "10.004"),
      row("s1-3", "s1a", "2026-03-04", liab, "Split 001 Liab", "0.00", "10.005"),
      row("s1-4", "s1b", "2026-03-05", liab, "Split 001 Liab", "10.004", "0.00"),
    ]) {
      t.db.insert(schema.journalEntryDetails).values(entry).run();
    }

    const report = (kind: string, start: string, end: string) =>
      runReport(t!.db, kind, { start, end, asOf: end, currency: "USD", method: "accrual" });
    const tb = report("trial-balance", "2026-01-01", "2026-12-31");
    expect(tb.summaryCards?.find((c) => c.label === "Total Debits")?.value).toBe(0.013);
    expect(tb.summaryCards?.find((c) => c.label === "Total Credits")?.value).toBe(0.013);
    const bs = report("balance-sheet", "2026-01-01", "2026-12-31");
    expect(bs.summaryCards?.find((c) => c.label === "Total Assets")?.value).toBe(0.008);
    expect(bs.summaryCards?.find((c) => c.label === "Total Liabilities")?.value).toBe(0.008);
    const gl = report("general-ledger", "2027-01-01", "2027-12-31");
    const glText = JSON.stringify(gl.rows);
    expect(glText).toContain("Half Pos");
    expect(glText).toContain("Half Neg");
    expect(glText).toContain("Split 008");
    expect(glText).not.toContain("Split 001");
  }, 15000);

  it("shows an imported invoice's percentage deposit on the PDF as Checkout charges it", async () => {
    const app = await kwdApp();
    const client = (
      await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data.sourceId;
    const { sourceId } = (
      await app.request("POST", "/api/resources/invoices", {
        clientSourceId: client,
        currencyCode: "KWD",
        status: "sent",
        createDate: "2026-03-01",
        lines: [{ name: "Work", qty: 1, unitCost: "10.005" }],
      })
    ).json.data;
    // FreshBooks sends the percentage without an amount.
    const row = app.db.select().from(schema.invoices).get()!;
    app.db
      .update(schema.invoices)
      .set({ rawJson: { ...(row.rawJson as object), deposit_percentage: "25" } })
      .run();
    // 25% of 10.005 is 2.501, not 2.500.
    const html = renderInvoicePdfHtml(app.db, sourceId) ?? "";
    const pdf = readablePdf(generateInvoicePdfBuffer(app.db, sourceId)!);
    for (const doc of [html, pdf]) {
      expect(doc).toContain("2.501");
    }
  });

  it("leaves late fees out of a percentage deposit on the PDF, as Checkout does", async () => {
    const app = await kwdApp();
    const client = (
      await app.request("POST", "/api/resources/clients", {
        organization: "Acme Inc.",
        currencyCode: "KWD",
      })
    ).json.data.sourceId;
    const { sourceId } = (
      await app.request("POST", "/api/resources/invoices", {
        clientSourceId: client,
        currencyCode: "KWD",
        status: "sent",
        createDate: "2026-03-01",
        depositPercent: 25,
        lines: [
          { name: "Work", qty: 1, unitCost: "10.000" },
          { name: "Late Fee", qty: 1, unitCost: "4.000", lateFee: true },
        ],
      })
    ).json.data;
    // 25% of 10.000 is 2.500 (not 3.500 of 14.000 including the late fee).
    const html = renderInvoicePdfHtml(app.db, sourceId) ?? "";
    const pdf = readablePdf(generateInvoicePdfBuffer(app.db, sourceId)!);
    for (const doc of [html, pdf]) {
      expect(doc).toContain("2.500");
      expect(doc).not.toContain("3.500");
    }
  });

  it("refuses a credit's new amount that differs by a few fils, like any other", async () => {
    const app = await kwdApp();
    const client = (
      await app.request("POST", "/api/resources/clients", {
        organization: "Acme Inc.",
        currencyCode: "KWD",
      })
    ).json.data.sourceId;
    const credit = (
      await app.request("POST", "/api/resources/creditNotes", {
        clientSourceId: client,
        currencyCode: "KWD",
        lines: [{ name: "Refund", qty: 1, unitCost: "5.000" }],
      })
    ).json.data.sourceId;
    const put = (id: string, amount: string) =>
      app.request("PUT", `/api/resources/creditNotes/${id}`, { amount });
    expect((await put(credit, "5.000")).status).toBe(200);
    expect((await put(credit, "5.004")).status).toBe(400);

    // A credit from an overpayment follows its invoice's payments.
    const invoice = (
      await app.request("POST", "/api/resources/invoices", {
        clientSourceId: client,
        currencyCode: "KWD",
        status: "sent",
        createDate: "2026-03-01",
        lines: [{ name: "Work", qty: 1, unitCost: "1.000" }],
      })
    ).json.data.sourceId;
    await app.request("POST", "/api/resources/payments", {
      invoiceSourceId: invoice,
      amount: "1.500",
      date: "2026-03-10",
    });
    const over = app.db
      .select()
      .from(schema.creditNotes)
      .all()
      .find((c) => c.amount === "0.500")!;
    expect((await put(over.sourceId, "0.500")).status).toBe(200);
    expect((await put(over.sourceId, "0.504")).status).toBe(409);
  });

  it("compares Profit and Loss periods to the fils", () => {
    const rows = (total: number) => [{ label: "Total Income", kind: "total", cells: [total] }];
    const merged = mergeComparisonRows(rows(10.005) as never, rows(10.001) as never) as Array<{
      label: string;
      cells: unknown[];
    }>;
    const row = merged.find((r) => r.label === "Total Income");
    expect(row?.cells.slice(0, 3)).toEqual([10.005, 10.001, 0.004]);
  });

  it("bills a KWD expense with markup to the fils", () => {
    // 10.005 + 10% = 11.0055, rounded half up to 11.006 (it was 11.01 in cents).
    expect(
      expenseBilledAmount({ amount: "10.005", markup_percent: 10, currency_code: "KWD" }),
    ).toBe(11.006);
    expect(expenseBilledAmount({ amount: "10.005", markup_percent: 10 }, "KWD")).toBe(11.006);
    expect(expenseBilledAmount({ amount: "108.50", markup_percent: 15 }, "USD")).toBe(124.78);
  });

  it("keeps an agreement's KWD amount to the fils", async () => {
    const app = await kwdApp();
    const res = await app.request("POST", "/api/agreements", {
      title: "Services",
      bodyHtml: "<p>Terms</p>",
      amount: "1500.125",
      currencyCode: "KWD",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    expect(res.json.data.amount).toBe("1500.125");
  });

  it("records a KWD bill's tax in its audit trail at the right scale", async () => {
    const app = await kwdApp();
    const bill = await app.request("POST", "/api/resources/bills", {
      billNumber: "B-2",
      issueDate: "2026-03-01",
      currencyCode: "KWD",
      lines: [{ description: "Supplies", amount: "10.000", taxName: "VAT", taxAmount: "0.505" }],
    });
    expect(bill.status, JSON.stringify(bill.json)).toBeLessThan(300);
    const id = bill.json.data.sourceId;
    const put = await app.request("PUT", `/api/resources/bills/${id}`, {
      lines: [{ description: "Supplies", amount: "10.000", taxName: "VAT", taxAmount: "0.506" }],
    });
    expect(put.status, JSON.stringify(put.json)).toBeLessThan(300);
    const history = (await app.request("GET", `/api/resources/bills/${id}/history`)).json;
    const changes = JSON.stringify(
      (history.data ?? history).filter((h: any) => h.action === "update"),
    );
    // In fils, not ten times too much (5.05 → 5.06) as when they were read as cents.
    expect(changes).toContain("0.505");
    expect(changes).toContain("0.506");
    // As a value only: the entries' timestamps can contain "5.05" too ("12:01:35.05Z").
    expect(changes).not.toMatch(/(^|[^\d.])5\.05(?!\d)/);
  });

  it("imports a KWD statement to the fils and skips it on re-import, old ids included (#601)", async () => {
    const app = await kwdApp();
    const csv = "Date,Description,Amount\n2026-03-02,Example Paper,-3.335\n";
    const run = () =>
      app.request("POST", "/api/banking/import-statement", {
        filename: "kwd.csv",
        institutionName: "Example Bank",
        currencyCode: "KWD",
        content: csv,
      });
    const first = await run();
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    expect(first.json.importedTransactionsCount).toBe(1);
    const tx = app.db.select().from(schema.bankTransactions).get()!;
    expect(tx.amount).toBe("3.335");
    expect((tx.rawJson as Record<string, unknown>).fit_id).toMatch(/-3\.335-/);
    const again = await run();
    expect(again.json.importedTransactionsCount).toBe(0);
    expect(again.json.skippedDuplicatesCount).toBe(1);

    // A line an older version imported: rounded to cents, under the 2-decimal id. Still a duplicate.
    const raw = tx.rawJson as Record<string, unknown>;
    app.db
      .update(schema.bankTransactions)
      .set({
        amount: "3.34",
        rawJson: { ...raw, fit_id: String(raw.fit_id).replace("-3.335-", "-3.34-") },
      })
      .run();
    const legacy = await run();
    expect(legacy.json.importedTransactionsCount).toBe(0);
    expect(legacy.json.skippedDuplicatesCount).toBe(1);
  });
});
