// #970: the Sales Tax Summary's Taxable Expenses column and its unused tax rows, and the Tax
// Payments report's Tax filter, Due Date and sortable rows.
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import type { Report } from "./repositories/reports";

let app: ReturnType<typeof createTestApp>;

async function call(method: string, path: string, body?: unknown) {
  return app.request(method, "/api/" + path, body);
}
async function api(method: string, path: string, body?: unknown) {
  const { status, json } = await call(method, path, body);
  if (status < 200 || status >= 300)
    throw Error(method + " " + path + " " + status + " " + json.error);
  return json.data;
}

beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: {
      name: "Acme Inc.",
      country: "CA",
      currency: "CAD",
      timezone: "America/Vancouver",
      locale: "en-CA",
    },
    owner: TEST_OWNER,
  });
  await api("POST", "resources/taxes", { name: "GST", amount: "5" });
  await api("POST", "resources/taxes", { name: "PST", amount: "7" });
  // Configured but never used in these books.
  await api("POST", "resources/taxes", { name: "HST", amount: "13" });
  const client = await api("POST", "resources/clients", {
    organization: "Example Customer",
    currencyCode: "CAD",
  });
  await api("POST", "resources/invoices", {
    clientSourceId: client.sourceId,
    currencyCode: "CAD",
    createDate: "2026-03-06",
    dueDate: "2026-03-26",
    status: "sent",
    lines: [
      { name: "Example", qty: 1, unitCost: 1000, taxName1: "GST", taxPercent1: 5 },
      { name: "Other", qty: 1, unitCost: 200, taxName1: "PST", taxPercent1: 7 },
    ],
  });
  // 105 including 5% GST: 100 taxable, 5 tax paid.
  await api("POST", "resources/expenses", {
    vendor: "Example Supplier",
    currencyCode: "CAD",
    date: "2026-03-10",
    amount: 105,
    taxName1: "GST",
    taxPercent1: "5",
    taxAmount1: "5.00",
    taxInclusive: true,
  });
});
afterEach(() => app.close());

const year = { currency: "CAD", start: "2026-01-01", end: "2026-12-31" };
const col = (r: Report, key: string) => r.columns.findIndex((c) => c.key === key) - 1;
const rowOf = (r: Report, name: string) =>
  r.rows.find((x) => x.label === name || x.label.startsWith(name + " ("));

it("knows what a JPY expense's tax in whole yen was charged on", async () => {
  await api("POST", "resources/taxes", { name: "CT", amount: "10" });
  // ¥1,101 including 10%: ¥1,001 + ¥100 (100.09 rounded to the yen).
  await api("POST", "resources/expenses", {
    vendor: "Example Supplier",
    currencyCode: "JPY",
    date: "2026-03-10",
    amount: 1101,
    taxName1: "CT",
    taxPercent1: "10",
    taxInclusive: true,
  });
  const r = runReport(app.db, "tax-summary", { ...year, currency: "JPY" });
  expect(rowOf(r, "CT")!.cells[col(r, "taxesPaid")]).toBe(100);
  expect(rowOf(r, "CT")!.cells[col(r, "taxableExpenses")]).toBe(1001);
});

it("shows the taxable amount of expenses next to the tax paid on them", () => {
  const r = runReport(app.db, "tax-summary", year);
  expect(r.columns.map((c) => c.label)).toContain("Taxable Expenses");
  const gst = rowOf(r, "GST")!;
  expect(gst.cells[col(r, "taxableExpenses")]).toBe(100);
  expect(gst.cells[col(r, "taxesPaid")]).toBe(5);
  expect(gst.cells[col(r, "taxableInvoiced")]).toBe(1000);
  expect(rowOf(r, "PST")!.cells[col(r, "taxableExpenses")]).toBe(0);
  const total = r.rows.find((x) => x.kind === "total")!;
  expect(total.cells[col(r, "taxableExpenses")]).toBe(100);
});

it("leaves out taxes with nothing in the period", () => {
  const r = runReport(app.db, "tax-summary", year);
  expect(rowOf(r, "HST")).toBeUndefined();
  expect(rowOf(r, "GST")).toBeDefined();
  // A period with no activity at all still has its totals.
  const empty = runReport(app.db, "tax-summary", {
    ...year,
    start: "2025-01-01",
    end: "2025-12-31",
  });
  expect(empty.rows.filter((x) => x.kind === "line")).toHaveLength(0);
  expect(empty.rows.some((x) => x.kind === "total")).toBe(true);
});

it("matches the tax name even when another locked tax looks like its numbered label", async () => {
  const other = await api("POST", "resources/taxes", {
    name: "GST (#2)",
    amount: "13",
    number: "B",
  });
  await api("POST", "resources/otherIncomes", {
    sourceName: "Market stall",
    date: "2026-03-12",
    currencyCode: "CAD",
    amount: "113.00",
    taxes: [{ name: "GST (#2)", percent: "13", amount: "13.00" }],
  });
  await api("POST", "tax-payments", { taxName: "GST", date: "2026-04-15", amount: "20" });
  await api("PUT", "settings/accounting", { financialLockDate: year.end });
  await api("PUT", "resources/taxes/" + other.sourceId, { name: "Regional" });
  const gst = runReport(app.db, "tax-payments", { ...year, tax: "gst" });
  expect(gst.summaryCards?.map((card) => card.value)).toEqual([45, 20, 25]);
});

it("filters Tax Payments to one tax, with that tax's Net Tax Owing", async () => {
  await api("POST", "tax-payments", { taxName: "GST", date: "2026-04-15", amount: "20" });
  await api("POST", "tax-payments", { taxName: "PST", date: "2026-04-01", amount: "4" });
  const all = runReport(app.db, "tax-payments", year);
  expect(all.taxes?.map((t) => t.value)).toEqual(["GST", "HST", "PST"]);
  expect(all.rows.filter((x) => x.kind === "line")).toHaveLength(2);

  const gst = runReport(app.db, "tax-payments", { ...year, tax: "gst" });
  expect(gst.rows.filter((x) => x.kind === "line").map((x) => x.cells[0])).toEqual(["GST"]);
  const amount = col(gst, "amount");
  expect(rowOf(gst, "Total Tax Payments")!.cells[amount]).toBe(20);
  // GST: 50 billed less 5 paid on the expense.
  expect(gst.summaryCards?.find((c) => c.label === "Net Tax Owing")?.value).toBe(45);
  expect(gst.summaryCards?.find((c) => c.label === "Balance Owing")?.value).toBe(25);
  expect(gst.subtitle).toMatch(/GST/);

  // The API passes it on.
  const res = await call("GET", "reports/tax-payments?start=2026-01-01&end=2026-12-31&tax=PST");
  expect(res.status).toBe(200);
  expect(
    res.json.rows.filter((x: { kind: string }) => x.kind === "line").map((x: any) => x.cells[0]),
  ).toEqual(["PST"]);
});

it("keeps a tax payment's due date and shows it in the report", async () => {
  const p = (
    await call("POST", "tax-payments", {
      taxName: "GST",
      date: "2026-04-15",
      amount: "20",
      dueDate: "2026-04-30",
    })
  ).json;
  expect(p.dueDate).toBe("2026-04-30");
  const bad = await call("POST", "tax-payments", {
    taxName: "GST",
    date: "2026-04-15",
    amount: "20",
    dueDate: "2026-02-30",
  });
  expect(bad.status).toBe(400);
  const r = runReport(app.db, "tax-payments", year);
  expect(r.columns.map((c) => c.label)).toContain("Due Date");
  const line = r.rows.find((x) => x.kind === "line")!;
  expect(line.cells[col(r, "dueDate")]).toBe("2026-04-30");
  const cleared = (await call("PATCH", `tax-payments/${p.sourceId}`, { dueDate: null })).json;
  expect(cleared.dueDate).toBeNull();
});

it("pins the empty Tax Payments notice so sorting leaves it in place", () => {
  const r = runReport(app.db, "tax-payments", year);
  const notice = r.rows.find((x) => x.label.startsWith("No tax payments"))!;
  expect(notice.pinned).toBe(true);
});

it("refuses Tax Payments to members whose Client Access hides clients", () => {
  // Its Net Tax Owing is the whole business's, like the Sales Tax Summary.
  for (const type of ["tax-summary", "tax-payments"])
    expect(() => runReport(app.db, type, year, { allowClient: () => false }), type).toThrow(
      /client access is limited/,
    );
});

// Review of #999: totals of Taxable Expenses count each taxed line once, on bills and expenses.
it("adds up a bill's lines with different taxes in the Taxable Expenses total", async () => {
  const vendor = await api("POST", "resources/billVendors", {
    name: "Acme Inc.",
    currencyCode: "CAD",
  });
  // Line 1: 100 + GST 5. Line 2: 200 + PST 14. Total 319.
  const bill = await api("POST", "resources/bills", {
    vendorSourceId: vendor.sourceId,
    billNumber: "B-1",
    issueDate: "2025-06-10",
    dueDate: "2025-06-10",
    currencyCode: "CAD",
    status: "unpaid",
    lines: [
      { category: "Supplies", amount: "100", taxName: "GST" },
      { category: "Supplies", amount: "200", taxName: "PST" },
    ],
  });
  const period = { ...year, start: "2025-01-01", end: "2025-12-31" };
  const totalOf = (r: Report) =>
    r.rows.find((x) => x.kind === "total")!.cells[col(r, "taxableExpenses")];
  const accrual = runReport(app.db, "tax-summary", period);
  expect(rowOf(accrual, "GST")!.cells[col(accrual, "taxableExpenses")]).toBe(100);
  expect(rowOf(accrual, "PST")!.cells[col(accrual, "taxableExpenses")]).toBe(200);
  expect(totalOf(accrual)).toBe(300);

  // Half paid on the cash basis: half of each.
  await api("POST", "resources/billPayments", {
    billSourceId: bill.sourceId,
    amount: "159.50",
    date: "2025-07-01",
    currencyCode: "CAD",
  });
  const cash = runReport(app.db, "tax-summary", { ...period, method: "cash" });
  expect(rowOf(cash, "GST")!.cells[col(cash, "taxableExpenses")]).toBe(50);
  expect(rowOf(cash, "PST")!.cells[col(cash, "taxableExpenses")]).toBe(100);
  expect(totalOf(cash)).toBe(150);
});

it("counts an expense with a compound tax once, at its amount before tax", async () => {
  await api("POST", "resources/taxes", { name: "QST", amount: "9.975", compound: true });
  // 100 + GST 5.00 + QST 9.975% of 105 = 10.47, with QST sent first.
  await api("POST", "resources/expenses", {
    vendor: "Example Supplier",
    currencyCode: "CAD",
    date: "2025-03-10",
    amount: 100,
    taxInclusive: false,
    taxName1: "QST",
    taxPercent1: "9.975",
    taxName2: "GST",
    taxPercent2: "5",
  });
  const r = runReport(app.db, "tax-summary", { ...year, start: "2025-01-01", end: "2025-12-31" });
  const total = r.rows.find((x) => x.kind === "total")!;
  expect(total.cells[col(r, "taxableExpenses")]).toBe(100);
});

it("gives Tax Payments one subtotal per tax, whatever the case of its name", async () => {
  await api("POST", "tax-payments", { taxName: "GST", date: "2026-04-15", amount: "10" });
  await api("POST", "tax-payments", { taxName: "gst", date: "2026-04-16", amount: "5" });
  for (const params of [year, { ...year, tax: "GST" }]) {
    const r = runReport(app.db, "tax-payments", params);
    const totals = r.rows.filter(
      (x) => x.label.startsWith("Total ") && !/Tax Payments/.test(x.label),
    );
    expect(totals.map((x) => [x.label, x.cells[col(r, "amount")]])).toEqual([["Total GST", 15]]);
  }
});

it("keeps split-paid bill Taxable Expenses adding up to the bill across USD, JPY (whole yen) and KWD", async () => {
  const totalOf = (r: Report) =>
    r.rows.find((x) => x.kind === "total")!.cells[col(r, "taxableExpenses")];
  const taxOf = (r: Report) => rowOf(r, "GST")!.cells[col(r, "taxableExpenses")];

  // 1. CAD/USD (2 decimals): $100.01 + $5.00 GST = $105.01, paid $52.50 then $52.51.
  const cadVendor = await api("POST", "resources/billVendors", {
    name: "Split Supplier",
    currencyCode: "CAD",
  });
  const cadBill = await api("POST", "resources/bills", {
    vendorSourceId: cadVendor.sourceId,
    billNumber: "SPLIT-1",
    issueDate: "2026-01-10",
    dueDate: "2026-02-10",
    currencyCode: "CAD",
    status: "unpaid",
    lines: [{ category: "Supplies", amount: "100.01", taxName: "GST" }],
  });
  await api("POST", "resources/billPayments", {
    billSourceId: cadBill.sourceId,
    amount: "52.50",
    date: "2026-01-15",
    currencyCode: "CAD",
  });
  await api("POST", "resources/billPayments", {
    billSourceId: cadBill.sourceId,
    amount: "52.51",
    date: "2026-02-15",
    currencyCode: "CAD",
  });
  const cadAll = runReport(app.db, "tax-summary", {
    currency: "CAD",
    start: "2026-01-01",
    end: "2026-02-28",
    method: "cash",
  });
  expect([taxOf(cadAll), totalOf(cadAll)]).toEqual([100.01, 100.01]);
  const cadJan = runReport(app.db, "tax-summary", {
    currency: "CAD",
    start: "2026-01-01",
    end: "2026-01-31",
    method: "cash",
  });
  const cadFeb = runReport(app.db, "tax-summary", {
    currency: "CAD",
    start: "2026-02-01",
    end: "2026-02-28",
    method: "cash",
  });
  expect([taxOf(cadJan), taxOf(cadFeb)]).toEqual([50, 50.01]);
  expect([totalOf(cadJan), totalOf(cadFeb)]).toEqual([50, 50.01]);

  // 2. JPY (0 decimals): ¥1,001 + ¥50 GST = ¥1,051, paid ¥525 then ¥526 (must stay whole yen).
  const jpyVendor = await api("POST", "resources/billVendors", {
    name: "Tokyo Paper",
    currencyCode: "JPY",
  });
  const jpyBill = await api("POST", "resources/bills", {
    vendorSourceId: jpyVendor.sourceId,
    billNumber: "JPY-1",
    issueDate: "2026-03-01",
    dueDate: "2026-03-31",
    currencyCode: "JPY",
    status: "unpaid",
    lines: [{ category: "Supplies", amount: "1001", taxName: "GST" }],
  });
  await api("POST", "resources/billPayments", {
    billSourceId: jpyBill.sourceId,
    amount: "525",
    date: "2026-03-10",
    currencyCode: "JPY",
  });
  const jpyPart = runReport(app.db, "tax-summary", {
    currency: "JPY",
    start: "2026-03-01",
    end: "2026-03-31",
    method: "cash",
  });
  expect([taxOf(jpyPart), totalOf(jpyPart)]).toEqual([500, 500]);
  await api("POST", "resources/billPayments", {
    billSourceId: jpyBill.sourceId,
    amount: "526",
    date: "2026-04-10",
    currencyCode: "JPY",
  });
  const jpyAll = runReport(app.db, "tax-summary", {
    currency: "JPY",
    start: "2026-03-01",
    end: "2026-04-30",
    method: "cash",
  });
  expect([taxOf(jpyAll), totalOf(jpyAll)]).toEqual([1001, 1001]);

  // 3. KWD (3 decimals): 100.001 + 5.000 GST = 105.001, paid in 3 parts (35.000, 35.000, 35.001).
  const kwdVendor = await api("POST", "resources/billVendors", {
    name: "Kuwait Supplies",
    currencyCode: "KWD",
  });
  const kwdBill = await api("POST", "resources/bills", {
    vendorSourceId: kwdVendor.sourceId,
    billNumber: "KWD-1",
    issueDate: "2026-05-01",
    dueDate: "2026-05-31",
    currencyCode: "KWD",
    status: "unpaid",
    lines: [{ category: "Supplies", amount: "100.001", taxName: "GST" }],
  });
  for (const [date, amount] of [
    ["2026-05-05", "35.000"],
    ["2026-05-15", "35.000"],
    ["2026-05-25", "35.001"],
  ] as const) {
    await api("POST", "resources/billPayments", {
      billSourceId: kwdBill.sourceId,
      amount,
      date,
      currencyCode: "KWD",
    });
  }
  const kwdAll = runReport(app.db, "tax-summary", {
    currency: "KWD",
    start: "2026-05-01",
    end: "2026-05-31",
    method: "cash",
  });
  expect([taxOf(kwdAll), totalOf(kwdAll)]).toEqual([100.001, 100.001]);
});
