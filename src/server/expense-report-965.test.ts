/**
 * Expense Report (#965): FreshBooks' Group By (Category, Merchant, Source, Client, Project), Limit
 * To (Internal, clients, a project), the Detail view with Tax 1 and Tax 2, links to the expense
 * list, and the Reconcile expense refunds that Profit and Loss counts.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import { reportCsvRows, sortReportRows } from "../shared/report-export";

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
  if (r.status < 200 || r.status >= 300) throw Error(path + " " + r.status + " " + r.json.error);
  return r.json.data;
}
const add = (kind: string, body: unknown) => api("POST", "resources/" + kind, body);

// Two months, so the summary has monthly columns: Mar, Apr, Total.
const range = { start: "2026-03-01", end: "2026-04-30", currency: "USD" };

async function books() {
  const supplies = await add("expenseCategories", { category: "Example Supplies" });
  const travel = await add("expenseCategories", { category: "Example Travel" });
  const acme = await add("clients", { organization: "Acme Inc.", currencyCode: "USD" });
  const site = await add("projects", { title: "Website", clientSourceId: acme.sourceId });
  const paper = await add("expenses", {
    vendor: "Example Paper Co.",
    currencyCode: "USD",
    date: "2026-03-05",
    amount: 105,
    notes: "Printer paper",
    categorySourceId: supplies.sourceId,
    taxName1: "GST",
    taxPercent1: "5",
    taxAmount1: "5.00",
    taxInclusive: true,
  });
  const flight = await add("expenses", {
    vendor: "Example Air",
    currencyCode: "USD",
    date: "2026-04-10",
    amount: 300,
    categorySourceId: travel.sourceId,
    clientSourceId: acme.sourceId,
    projectSourceId: site.sourceId,
  });
  const pens = await add("expenses", {
    vendor: "Example Paper Co.",
    currencyCode: "USD",
    date: "2026-04-12",
    amount: 20,
    categorySourceId: supplies.sourceId,
    clientSourceId: acme.sourceId,
  });
  return { supplies, travel, acme, site, paper, flight, pens };
}

/** A deposit marked "Expense refund" in Reconcile, in the given category. */
function refund(categorySourceId: string, amount: string, date: string, txId = "tx-1") {
  app.sqlite
    .prepare(
      "INSERT OR IGNORE INTO bank_connections (source_id, institution_name, account_name, status, raw_json) VALUES ('bank-1', 'First Bank', 'Checking', 'manual', '{}')",
    )
    .run();
  app.sqlite
    .prepare(
      `INSERT INTO bank_transactions (source_id, bank_connection_source_id, date, amount, currency_code, description, merchant, status, raw_json)
       VALUES (?, 'bank-1', ?, ?, 'USD', 'Refund', 'Example Paper Co.', 'matched', '{}')`,
    )
    .run(txId, date, `-${amount}`);
  app.sqlite
    .prepare(
      "INSERT INTO bank_transaction_matches (bank_transaction_source_id, match_type, match_source_id, created_at) VALUES (?, 'expense_refund', ?, ?)",
    )
    .run(txId, categorySourceId, date);
}

const row = (r: ReturnType<typeof runReport>, label: string) =>
  r.rows.find((x) => x.label === label);
const lines = (r: ReturnType<typeof runReport>) =>
  r.rows.filter((x) => x.kind === "line").map((x) => [x.label, ...x.cells]);

describe("Expense Report (#965)", () => {
  it("groups by category by default, with links to the expense list per month", async () => {
    await books();
    const r = runReport(app.db, "expense-report", range);
    expect(r.columns.map((c) => c.label)).toEqual(["Expense Category", "Mar", "Apr", "Total"]);
    expect(lines(r)).toEqual([
      ["Example Travel", 0, 300, 300],
      ["Example Supplies", 105, 20, 125],
    ]);
    const supplies = row(r, "Example Supplies")!;
    // Parent categories omit exact=1 so the expense list includes their sub-categories (#1009).
    const q = (from: string, to: string) =>
      `/expenses?category=Example+Supplies&from=${from}&to=${to}&currency=USD&archived=include`;
    expect(supplies.href).toBe(q("2026-03-01", "2026-04-30"));
    expect(supplies.cellHrefs).toEqual([
      q("2026-03-01", "2026-03-31"),
      q("2026-04-01", "2026-04-30"),
      q("2026-03-01", "2026-04-30"),
    ]);
    expect(row(r, "Operating Expenses")?.kind).toBe("section");
    expect(row(r, "Cost of Goods Sold")).toBeUndefined();
    expect(row(r, "Total Operating Expenses")).toMatchObject({
      kind: "subtotal",
      cells: [105, 320, 425],
    });
    expect(row(r, "Total Expenses (USD)")?.cells).toEqual([105, 320, 425]);
  });

  it("groups by merchant, source, client or project", async () => {
    await books();
    const by = (groupBy: string) => runReport(app.db, "expense-report", { ...range, groupBy });

    const merchant = by("merchant");
    expect(merchant.columns[0].label).toBe("Merchant");
    expect(lines(merchant)).toEqual([
      ["Example Air", 0, 300, 300],
      ["Example Paper Co.", 105, 20, 125],
    ]);
    expect(row(merchant, "Example Paper Co.")?.href).toContain("merchant=Example+Paper+Co.");

    expect(lines(by("source"))).toEqual([["Manual Entry", 105, 320, 425]]);

    const client = by("client");
    expect(lines(client)).toEqual([
      ["Acme Inc.", 0, 320, 320],
      ["Internal", 105, 0, 105],
    ]);
    expect(row(client, "Internal")?.href).toBeUndefined();

    const project = by("project");
    expect(lines(project)).toEqual([
      ["Website", 0, 300, 300],
      ["No Project", 105, 20, 125],
    ]);
  });

  it("limits to internal expenses, clients' expenses, chosen clients or a project", async () => {
    const { acme, site } = await books();
    const total = (p: Record<string, string>) =>
      row(
        runReport(app.db, "expense-report", { ...range, ...p }),
        "Total Expenses (USD)",
      )?.cells.at(-1);
    expect(total({ limitTo: "internal" })).toBe(105);
    expect(total({ limitTo: "clients" })).toBe(320);
    expect(total({ clients: acme.sourceId })).toBe(320);
    expect(total({ project: site.sourceId })).toBe(300);
    expect(total({ project: site.sourceId, limitTo: "internal" })).toBe(0);
    const r = runReport(app.db, "expense-report", { ...range, project: site.sourceId });
    // The Project choices stay every project with expenses in the period.
    expect(r.filterOptions?.project).toEqual([{ value: site.sourceId, label: "Website" }]);
  });

  it("lists each expense with its taxes in the Detail view", async () => {
    const { paper, pens } = await books();
    const r = runReport(app.db, "expense-report", { ...range, view: "details" });
    expect(r.columns.map((c) => c.label)).toEqual([
      "Expense Category / Merchant",
      "Date",
      "Description",
      "Tax 1",
      "Tax 2",
      "Amount",
    ]);
    const i = r.rows.findIndex((x) => x.label === "Example Supplies");
    expect(r.rows[i].kind).toBe("section");
    expect(r.rows.slice(i + 1, i + 4)).toMatchObject([
      {
        label: "Example Paper Co.",
        cells: ["2026-03-05", "Printer paper", 5, 0, 105],
        href: `/expenses/${paper.sourceId}`,
      },
      {
        label: "Example Paper Co.",
        cells: ["2026-04-12", "", 0, 0, 20],
        href: `/expenses/${pens.sourceId}`,
      },
      { label: "Total Example Supplies", kind: "subtotal", cells: ["", "2 expenses", 5, 0, 125] },
    ]);
    expect(row(r, "Total Expenses (USD)")?.cells).toEqual(["", "", 5, 0, 425]);
  });

  it("counts Reconcile expense refunds, as Profit and Loss does", async () => {
    const { supplies, acme } = await books();
    refund(supplies.sourceId, "25.00", "2026-04-20");
    const r = runReport(app.db, "expense-report", range);
    const i = r.rows.findIndex((x) => x.label === "Expense Refunds");
    expect(r.rows[i].kind).toBe("section");
    expect(r.rows[i + 1]).toMatchObject({ label: "Example Supplies", cells: [0, -25, -25] });
    expect(r.rows[i + 2]).toMatchObject({ label: "Total Expense Refunds", cells: [0, -25, -25] });
    expect(row(r, "Total Expenses (USD)")?.cells).toEqual([105, 295, 400]);
    expect(r.footnotes?.join(" ")).toContain("Expense Refunds");
    // Refunds have no client or project: a report limited to them leaves them out.
    const acmeOnly = runReport(app.db, "expense-report", { ...range, clients: acme.sourceId });
    expect(row(acmeOnly, "Expense Refunds")).toBeUndefined();
  });

  it("only counts the clients a member with Client Access may see", async () => {
    await books();
    const r = runReport(
      app.db,
      "expense-report",
      { ...range, groupBy: "client" },
      { allowClient: (id) => id === null },
    );
    expect(lines(r)).toEqual([["Internal", 105, 0, 105]]);
  });

  it("never names a project outside the member's Client Access (#1010 review)", async () => {
    const { site } = await books();
    const r = runReport(
      app.db,
      "expense-report",
      { ...range, project: site.sourceId, groupBy: "project" },
      { allowClient: (id) => id === null },
    );
    expect(r.filterOptions?.project).toEqual([]);
    expect(JSON.stringify(r)).not.toContain("Website");
  });

  it("links only when the expense list can keep the filters (#1010 review)", async () => {
    const { acme, site } = await books();
    const href = (p: Record<string, string>) =>
      runReport(app.db, "expense-report", { ...range, ...p }).rows.find(
        (x) => x.label === "Example Supplies",
      )?.href;
    expect(href({ clients: acme.sourceId })).toContain(`client=${acme.sourceId}`);
    expect(href({ limitTo: "internal" })).toBeUndefined();
    expect(href({ project: site.sourceId })).toBeUndefined();
    const other = await add("clients", { organization: "Other Co.", currencyCode: "USD" });
    expect(href({ clients: `${acme.sourceId},${other.sourceId}` })).toBeUndefined();
  });

  it("marks a deleted project and doesn't link it (#1010 review)", async () => {
    const { site } = await books();
    await api("DELETE", `resources/projects/${site.sourceId}`);
    const r = runReport(app.db, "expense-report", { ...range, groupBy: "project" });
    const deleted = r.rows.find((x) => x.label === "Website (deleted)");
    expect(deleted?.cells.at(-1)).toBe(300);
    expect(deleted?.href).toBeUndefined();
  });

  it("separates Cost of Goods Sold and Operating Expenses and groups sub-categories under their parent (#1009)", async () => {
    const materials = await add("expenseCategories", {
      category: "Example Materials",
      isCogs: true,
    });
    const lumber = await add("expenseCategories", {
      category: "Example Lumber",
      parentSourceId: materials.sourceId,
      isCogs: true,
    });
    const hardware = await add("expenseCategories", {
      category: "Example Hardware",
      parentSourceId: materials.sourceId,
      isCogs: true,
    });
    const travel = await add("expenseCategories", { category: "Example Travel" });
    const flights = await add("expenseCategories", {
      category: "Example Flights",
      parentSourceId: travel.sourceId,
    });
    const hotels = await add("expenseCategories", {
      category: "Example Hotels",
      parentSourceId: travel.sourceId,
    });
    const office = await add("expenseCategories", { category: "Example Office" });

    // COGS: direct expense on parent + two sub-categories.
    await add("expenses", {
      vendor: "Example Mill",
      currencyCode: "USD",
      date: "2026-03-04",
      amount: 40,
      categorySourceId: materials.sourceId,
    });
    await add("expenses", {
      vendor: "Example Timber",
      currencyCode: "USD",
      date: "2026-03-10",
      amount: 60,
      categorySourceId: lumber.sourceId,
    });
    await add("expenses", {
      vendor: "Example Timber",
      currencyCode: "USD",
      date: "2026-04-02",
      amount: 20,
      categorySourceId: lumber.sourceId,
    });
    await add("expenses", {
      vendor: "Example Bolts",
      currencyCode: "USD",
      date: "2026-04-08",
      amount: 15,
      categorySourceId: hardware.sourceId,
    });

    // Operating Expenses: direct expense on parent + two sub-categories, plus a standalone category.
    await add("expenses", {
      vendor: "Example Transit",
      currencyCode: "USD",
      date: "2026-03-12",
      amount: 50,
      categorySourceId: travel.sourceId,
    });
    await add("expenses", {
      vendor: "Example Air",
      currencyCode: "USD",
      date: "2026-04-05",
      amount: 300,
      categorySourceId: flights.sourceId,
    });
    await add("expenses", {
      vendor: "Example Inn",
      currencyCode: "USD",
      date: "2026-04-06",
      amount: 100,
      categorySourceId: hotels.sourceId,
    });
    await add("expenses", {
      vendor: "Example Paper Co.",
      currencyCode: "USD",
      date: "2026-03-20",
      amount: 25,
      categorySourceId: office.sourceId,
    });

    // Expense refunds in a sub-category and directly on its parent roll under the parent too.
    refund(flights.sourceId, "30.00", "2026-04-15", "tx-flights");
    refund(travel.sourceId, "10.00", "2026-03-25", "tx-travel");

    const r = runReport(app.db, "expense-report", range);
    expect(r.rows.map((x) => [x.kind, x.indentLevel ?? 0, x.label, ...x.cells])).toEqual([
      ["section", 0, "Cost of Goods Sold", "", "", ""],
      ["line", 0, "Example Materials", 100, 35, 135],
      ["line", 1, "Example Lumber", 60, 20, 80],
      ["line", 1, "Example Hardware", 0, 15, 15],
      ["subtotal", 0, "Total Cost of Goods Sold", 100, 35, 135],
      ["section", 0, "Operating Expenses", "", "", ""],
      ["line", 0, "Example Travel", 50, 400, 450],
      ["line", 1, "Example Flights", 0, 300, 300],
      ["line", 1, "Example Hotels", 0, 100, 100],
      ["line", 0, "Example Office", 25, 0, 25],
      ["subtotal", 0, "Total Operating Expenses", 75, 400, 475],
      ["section", 0, "Expense Refunds", "", "", ""],
      ["line", 0, "Example Travel", -10, -30, -40],
      ["line", 1, "Example Flights", 0, -30, -30],
      ["subtotal", 0, "Total Expense Refunds", -10, -30, -40],
      ["total", 0, "Total Expenses (USD)", 165, 405, 570],
    ]);

    // Parent row links omit exact=1 (so /expenses includes sub-categories); sub-categories keep exact=1.
    const travelRow = r.rows.find((x) => x.label === "Example Travel" && x.clickable)!;
    expect(travelRow.href).toBe(
      "/expenses?category=Example+Travel&from=2026-03-01&to=2026-04-30&currency=USD&archived=include",
    );
    expect(travelRow.cellHrefs).toEqual([
      "/expenses?category=Example+Travel&from=2026-03-01&to=2026-03-31&currency=USD&archived=include",
      "/expenses?category=Example+Travel&from=2026-04-01&to=2026-04-30&currency=USD&archived=include",
      "/expenses?category=Example+Travel&from=2026-03-01&to=2026-04-30&currency=USD&archived=include",
    ]);
    const flightsRow = r.rows.find((x) => x.label === "Example Flights" && x.clickable)!;
    expect(flightsRow.href).toBe(
      "/expenses?category=Example+Flights&from=2026-03-01&to=2026-04-30&currency=USD&archived=include&exact=1",
    );
    expect(flightsRow.cellHrefs).toEqual([
      "/expenses?category=Example+Flights&from=2026-03-01&to=2026-03-31&currency=USD&archived=include&exact=1",
      "/expenses?category=Example+Flights&from=2026-04-01&to=2026-04-30&currency=USD&archived=include&exact=1",
      "/expenses?category=Example+Flights&from=2026-03-01&to=2026-04-30&currency=USD&archived=include&exact=1",
    ]);

    // Refund rows are not clickable (Reconcile bank transactions, not /expenses records).
    const refundSection = r.rows.findIndex((x) => x.label === "Expense Refunds");
    expect(r.rows[refundSection + 1].clickable).toBeUndefined();
    expect(r.rows[refundSection + 2].clickable).toBeUndefined();

    // Sorting by column stays inside each section and keeps sub-categories with their parent.
    const sortedAsc = sortReportRows(r.rows, 3, "asc").map((x) => x.label);
    expect(sortedAsc).toEqual([
      "Cost of Goods Sold",
      "Example Materials",
      "Example Hardware",
      "Example Lumber",
      "Total Cost of Goods Sold",
      "Operating Expenses",
      "Example Office",
      "Example Travel",
      "Example Hotels",
      "Example Flights",
      "Total Operating Expenses",
      "Expense Refunds",
      "Example Travel",
      "Example Flights",
      "Total Expense Refunds",
      "Total Expenses (USD)",
    ]);

    // CSV export carries COGS, Operating Expenses and Expense Refunds in the Group column.
    const csv = reportCsvRows(r);
    expect(csv).toEqual([
      {
        Group: "Cost of Goods Sold",
        "Expense Category": "Example Materials",
        Mar: 100,
        Apr: 35,
        Total: 135,
      },
      {
        Group: "Cost of Goods Sold",
        "Expense Category": "Example Lumber",
        Mar: 60,
        Apr: 20,
        Total: 80,
      },
      {
        Group: "Cost of Goods Sold",
        "Expense Category": "Example Hardware",
        Mar: 0,
        Apr: 15,
        Total: 15,
      },
      {
        Group: "Cost of Goods Sold",
        "Expense Category": "Total Cost of Goods Sold",
        Mar: 100,
        Apr: 35,
        Total: 135,
      },
      {
        Group: "Operating Expenses",
        "Expense Category": "Example Travel",
        Mar: 50,
        Apr: 400,
        Total: 450,
      },
      {
        Group: "Operating Expenses",
        "Expense Category": "Example Flights",
        Mar: 0,
        Apr: 300,
        Total: 300,
      },
      {
        Group: "Operating Expenses",
        "Expense Category": "Example Hotels",
        Mar: 0,
        Apr: 100,
        Total: 100,
      },
      {
        Group: "Operating Expenses",
        "Expense Category": "Example Office",
        Mar: 25,
        Apr: 0,
        Total: 25,
      },
      {
        Group: "Operating Expenses",
        "Expense Category": "Total Operating Expenses",
        Mar: 75,
        Apr: 400,
        Total: 475,
      },
      {
        Group: "Expense Refunds",
        "Expense Category": "Example Travel",
        Mar: -10,
        Apr: -30,
        Total: -40,
      },
      {
        Group: "Expense Refunds",
        "Expense Category": "Example Flights",
        Mar: 0,
        Apr: -30,
        Total: -30,
      },
      {
        Group: "Expense Refunds",
        "Expense Category": "Total Expense Refunds",
        Mar: -10,
        Apr: -30,
        Total: -40,
      },
      { Group: "", "Expense Category": "Total Expenses (USD)", Mar: 165, Apr: 405, Total: 570 },
    ]);
  });

  it("omits Operating Expenses when all expenses are COGS, and counts an expense marked COGS (#1009)", async () => {
    const supplies = await add("expenseCategories", { category: "Example Supplies" });
    const exp = await add("expenses", {
      vendor: "Example Parts Co.",
      currencyCode: "USD",
      date: "2026-03-10",
      amount: 80,
      categorySourceId: supplies.sourceId,
    });
    // An imported expense can carry is_cogs on its own even when its category is not COGS.
    app.sqlite.prepare("UPDATE expenses SET is_cogs = 1 WHERE source_id = ?").run(exp.sourceId);
    const r = runReport(app.db, "expense-report", range);
    expect(r.rows.map((x) => [x.kind, x.label, ...x.cells])).toEqual([
      ["section", "Cost of Goods Sold", "", "", ""],
      ["line", "Example Supplies", 80, 0, 80],
      ["subtotal", "Total Cost of Goods Sold", 80, 0, 80],
      ["total", "Total Expenses (USD)", 80, 0, 80],
    ]);
  });
});

it("rounds an older fractional JPY tax to whole yen in Details (#1010 review)", async () => {
  const e = await add("expenses", {
    vendor: "Example Shop",
    currencyCode: "JPY",
    date: "2026-03-05",
    amount: 1000,
    taxName1: "Tax",
    taxPercent1: "10",
    taxAmount1: "91",
    taxInclusive: true,
  });
  app.sqlite
    .prepare("UPDATE expense_taxes SET tax_amount = '90.91' WHERE expense_source_id = ?")
    .run(e.sourceId);
  const r = runReport(app.db, "expense-report", { ...range, currency: "JPY", view: "details" });
  expect(r.rows.find((x) => x.href === `/expenses/${e.sourceId}`)?.cells[2]).toBe(91);
});

describe("expense list exact matching (#1010 review)", () => {
  it("matches a report row's category and merchant exactly", async () => {
    const { filterExpenseList } = await import("../shared/expense-list");
    const e = (vendor: string, categoryName: string, categoryParent = "") => ({
      sourceId: vendor + categoryName,
      vendor,
      notes: "",
      amount: "1",
      currencyCode: "USD",
      date: "2026-03-01",
      clientSourceId: null,
      clientName: "",
      categoryName,
      categoryParent,
      billable: false,
      hasReceipt: false,
      visibilityState: 0,
    });
    const rows = [e("Example", "Travel"), e("Example Air", "Flights", "Travel")];
    const ids = (f: Record<string, string>) => filterExpenseList(rows, f).map((r) => r.vendor);
    expect(ids({ category: "Travel" })).toEqual(["Example", "Example Air"]);
    expect(ids({ category: "Travel", exact: "1" })).toEqual(["Example"]);
    expect(ids({ merchant: "Example" })).toEqual(["Example", "Example Air"]);
    expect(ids({ merchant: "example", exact: "1" })).toEqual(["Example"]);
  });
});
