/**
 * Accounts Aging and Accounts Payable Aging (#967): FreshBooks' Group By, Overdue (days past the
 * due date, the default) or Outstanding (days since the issue date), AP Aging's row order, and the
 * drill-down links from a client's amounts to its invoices.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import { businessToday, loadReportBusinessInfo } from "./repositories/business-info";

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

async function invoice(
  clientSourceId: string,
  createDate: string,
  dueDate: string,
  amount: number,
) {
  return add("invoices", {
    clientSourceId,
    currencyCode: "USD",
    createDate,
    dueDate,
    status: "sent",
    lines: [{ name: "Work", qty: 1, unitCost: amount }],
  });
}

async function bill(vendor: string, issueDate: string, dueDate: string, amount: string) {
  const v = await add("billVendors", { name: vendor, currencyCode: "USD" });
  return add("bills", {
    vendorSourceId: v.sourceId,
    title: vendor,
    bill_number: vendor,
    issue_date: issueDate,
    due_date: dueDate,
    currency: "USD",
    currencyCode: "USD",
    status: "unpaid",
    subtotal: amount,
    tax: "0.00",
    amount,
    category: "Supplies",
  });
}

const asOf = "2026-06-30";
const cells = (r: ReturnType<typeof runReport>, label: string) =>
  r.rows.find((x) => x.label === label)?.cells;

it("ages invoices by days past due by default, and by days since issue when grouped by Outstanding", async () => {
  const acme = await add("clients", { organization: "Acme Inc.", currencyCode: "USD" });
  // Issued 75 days before, due 15 days before: 1–30 overdue, 61–90 outstanding.
  await invoice(acme.sourceId, "2026-04-16", "2026-06-15", 100);
  // Issued 10 days before, not due yet: Current, or 0–30 outstanding.
  await invoice(acme.sourceId, "2026-06-20", "2026-07-20", 40);

  const overdue = runReport(app.db, "accounts-aging", { asOf, currency: "USD" });
  expect(overdue.columns.map((c) => c.label)).toEqual([
    "Client",
    "Current",
    "1–30",
    "31–60",
    "61–90",
    "91+",
    "Total",
  ]);
  expect(cells(overdue, "Acme Inc.")).toEqual([40, 100, 0, 0, 0, 140]);
  expect(
    runReport(app.db, "accounts-aging", { asOf, currency: "USD", groupBy: "overdue" }).rows,
  ).toEqual(overdue.rows);

  const outstanding = runReport(app.db, "accounts-aging", {
    asOf,
    currency: "USD",
    groupBy: "outstanding",
  });
  expect(outstanding.columns.map((c) => c.label)).toEqual([
    "Client",
    "0–30",
    "31–60",
    "61–90",
    "91+",
    "Total",
  ]);
  expect(cells(outstanding, "Acme Inc.")).toEqual([40, 0, 100, 0, 140]);
  expect(cells(outstanding, "Total Accounts Receivable (USD)")).toEqual([40, 0, 100, 0, 140]);
  expect(outstanding.summaryCards).toEqual([
    { label: "Total Outstanding", value: 140, isMoney: true },
    { label: "0–30 Days", value: 40, isMoney: true },
    { label: "31–90 Days", value: 100, isMoney: true },
    { label: "91+ Days", value: 0, isMoney: true },
  ]);
});

it("ages bills the same two ways, and lists vendors largest balance first", async () => {
  await bill("Small Supplies Co.", "2026-06-25", "2026-07-25", "50.00");
  await bill("Big Hardware Co.", "2025-12-01", "2026-06-10", "300.00");

  const overdue = runReport(app.db, "accounts-payable-aging", { asOf, currency: "USD" });
  expect(overdue.rows.map((r) => r.label)).toEqual([
    "Big Hardware Co.",
    "Small Supplies Co.",
    "Total Accounts Payable (USD)",
  ]);
  expect(cells(overdue, "Big Hardware Co.")).toEqual([0, 300, 0, 0, 0, 300]);
  expect(cells(overdue, "Small Supplies Co.")).toEqual([50, 0, 0, 0, 0, 50]);

  const outstanding = runReport(app.db, "accounts-payable-aging", {
    asOf,
    currency: "USD",
    groupBy: "outstanding",
  });
  expect(outstanding.columns.map((c) => c.label)).toEqual([
    "Vendor",
    "0–30",
    "31–60",
    "61–90",
    "91+",
    "Total",
  ]);
  expect(cells(outstanding, "Big Hardware Co.")).toEqual([0, 0, 0, 300, 300]);
  expect(cells(outstanding, "Small Supplies Co.")).toEqual([50, 0, 0, 0, 50]);
  expect(outstanding.summaryCards?.[0]).toMatchObject({ value: 350 });
});

it("links a client's amounts to its invoices only when the report is as of today", async () => {
  const acme = await add("clients", { organization: "Acme Inc.", currencyCode: "USD" });
  const today = businessToday(loadReportBusinessInfo(app.db));
  const back = (days: number) => {
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - days);
    return d.toISOString().slice(0, 10);
  };
  await invoice(acme.sourceId, back(45), back(40), 100);

  const now = runReport(app.db, "accounts-aging", { asOf: today, currency: "USD" });
  const row = now.rows.find((r) => r.label === "Acme Inc.")!;
  const id = encodeURIComponent(acme.sourceId);
  expect(row.href).toBe(`/invoices?client=${id}&bucket=outstanding&currency=USD&to=${today}`);
  expect(row.cellHrefs).toEqual([
    null,
    `/invoices?client=${id}&aging=1-30&currency=USD&to=${today}`,
    `/invoices?client=${id}&aging=31-60&currency=USD&to=${today}`,
    `/invoices?client=${id}&aging=61-90&currency=USD&to=${today}`,
    `/invoices?client=${id}&aging=91%2B&currency=USD&to=${today}`,
    row.href,
  ]);

  const byIssue = runReport(app.db, "accounts-aging", {
    asOf: today,
    currency: "USD",
    groupBy: "outstanding",
  });
  const issued = byIssue.rows.find((r) => r.label === "Acme Inc.")!;
  expect(issued.cellHrefs?.[1]).toBe(
    `/invoices?client=${id}&bucket=outstanding&currency=USD&to=${back(31)}&from=${back(60)}`,
  );
  expect(issued.cellHrefs?.[3]).toBe(
    `/invoices?client=${id}&bucket=outstanding&currency=USD&to=${back(91)}`,
  );

  const past = runReport(app.db, "accounts-aging", { asOf: back(1), currency: "USD" });
  const old = past.rows.find((r) => r.label === "Acme Inc.")!;
  expect(old.href).toBeUndefined();
  expect(old.cellHrefs).toBeUndefined();
  expect(past.footnotes?.join(" ")).toContain("only when the report is as of today");
});

it("keeps a member with Client Access to their own clients", async () => {
  const acme = await add("clients", { organization: "Acme Inc.", currencyCode: "USD" });
  const other = await add("clients", { organization: "Other Co.", currencyCode: "USD" });
  await invoice(acme.sourceId, "2026-06-01", "2026-06-15", 100);
  await invoice(other.sourceId, "2026-06-01", "2026-06-15", 70);
  const r = runReport(
    app.db,
    "accounts-aging",
    { asOf, currency: "USD", groupBy: "outstanding" },
    { allowClient: (id) => id === acme.sourceId },
  );
  expect(r.rows.map((x) => x.label)).toEqual(["Acme Inc.", "Total Accounts Receivable (USD)"]);
});

describe("#992 review", () => {
  it("opens the invoices of a bucket even when their issue date is a timestamp", async () => {
    const { filterInvoiceList } = await import("../shared/invoice-list");
    const row = (createDate: string) => ({
      sourceId: createDate,
      clientSourceId: "c1",
      createDate,
      amount: 100,
      outstanding: 100,
      status: "sent",
      currencyCode: "USD",
      clientName: "Acme Inc.",
      description: "",
      deposit: {},
    });
    const rows = [row("2026-11-19T09:15:00Z"), row("2026-12-20T14:30:00Z")];
    const f = {
      today: "2026-12-20",
      defaultCurrency: "USD",
      kpiCurrency: "USD",
      client: "c1",
      bucket: "outstanding" as const,
    };
    const ids = (from: string, to: string) =>
      filterInvoiceList(rows, [], { ...f, from, to }).map((r) => r.sourceId);
    expect(ids("2026-11-19", "2026-11-19")).toEqual(["2026-11-19T09:15:00Z"]);
    expect(ids("2026-11-21", "2026-12-20")).toEqual(["2026-12-20T14:30:00Z"]);
  });

  it("doesn't link a client with a payment dated after today, and says why", async () => {
    const acme = await add("clients", { organization: "Acme Inc.", currencyCode: "USD" });
    const today = businessToday(loadReportBusinessInfo(app.db));
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 1);
    const tomorrow = d.toISOString().slice(0, 10);
    const inv = await invoice(acme.sourceId, today, today, 100);
    await add("payments", { invoiceSourceId: inv.sourceId, date: tomorrow, amount: 100 });
    const r = runReport(app.db, "accounts-aging", { asOf: today, currency: "USD" });
    const row = r.rows.find((x) => x.label === "Acme Inc.")!;
    expect(row.cells.at(-1)).toBe(100);
    expect(row.href).toBeUndefined();
    expect(row.cellHrefs).toBeUndefined();
    expect(r.footnotes?.join(" ")).toContain("dated after the report date");
  });

  it("keeps two vendors with the same name apart on AP Aging", async () => {
    await bill("Same Vendor LLC", "2026-06-01", "2026-06-15", "100.00");
    await bill("Same Vendor LLC", "2026-06-01", "2026-06-15", "200.00");
    const r = runReport(app.db, "accounts-payable-aging", { asOf, currency: "USD" });
    expect(r.rows.filter((x) => x.label === "Same Vendor LLC").map((x) => x.cells.at(-1))).toEqual([
      200, 100,
    ]);
  });

  it("gives Outstanding's columns keys of their own, so a sort doesn't carry over", () => {
    const keys = (groupBy?: string) =>
      runReport(app.db, "accounts-aging", { asOf, currency: "USD", groupBy }).columns.map(
        (c) => c.key,
      );
    const overdue = keys();
    expect(
      keys("outstanding").filter((k) => k !== "client" && k !== "tot" && overdue.includes(k)),
    ).toEqual([]);
  });
});

describe("Accounts Payable Aging drill-down (#991)", () => {
  it("links a vendor's amounts to its bills only when the report is as of today, and each link opens the exact bills", async () => {
    const vendor = await add("billVendors", { name: "Paper & Co.", currencyCode: "USD" });
    const today = businessToday(loadReportBusinessInfo(app.db));
    const back = (days: number) => {
      const d = new Date(`${today}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() - days);
      return d.toISOString().slice(0, 10);
    };
    // Issued 45 days ago, due 40 days ago (31-60 overdue, 31-60 outstanding), partially paid.
    const b1 = await add("bills", {
      vendorSourceId: vendor.sourceId,
      title: "Paper & Co.",
      bill_number: "B-45",
      issue_date: back(45),
      due_date: back(40),
      currency: "USD",
      currencyCode: "USD",
      status: "unpaid",
      subtotal: "100.00",
      tax: "0.00",
      amount: "100.00",
      category: "Supplies",
    });
    await add("billPayments", {
      billSourceId: b1.sourceId,
      vendorSourceId: vendor.sourceId,
      amount: "20.00",
      currencyCode: "USD",
      date: back(5),
      type: "Check",
    });
    // Issued 5 days ago, not due yet (Current overdue, 0-30 outstanding).
    const b2 = await add("bills", {
      vendorSourceId: vendor.sourceId,
      title: "Paper & Co.",
      bill_number: "B-5",
      issue_date: back(5),
      due_date: back(-10),
      currency: "USD",
      currencyCode: "USD",
      status: "unpaid",
      subtotal: "50.00",
      tax: "0.00",
      amount: "50.00",
      category: "Supplies",
    });

    const now = runReport(app.db, "accounts-payable-aging", { asOf: today, currency: "USD" });
    const row = now.rows.find((r) => r.label === "Paper & Co.")!;
    const id = encodeURIComponent(vendor.sourceId);
    expect(row.clickable).toBe(true);
    expect(row.href).toBe(`/bills?vendor=${id}&status=unpaid&currency=USD&to=${today}`);
    expect(row.cellHrefs).toEqual([
      null,
      `/bills?vendor=${id}&aging=1-30&currency=USD&to=${today}`,
      `/bills?vendor=${id}&aging=31-60&currency=USD&to=${today}`,
      `/bills?vendor=${id}&aging=61-90&currency=USD&to=${today}`,
      `/bills?vendor=${id}&aging=91%2B&currency=USD&to=${today}`,
      row.href,
    ]);

    // Following the emitted URLs against /api/bills/list returns the exact bills behind each amount.
    const listIds = async (href: string) => {
      const qs = href.slice(href.indexOf("?") + 1);
      const res = await app.request("GET", `/api/bills/list?${qs}`);
      expect(res.status).toBe(200);
      return (res.json.data.rows as Array<{ sourceId: string }>).map((r) => r.sourceId).sort();
    };
    expect(await listIds(row.href!)).toEqual(
      [String(b1.sourceId), String(b2.sourceId)].sort((a, b) => a.localeCompare(b)),
    );
    expect(await listIds(row.cellHrefs![2]!)).toEqual([b1.sourceId]);
    expect(await listIds(row.cellHrefs![1]!)).toEqual([]);

    // Grouped by Outstanding (days since issue date): uses issue-date from/to bounds.
    const byIssue = runReport(app.db, "accounts-payable-aging", {
      asOf: today,
      currency: "USD",
      groupBy: "outstanding",
    });
    const issued = byIssue.rows.find((r) => r.label === "Paper & Co.")!;
    expect(issued.clickable).toBe(true);
    expect(issued.cellHrefs?.[0]).toBe(
      `/bills?vendor=${id}&status=unpaid&currency=USD&to=${today}&from=${back(30)}`,
    );
    expect(issued.cellHrefs?.[1]).toBe(
      `/bills?vendor=${id}&status=unpaid&currency=USD&to=${back(31)}&from=${back(60)}`,
    );
    expect(issued.cellHrefs?.[3]).toBe(
      `/bills?vendor=${id}&status=unpaid&currency=USD&to=${back(91)}`,
    );
    expect(await listIds(issued.cellHrefs![0]!)).toEqual([b2.sourceId]);
    expect(await listIds(issued.cellHrefs![1]!)).toEqual([b1.sourceId]);

    // Historical as-of date: no links, and explains why in footnotes.
    const past = runReport(app.db, "accounts-payable-aging", { asOf: back(1), currency: "USD" });
    const old = past.rows.find((r) => r.label === "Paper & Co.")!;
    expect(old.clickable).toBeUndefined();
    expect(old.href).toBeUndefined();
    expect(old.cellHrefs).toBeUndefined();
    expect(past.footnotes?.join(" ")).toContain("only when the report is as of today");
  });

  it("doesn't link a vendor with a bill payment dated after today, and says why", async () => {
    const vendor = await add("billVendors", { name: "Paper & Co.", currencyCode: "USD" });
    const today = businessToday(loadReportBusinessInfo(app.db));
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 1);
    const tomorrow = d.toISOString().slice(0, 10);
    const b = await add("bills", {
      vendorSourceId: vendor.sourceId,
      title: "Paper & Co.",
      bill_number: "B-1",
      issue_date: today,
      due_date: today,
      currency: "USD",
      currencyCode: "USD",
      status: "unpaid",
      subtotal: "100.00",
      tax: "0.00",
      amount: "100.00",
      category: "Supplies",
    });
    await add("billPayments", {
      billSourceId: b.sourceId,
      vendorSourceId: vendor.sourceId,
      amount: "100.00",
      currencyCode: "USD",
      date: tomorrow,
      type: "Check",
    });
    const r = runReport(app.db, "accounts-payable-aging", { asOf: today, currency: "USD" });
    const row = r.rows.find((x) => x.label === "Paper & Co.")!;
    expect(row.cells.at(-1)).toBe(100);
    expect(row.clickable).toBeUndefined();
    expect(row.href).toBeUndefined();
    expect(row.cellHrefs).toBeUndefined();
    expect(r.footnotes?.join(" ")).toContain("dated after the report date");
  });

  it("stays business-wide: refuses Accounts Payable Aging when Client Access hides clients", () => {
    expect(() =>
      runReport(
        app.db,
        "accounts-payable-aging",
        { asOf, currency: "USD" },
        {
          allowClient: () => false,
        },
      ),
    ).toThrow(/client access is limited/);
  });
});
