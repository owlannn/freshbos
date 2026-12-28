/**
 * Personal expenses (#1008):
 * - Persisting `isPersonal` on expense create/update/list, Reconcile bank expenses, and MCP
 * - Excluding personal expenses from Profit & Loss (accrual & cash), Dashboard Spending,
 *   Project Profitability and Sales Tax Summary, while posting them to Owner's Equity in the
 *   ledger so Trial Balance and Balance Sheet stay balanced (and Current Year Earnings matches P&L)
 * - Expense Report includes personal expenses by default and omits them when `excludePersonal=1`
 *   (across all Group By modes, Detail view, REST route and MCP `run_report`).
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import { summarizeDashboard } from "./repositories/resources";

let app: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: { name: "Example Trading", country: "US", currency: "USD", timezone: "UTC" },
    owner: TEST_OWNER,
  });
});
afterEach(() => app.close());

async function api(method: string, path: string, body?: unknown) {
  const r = await app.request(method, "/api/" + path, body);
  if (r.status < 200 || r.status >= 300)
    throw Error(`${method} ${path} ${r.status} ${r.json.error}`);
  return r.json.data;
}

async function mcpPost(body: unknown, token: string) {
  return app.request("POST", "/api/mcp", body, {
    Authorization: `Bearer ${token}`,
  });
}

const range = { start: "2026-03-01", end: "2026-04-30", currency: "USD" };
const yearRange = { start: "2026-01-01", end: "2026-12-31", currency: "USD" };

const row = (r: ReturnType<typeof runReport>, label: string) =>
  r.rows.find((x) => x.label === label);
const card = (r: ReturnType<typeof runReport>, label: string) =>
  r.summaryCards?.find((c) => c.label === label)?.value;

describe("Personal expenses (#1008)", () => {
  it("persists isPersonal on create, update, list page, and bank reconciliation", async () => {
    const supplies = await api("POST", "resources/expenseCategories", {
      category: "Example Supplies",
    });

    // Create personal expense via /api/expenses
    const created = await api("POST", "expenses", {
      vendor: "Example Grocery",
      amount: "50.00",
      date: "2026-03-10",
      currencyCode: "USD",
      categorySourceId: supplies.sourceId,
      isPersonal: true,
    });
    expect(created.isPersonal).toBe(true);

    // List page exposes is_personal / isPersonal
    const page = await api("GET", "expenses/page?view=active");
    expect(page.rows).toHaveLength(1);
    expect(Boolean(page.rows[0].is_personal)).toBe(true);
    const all = await api("GET", "expenses/page?view=active&all=1");
    expect(all.rows[0].isPersonal).toBe(true);

    // Toggle off and back on via PUT /api/expenses/:id
    const updatedOff = await api("PUT", `expenses/${created.sourceId}`, { isPersonal: false });
    expect(updatedOff.isPersonal).toBe(false);
    const updatedOn = await api("PUT", `expenses/${created.sourceId}`, { isPersonal: true });
    expect(updatedOn.isPersonal).toBe(true);

    // Reconcile / Bank Feeds: create personal expense from an unmatched bank charge
    app.sqlite
      .prepare(
        "INSERT INTO bank_connections (source_id, institution_name, account_name, account_type, currency_code, status, raw_json) VALUES ('bank-1', 'First Bank', 'Mixed Card', 'credit', 'USD', 'manual', '{}')",
      )
      .run();
    app.sqlite
      .prepare(
        "INSERT INTO bank_transactions (source_id, bank_connection_source_id, date, amount, currency_code, description, merchant, status, raw_json) VALUES ('tx-pers-1', 'bank-1', '2026-03-12', '75.00', 'USD', 'EXAMPLE DINER', 'Example Diner', 'unmatched', '{}')",
      )
      .run();

    const reconRes = await app.request(
      "POST",
      "/api/banking/transactions/tx-pers-1/create-expense",
      {
        categorySourceId: supplies.sourceId,
        vendor: "Example Diner",
        isPersonal: true,
      },
    );
    expect(reconRes.status).toBe(201);
    const bankExp = await api("GET", `resources/expenses/${reconRes.json.expenseSourceId}`);
    expect(bankExp.isPersonal).toBe(true);
    expect(bankExp.vendor).toBe("Example Diner");
  });

  it("excludes personal expenses from Profit & Loss, Dashboard Spending and Sales Tax Summary while keeping Trial Balance and Balance Sheet balanced", async () => {
    const supplies = await api("POST", "resources/expenseCategories", {
      category: "Example Supplies",
    });
    const materials = await api("POST", "resources/expenseCategories", {
      category: "Example Materials",
      isCogs: true,
    });
    const acme = await api("POST", "resources/clients", {
      organization: "Acme Inc.",
      currencyCode: "USD",
    });
    const inv = await api("POST", "resources/invoices", {
      clientSourceId: acme.sourceId,
      currencyCode: "USD",
      createDate: "2026-03-01",
      status: "sent",
      lines: [{ name: "Consulting", qty: 1, unitCost: 1000 }],
    });
    await api("POST", "resources/payments", {
      invoiceSourceId: inv.sourceId,
      clientSourceId: acme.sourceId,
      currencyCode: "USD",
      amount: "1000.00",
      date: "2026-03-02",
    });

    // Recoverable tax setting on, to verify personal expense tax is NOT claimed as business input tax credit
    await api("PUT", "settings/business", { expenseTaxRecoverable: true });

    // Business expense: $210 ($200 net + $10 recoverable tax)
    await api("POST", "expenses", {
      vendor: "Example Office Co.",
      amount: "210.00",
      date: "2026-03-05",
      currencyCode: "USD",
      categorySourceId: supplies.sourceId,
      taxName1: "GST",
      taxPercent1: "5",
      taxAmount1: "10.00",
      taxInclusive: true,
    });

    // Personal expense on an operating category with tax: $105 ($100 + $5 tax)
    await api("POST", "expenses", {
      vendor: "Example Personal Shop",
      amount: "105.00",
      date: "2026-03-08",
      currencyCode: "USD",
      categorySourceId: supplies.sourceId,
      taxName1: "GST",
      taxPercent1: "5",
      taxAmount1: "5.00",
      taxInclusive: true,
      isPersonal: true,
    });

    // Personal expense on a COGS category: $300
    await api("POST", "expenses", {
      vendor: "Example Hobby Store",
      amount: "300.00",
      date: "2026-03-10",
      currencyCode: "USD",
      categorySourceId: materials.sourceId,
      isPersonal: true,
    });

    // Connected credit card with its own liability account + reconciled personal charge ($50)
    const cardAcct = await api("POST", "resources/journalEntryAccounts", {
      accountName: "Mixed Business Card",
      accountType: "liability",
      accountNumber: "2105",
    });
    app.sqlite
      .prepare(
        "INSERT INTO bank_connections (source_id, institution_name, account_name, account_type, currency_code, status, account_source_id, raw_json) VALUES ('card-1', 'First Bank', 'Mixed Card', 'credit', 'USD', 'manual', ?, '{}')",
      )
      .run(cardAcct.sourceId);
    app.sqlite
      .prepare(
        "INSERT INTO bank_transactions (source_id, bank_connection_source_id, date, amount, currency_code, description, merchant, status, raw_json) VALUES ('tx-card-pers', 'card-1', '2026-03-15', '50.00', 'USD', 'COFFEE', 'Example Coffee', 'unmatched', '{}')",
      )
      .run();
    const cardRes = await app.request(
      "POST",
      "/api/banking/transactions/tx-card-pers/create-expense",
      {
        categorySourceId: supplies.sourceId,
        isPersonal: true,
      },
    );
    expect(cardRes.status).toBe(201);

    // 1. Profit & Loss (accrual & cash) excludes all personal expenses ($105, $300, $50)
    for (const method of ["accrual", "cash"] as const) {
      const pl = runReport(app.db, "profit-loss", { ...yearRange, method });
      expect(card(pl, "Total Income"), method).toBe(1000);
      expect(card(pl, "Total Expenses"), method).toBe(200); // only business $200 net
      expect(card(pl, "Net Profit (USD)"), method).toBe(800);
    }

    // 2. Dashboard Spending excludes personal expenses (both /api/dashboard and /api/dashboard/widgets)
    const dash = summarizeDashboard(app.db, "USD", { year: 2026 });
    expect(dash.expenses).toEqual({ count: 1, total: 200 });
    expect(dash.byCurrency.USD.expensesTotal).toBe(200);
    expect(dash.spendingByCategory).toEqual([
      {
        categoryId: supplies.sourceId,
        categoryName: "Example Supplies",
        amount: 200,
        percentage: 100,
      },
    ]);
    const widgets = await api("GET", "dashboard/widgets?spendingPeriod=2026&spendingCurrency=USD");
    expect(widgets.spending.total).toBe(200);
    expect(widgets.spending.categories).toEqual([
      {
        id: supplies.sourceId,
        name: "Example Supplies",
        amount: 200,
      },
    ]);

    // 3. Trial Balance is 100% balanced (Total Debits === Total Credits)
    const tb = runReport(app.db, "trial-balance", { asOf: "2026-12-31", currency: "USD" });
    const tbTotal = row(tb, "Total (USD)")!;
    expect(tbTotal.cells[1]).toBe(tbTotal.cells[2]);
    expect(Number(tbTotal.cells[1])).toBeGreaterThan(0);

    // 4. Balance Sheet is 100% balanced and Current Year Earnings equals P&L Net Profit ($800)
    const bs = runReport(app.db, "balance-sheet", { asOf: "2026-12-31", currency: "USD" });
    const totalAssets = row(bs, "Total Assets")?.cells[0];
    const totalLiabEq = row(bs, "Total Liabilities & Equity (USD)")?.cells[0];
    expect(totalAssets).toBe(385);
    expect(totalAssets).toBe(totalLiabEq);
    expect(row(bs, "Current Year Earnings")?.cells[0]).toBe(800);
    // Owner's Equity reflects the $105 + $300 + $50 = $455 personal draws (-455 equity balance)
    const equityRow = bs.rows.find((x) => x.label.includes("Owner's Equity"));
    expect(equityRow?.cells[0]).toBe(-455);
    // Mixed Business Card liability reflects the $50 personal charge
    const cardRow = bs.rows.find((x) => x.label.includes("Mixed Business Card"));
    expect(cardRow?.cells[0]).toBe(50);

    // 5. Sales Tax Summary only includes business expense's $10 GST, NOT the personal expense's $5
    const taxSummary = runReport(app.db, "tax-summary", yearRange);
    const gstRow = taxSummary.rows.find((x) => x.label.includes("GST"));
    expect(gstRow?.cells.at(-1)).toBe(-10);
  });

  it("includes personal expenses in Expense Report by default and excludes them when excludePersonal=1 across summary, groupBy, details, REST, and MCP", async () => {
    const supplies = await api("POST", "resources/expenseCategories", {
      category: "Example Supplies",
    });
    const materials = await api("POST", "resources/expenseCategories", {
      category: "Example Materials",
      isCogs: true,
    });
    const acme = await api("POST", "resources/clients", {
      organization: "Acme Inc.",
      currencyCode: "USD",
    });
    const site = await api("POST", "resources/projects", {
      title: "Website",
      clientSourceId: acme.sourceId,
    });

    await api("POST", "expenses", {
      vendor: "Example Paper Co.",
      amount: "100.00",
      date: "2026-03-05",
      currencyCode: "USD",
      categorySourceId: supplies.sourceId,
      clientSourceId: acme.sourceId,
      projectSourceId: site.sourceId,
      taxName1: "GST",
      taxPercent1: "5",
      taxAmount1: "5.00",
      taxInclusive: true,
    });
    await api("POST", "expenses", {
      vendor: "Example Grocery",
      amount: "60.00",
      date: "2026-03-12",
      currencyCode: "USD",
      categorySourceId: supplies.sourceId,
      taxName1: "GST",
      taxPercent1: "5",
      taxAmount1: "3.00",
      taxInclusive: true,
      isPersonal: true,
    });
    await api("POST", "expenses", {
      vendor: "Example Personal Craft",
      amount: "40.00",
      date: "2026-04-02",
      currencyCode: "USD",
      categorySourceId: materials.sourceId,
      isPersonal: true,
    });

    // Default: includes personal expenses (100 + 60 + 40 = 200)
    const withPersonal = runReport(app.db, "expense-report", range);
    expect(row(withPersonal, "Total Expenses (USD)")?.cells).toEqual([160, 40, 200]);
    expect(row(withPersonal, "Total Cost of Goods Sold")?.cells).toEqual([0, 40, 40]);
    expect(row(withPersonal, "Example Supplies")?.href).toBeDefined();

    // excludePersonal=1: omits both personal expenses (only $100 business expense remains)
    const excluded = runReport(app.db, "expense-report", { ...range, excludePersonal: "1" });
    expect(row(excluded, "Total Expenses (USD)")?.cells).toEqual([100, 0, 100]);
    expect(row(excluded, "Cost of Goods Sold")).toBeUndefined();
    // Row drill-down links are omitted when excludePersonal is on (list has no personal filter)
    expect(row(excluded, "Example Supplies")?.href).toBeUndefined();

    // Also accepts excludePersonal="true"
    const excludedTrue = runReport(app.db, "expense-report", { ...range, excludePersonal: "true" });
    expect(row(excludedTrue, "Total Expenses (USD)")?.cells).toEqual([100, 0, 100]);

    // Works across all groupBy modes
    for (const groupBy of ["merchant", "source", "client", "project"] as const) {
      const inc = runReport(app.db, "expense-report", { ...range, groupBy });
      const exc = runReport(app.db, "expense-report", {
        ...range,
        groupBy,
        excludePersonal: "1",
      });
      expect(row(inc, "Total Expenses (USD)")?.cells.at(-1), groupBy).toBe(200);
      expect(row(exc, "Total Expenses (USD)")?.cells.at(-1), groupBy).toBe(100);
    }

    // Detail view: includes personal taxes by default (5 + 3 = 8), excludes them when excludePersonal=1 (5)
    const detailAll = runReport(app.db, "expense-report", { ...range, view: "details" });
    expect(row(detailAll, "Total Expenses (USD)")?.cells).toEqual(["", "", 8, 0, 200]);
    const detailExc = runReport(app.db, "expense-report", {
      ...range,
      view: "details",
      excludePersonal: "1",
    });
    expect(row(detailExc, "Total Expenses (USD)")?.cells).toEqual(["", "", 5, 0, 100]);
    expect(detailExc.rows.some((x) => x.label === "Example Grocery")).toBe(false);

    // REST route GET /api/reports/expense-report?excludePersonal=1
    const restRes = await app.request(
      "GET",
      "/api/reports/expense-report?start=2026-03-01&end=2026-04-30&currency=USD&excludePersonal=1",
    );
    expect(restRes.status).toBe(200);
    expect(row(restRes.json, "Total Expenses (USD)")?.cells).toEqual([100, 0, 100]);

    // MCP create_expense, update_expense, list_expenses, and run_report
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Test Token" })).json;
    const mcpCreate = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "create_expense",
          arguments: {
            vendor: "Example MCP Personal",
            amount: 25,
            date: "2026-04-15",
            currencyCode: "USD",
            isPersonal: true,
          },
        },
      },
      token,
    );
    expect(mcpCreate.json.result.isError).toBeFalsy();
    const mcpCreated = JSON.parse(mcpCreate.json.result.content[0].text).data;
    expect(mcpCreated.isPersonal).toBe(true);

    const mcpReportDefault = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "run_report",
          arguments: {
            type: "expense-report",
            start: "2026-03-01",
            end: "2026-04-30",
            currency: "USD",
          },
        },
      },
      token,
    );
    expect(
      row(JSON.parse(mcpReportDefault.json.result.content[0].text), "Total Expenses (USD)")?.cells,
    ).toEqual([160, 65, 225]);

    const mcpReportExcluded = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "run_report",
          arguments: {
            type: "expense-report",
            start: "2026-03-01",
            end: "2026-04-30",
            currency: "USD",
            excludePersonal: "1",
          },
        },
      },
      token,
    );
    expect(
      row(JSON.parse(mcpReportExcluded.json.result.content[0].text), "Total Expenses (USD)")?.cells,
    ).toEqual([100, 0, 100]);
  });

  it("refuses making a personal expense billable and excludes legacy personal+billable rows from unbilled billing", async () => {
    const client = await api("POST", "resources/clients", {
      organization: "Acme Client",
      currencyCode: "USD",
    });
    const project = await api("POST", "resources/projects", {
      title: "Client Project",
      clientSourceId: client.sourceId,
    });

    // Creating personal + billable together is refused on both expense routes.
    const createExp = await app.request("POST", "/api/expenses", {
      vendor: "Personal Groceries",
      amount: 120,
      date: "2026-05-01",
      currencyCode: "USD",
      clientSourceId: client.sourceId,
      projectSourceId: project.sourceId,
      billable: true,
      isPersonal: true,
    });
    expect(createExp.status).toBe(400);
    expect(createExp.json.error).toMatch(/personal.*billable/i);

    const createRes = await app.request("POST", "/api/resources/expenses", {
      vendor: "Personal Groceries",
      amount: 120,
      date: "2026-05-01",
      currencyCode: "USD",
      clientSourceId: client.sourceId,
      billable: true,
      isPersonal: true,
    });
    expect(createRes.status).toBe(400);
    expect(createRes.json.error).toMatch(/personal.*billable/i);

    // Turning an existing personal expense billable is refused.
    const personal = await api("POST", "expenses", {
      vendor: "Personal Coffee",
      amount: 15,
      date: "2026-05-02",
      currencyCode: "USD",
      isPersonal: true,
    });
    const makeBillable = await app.request("PUT", `/api/expenses/${personal.sourceId}`, {
      billable: true,
    });
    expect(makeBillable.status).toBe(400);
    expect(makeBillable.json.error).toMatch(/personal.*billable/i);

    // Turning an existing unbilled billable expense personal without clearing billable is refused
    // (single and bulk), while clearing billable at the same time works.
    const billableExp = await api("POST", "expenses", {
      vendor: "Hosting",
      amount: 50,
      date: "2026-05-03",
      currencyCode: "USD",
      clientSourceId: client.sourceId,
      projectSourceId: project.sourceId,
      billable: true,
    });
    const makePersonal = await app.request("PUT", `/api/expenses/${billableExp.sourceId}`, {
      isPersonal: true,
    });
    expect(makePersonal.status).toBe(400);
    const bulkPersonal = await app.request("POST", "/api/expenses/bulk-update", {
      sourceIds: [billableExp.sourceId],
      changes: { isPersonal: true },
    });
    expect(bulkPersonal.status).toBe(400);
    const switched = await app.request("PUT", `/api/expenses/${billableExp.sourceId}`, {
      isPersonal: true,
      billable: false,
    });
    expect(switched.status).toBe(200);
    expect(switched.json.data).toMatchObject({ isPersonal: true, billable: false });

    // Legacy row already saved with both billable=1 and is_personal=1: excluded from unbilled
    // billing everywhere and refused if attached directly to an invoice line.
    const legacy = await api("POST", "expenses", {
      vendor: "Legacy Personal Groceries",
      amount: 120,
      date: "2026-05-04",
      currencyCode: "USD",
      clientSourceId: client.sourceId,
      projectSourceId: project.sourceId,
      billable: true,
    });
    app.sqlite
      .prepare("UPDATE expenses SET is_personal = 1 WHERE source_id = ?")
      .run(legacy.sourceId);
    const noted = await app.request("PUT", `/api/expenses/${legacy.sourceId}`, {
      notes: "Receipt",
    });
    expect(noted.status).toBe(200);

    const unbilled = await app.request(
      "POST",
      "/api/resources/timeEntries/all/actions/unbilled_summary",
      {},
    );
    expect(unbilled.status).toBe(200);
    expect(unbilled.json.clients).toEqual([]);

    const genProject = await app.request(
      "POST",
      `/api/resources/projects/${project.sourceId}/actions/generate_invoice`,
      { includeTime: false, includeExpenses: true },
    );
    expect(genProject.status).not.toBe(200);

    const genClient = await app.request(
      "POST",
      "/api/resources/timeEntries/all/actions/generate_invoice",
      { clientSourceId: client.sourceId, includeExpenses: "all" },
    );
    expect(genClient.status).not.toBe(200);

    const directInv = await app.request("POST", "/api/resources/invoices", {
      clientSourceId: client.sourceId,
      status: "draft",
      lines: [
        {
          name: "Legacy Personal Groceries",
          qty: 1,
          unitCost: 120,
          expenseSourceId: legacy.sourceId,
        },
      ],
    });
    expect(directInv.status).toBe(400);
    expect(directInv.json.error).toMatch(/personal/i);
  });
});
