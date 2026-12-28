/**
 * Item Sales and Invoice Details (#966): FreshBooks' Clients, Items and Invoice Status filters, the
 * Paid Date toggle, the Discount column and the Detail views.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { invoices } from "../db/schema";
import { eq } from "drizzle-orm";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import { joinEncodedValues } from "../shared/report-multi-value";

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

const range = { start: "2026-03-01", end: "2026-03-31", currency: "USD" };

/** Acme Inc. bought Design (paid in April) and Hosting; Example Co. bought Design (a draft). */
async function books() {
  const acme = await add("clients", { organization: "Acme Inc.", currencyCode: "USD" });
  const example = await add("clients", { organization: "Example Co.", currencyCode: "USD" });
  const paid = await add("invoices", {
    clientSourceId: acme.sourceId,
    currencyCode: "USD",
    createDate: "2026-03-05",
    dueDate: "2026-03-20",
    poNumber: "PO-7",
    status: "sent",
    discountValue: 10,
    lines: [
      {
        name: "Design",
        description: "Logo",
        qty: 2,
        unitCost: 100,
        taxName1: "GST",
        taxPercent1: 5,
      },
      { name: "Hosting", qty: 1, unitCost: 50 },
    ],
  });
  await add("payments", {
    invoiceSourceId: paid.sourceId,
    date: "2026-04-02",
    amount: 234,
    type: "Bank Transfer",
  });
  const sent = await add("invoices", {
    clientSourceId: example.sourceId,
    currencyCode: "USD",
    createDate: "2026-03-10",
    dueDate: "2099-01-01",
    status: "sent",
    lines: [{ name: "Design", qty: 1, unitCost: 80 }],
  });
  const draft = await add("invoices", {
    clientSourceId: example.sourceId,
    currencyCode: "USD",
    createDate: "2026-03-12",
    status: "draft",
    lines: [{ name: "Design", qty: 1, unitCost: 999 }],
  });
  return { acme, example, paid, sent, draft };
}

const row = (r: ReturnType<typeof runReport>, label: string) =>
  r.rows.find((x) => x.label === label);

describe("Item Sales (#966)", () => {
  it("rounds quantities and average prices without losing precision at a tie", async () => {
    await add("invoices", {
      createDate: "2026-03-05",
      status: "sent",
      lines: [
        { name: "Labels", qty: 6, unitCost: 1.225 },
        { name: "Hours", qty: 10.075, unitCost: 100 },
      ],
    });
    const r = runReport(app.db, "item-sales", range);
    expect(row(r, "Hours")?.cells[0]).toBe(10.08);
    expect(row(r, "Labels")?.cells).toEqual([6, 1.23, 0, 0, 7.35]);
  });

  it("shows each item's discount on its own, before Taxes and Total Revenue", async () => {
    await books();
    const r = runReport(app.db, "item-sales", range);
    expect(r.columns.map((c) => c.label)).toEqual([
      "Item / Line Name",
      "Qty Sold",
      "Avg Price",
      "Discount",
      "Taxes",
      "Total Revenue",
    ]);
    // Design: 200 on Acme's (less its 10% discount, 20) and 80 on Example's; average 280 / 3.
    expect(row(r, "Design")?.cells).toEqual([3, 93.33, 20, 9, 260]);
    expect(row(r, "Hosting")?.cells).toEqual([1, 50, 5, 0, 45]);
    expect(row(r, "Total Item Sales (USD)")?.cells).toEqual([4, "", 25, 9, 305]);
  });

  it("filters by clients, item and invoice status", async () => {
    const { acme, example, paid } = await books();
    const labels = (r: ReturnType<typeof runReport>) => r.rows.map((x) => x.label);

    const acmeOnly = runReport(app.db, "item-sales", { ...range, clients: acme.sourceId });
    expect(row(acmeOnly, "Design")?.cells).toEqual([2, 100, 20, 9, 180]);
    const both = runReport(app.db, "item-sales", {
      ...range,
      clients: `${acme.sourceId},${example.sourceId}`,
    });
    expect(row(both, "Design")?.cells[0]).toBe(3);

    const design = runReport(app.db, "item-sales", { ...range, item: "Design" });
    expect(labels(design)).toEqual(["Design", "Total Item Sales (USD)"]);
    // The Items choices stay every item sold, whichever is chosen.
    expect(design.filterOptions?.item?.map((o) => o.value)).toEqual(["Design", "Hosting"]);

    const paidOnly = runReport(app.db, "item-sales", { ...range, invoiceStatus: "paid" });
    expect(row(paidOnly, "Design")?.cells[0]).toBe(2);
    expect(row(paidOnly, "Total Item Sales (USD)")?.cells.at(-1)).toBe(225);

    // Auto-Paid: only invoices paid by an automatic charge.
    expect(
      runReport(app.db, "item-sales", { ...range, invoiceStatus: "auto-paid" }).rows,
    ).toHaveLength(1);
    app.db
      .update(invoices)
      .set({ paymentStatus: "auto-paid" })
      .where(eq(invoices.sourceId, paid.sourceId))
      .run();
    const auto = runReport(app.db, "item-sales", { ...range, invoiceStatus: "auto-paid" });
    expect(row(auto, "Total Item Sales (USD)")?.cells.at(-1)).toBe(225);
  });

  it("filters by several items, including names with commas, percent signs and item ids (#1002)", async () => {
    const { acme } = await books();
    const catalog = await add("items", { name: "Design, Print", unitCost: 120 });
    await add("invoices", {
      clientSourceId: acme.sourceId,
      currencyCode: "USD",
      createDate: "2026-03-14",
      status: "sent",
      lines: [
        { itemSourceId: catalog.sourceId, name: "Design, Print", qty: 1, unitCost: 120 },
        { name: "50% Deposit, Rush", qty: 1, unitCost: 75 },
        { name: "Consulting", qty: 1, unitCost: 200 },
      ],
    });
    const labels = (r: ReturnType<typeof runReport>) => r.rows.map((x) => x.label);

    // Two items via `items`, one containing a comma.
    const two = runReport(app.db, "item-sales", {
      ...range,
      items: joinEncodedValues(["Design, Print", "Hosting"]),
    });
    expect(labels(two)).toEqual(["Design, Print", "Hosting", "Total Item Sales (USD)"]);
    expect(row(two, "Total Item Sales (USD)")?.cells.at(-1)).toBe(165);
    // Filter options still include every item sold in the period.
    expect(two.filterOptions?.items?.map((o) => o.value)).toEqual([
      "50% Deposit, Rush",
      "Consulting",
      "Design",
      "Design, Print",
      "Hosting",
    ]);

    // Item name containing both `%` and `,`.
    const withPercent = runReport(app.db, "item-sales", {
      ...range,
      items: joinEncodedValues(["50% Deposit, Rush", "Design, Print"]),
    });
    expect(labels(withPercent)).toEqual([
      "Design, Print",
      "50% Deposit, Rush",
      "Total Item Sales (USD)",
    ]);

    // Backwards-compatible single `?item=` alias keeps commas intact without splitting.
    const singleAlias = runReport(app.db, "item-sales", { ...range, item: "Design, Print" });
    expect(labels(singleAlias)).toEqual(["Design, Print", "Total Item Sales (USD)"]);

    // Filtering by catalog itemSourceId also matches its lines without injecting raw ids into options.
    const byId = runReport(app.db, "item-sales", { ...range, items: catalog.sourceId });
    expect(labels(byId)).toEqual(["Design, Print", "Total Item Sales (USD)"]);
    expect(byId.filterOptions?.items?.some((o) => o.value === catalog.sourceId)).toBe(false);

    // HTTP route passes `items` end-to-end (including percent-encoded commas).
    const encoded = encodeURIComponent(joinEncodedValues(["Design, Print", "Hosting"]));
    const viaHttp = await app.request(
      "GET",
      `/api/reports/item-sales?start=2026-03-01&end=2026-03-31&currency=USD&items=${encoded}`,
    );
    expect(viaHttp.status).toBe(200);
    expect(viaHttp.json.rows.map((x: { label: string }) => x.label)).toEqual([
      "Design, Print",
      "Hosting",
      "Total Item Sales (USD)",
    ]);
  });

  it("leaves out an invoice that is a draft by its v3 or display status (#1001 review)", async () => {
    const { paid } = await books();
    app.db
      .update(invoices)
      .set({ v3Status: "draft", displayStatus: "draft" })
      .where(eq(invoices.sourceId, paid.sourceId))
      .run();
    const r = runReport(app.db, "item-sales", range);
    expect(row(r, "Hosting")).toBeUndefined();
    expect(runReport(app.db, "item-sales", { ...range, invoiceStatus: "draft" }).rows).toHaveLength(
      1,
    );
  });

  it("lists the invoices behind each item in the Detail view", async () => {
    const { paid, sent } = await books();
    const r = runReport(app.db, "item-sales", { ...range, view: "details" });
    expect(r.columns.map((c) => c.label)).toEqual([
      "Item / Invoice",
      "Client Name",
      "Invoice Date",
      "Qty",
      "Unit Cost",
      "Discount",
      "Taxes",
      "Total Revenue",
    ]);
    expect(r.columns.find((c) => c.key === "qty")?.num).toBeFalsy();
    const i = r.rows.findIndex((x) => x.label === "Design");
    expect(r.rows[i].kind).toBe("section");
    const lines = r.rows.slice(i + 1, i + 3);
    expect(new Set(lines.map((x) => x.href))).toEqual(
      new Set([`/invoices/${paid.sourceId}`, `/invoices/${sent.sourceId}`]),
    );
    const acmeLine = lines.find((x) => x.href === `/invoices/${paid.sourceId}`)!;
    expect(acmeLine.cells).toEqual(["Acme Inc.", "2026-03-05", 2, 100, 20, 9, 180]);
    expect(r.rows[i + 3]).toMatchObject({
      label: "Total Design",
      kind: "subtotal",
      cells: ["", "", 3, "", 20, 9, 260],
    });
    expect(row(r, "Total Item Sales (USD)")?.cells).toEqual(["", "", 4, "", 25, 9, 305]);
  });
});

describe("Invoice Details (#966)", () => {
  it("lists issue, due date and PO#, without repeating the client in each row", async () => {
    const { paid } = await books();
    const r = runReport(app.db, "invoice-details", range);
    expect(r.columns.map((c) => c.label)).toEqual([
      "Invoice #",
      "Issue Date",
      "Due Date",
      "PO #",
      "Status",
      "Total",
      "Paid",
      "Amount Due",
    ]);
    const inv = r.rows.find((x) => x.href === `/invoices/${paid.sourceId}`)!;
    expect(inv.cells).toEqual(["2026-03-05", "2026-03-20", "PO-7", "PAID", 234, 234, 0]);
    // Drafts stay out unless asked for.
    expect(r.summaryCards?.[0]).toMatchObject({ value: 314 });
  });

  it("applies the range to the paid date when Paid Date is chosen", async () => {
    const { paid } = await books();
    const march = runReport(app.db, "invoice-details", { ...range, dateField: "paid" });
    expect(march.rows.some((x) => x.href)).toBe(false);
    const april = runReport(app.db, "invoice-details", {
      start: "2026-04-01",
      end: "2026-04-30",
      currency: "USD",
      dateField: "paid",
    });
    expect(april.rows.filter((x) => x.href).map((x) => x.href)).toEqual([
      `/invoices/${paid.sourceId}`,
    ]);
    expect(april.columns[1].label).toBe("Paid Date");
    expect(april.rows.find((x) => x.href)?.cells[0]).toBe("2026-04-02");
  });

  it("filters by clients and invoice status, drafts included only when chosen", async () => {
    const { acme, example, paid, sent, draft } = await books();
    const hrefs = (p: Record<string, string>) =>
      runReport(app.db, "invoice-details", { ...range, ...p })
        .rows.filter((x) => x.href)
        .map((x) => x.href);
    expect(hrefs({ clients: acme.sourceId })).toEqual([`/invoices/${paid.sourceId}`]);
    expect(hrefs({ clients: example.sourceId })).toEqual([`/invoices/${sent.sourceId}`]);
    expect(hrefs({ invoiceStatus: "draft" })).toEqual([`/invoices/${draft.sourceId}`]);
    expect(hrefs({ invoiceStatus: "paid" })).toEqual([`/invoices/${paid.sourceId}`]);
    expect(hrefs({ invoiceStatus: "sent" })).toEqual([`/invoices/${sent.sourceId}`]);
    expect(hrefs({ invoiceStatus: "overdue" })).toEqual([]);
    expect(hrefs({ invoiceStatus: "draft", clients: acme.sourceId })).toEqual([]);
  });

  it("filters by several invoice statuses at once (#1002)", async () => {
    const { example, paid, sent, draft } = await books();
    const overdue = await add("invoices", {
      clientSourceId: example.sourceId,
      currencyCode: "USD",
      createDate: "2026-03-08",
      dueDate: "2026-03-10",
      status: "sent",
      lines: [{ name: "Hosting", qty: 1, unitCost: 60 }],
    });
    const paidAndOverdue = runReport(app.db, "invoice-details", {
      ...range,
      invoiceStatus: "paid,overdue",
    });
    expect(new Set(paidAndOverdue.rows.filter((x) => x.href).map((x) => x.href))).toEqual(
      new Set([`/invoices/${paid.sourceId}`, `/invoices/${overdue.sourceId}`]),
    );
    expect(paidAndOverdue.subtitle).toBe("Paid, Overdue Invoices by Issue Date (USD)");

    // Draft + Paid includes drafts and paid, leaves out sent and overdue.
    const draftAndPaid = runReport(app.db, "invoice-details", {
      ...range,
      invoiceStatus: "draft,paid",
    });
    expect(new Set(draftAndPaid.rows.filter((x) => x.href).map((x) => x.href))).toEqual(
      new Set([`/invoices/${draft.sourceId}`, `/invoices/${paid.sourceId}`]),
    );
    expect(draftAndPaid.rows.some((x) => x.href === `/invoices/${sent.sourceId}`)).toBe(false);

    // HTTP route accepts comma-separated invoiceStatus.
    const viaHttp = await app.request(
      "GET",
      "/api/reports/invoice-details?start=2026-03-01&end=2026-03-31&currency=USD&invoiceStatus=paid,overdue",
    );
    expect(viaHttp.status).toBe(200);
    expect(
      new Set(
        viaHttp.json.rows
          .filter((x: { href?: string }) => x.href)
          .map((x: { href: string }) => x.href),
      ),
    ).toEqual(new Set([`/invoices/${paid.sourceId}`, `/invoices/${overdue.sourceId}`]));
  });

  it("only lists the clients a member with Client Access may see, whichever are chosen", async () => {
    const { acme, example, paid } = await books();
    const r = runReport(
      app.db,
      "invoice-details",
      { ...range, clients: `${acme.sourceId},${example.sourceId}` },
      { allowClient: (id) => id === acme.sourceId },
    );
    expect(r.rows.filter((x) => x.href).map((x) => x.href)).toEqual([`/invoices/${paid.sourceId}`]);
  });

  it("lists each invoice's line items, discount and taxes in the Detail view", async () => {
    const { paid } = await books();
    const r = runReport(app.db, "invoice-details", { ...range, view: "details" });
    expect(r.columns.map((c) => c.label)).toEqual([
      "Invoice # / Item",
      "Issue Date",
      "Description",
      "Rate",
      "Qty",
      "Tax 1",
      "Tax 2",
      "Line Total",
    ]);
    const i = r.rows.findIndex((x) => x.href === `/invoices/${paid.sourceId}`);
    expect(r.rows[i].cells).toEqual([
      "2026-03-05",
      "Due 2026-03-20 · PO# PO-7 · PAID",
      "",
      "",
      9,
      0,
      234,
    ]);
    expect(r.rows.slice(i + 1, i + 4).map((x) => [x.label, ...x.cells])).toEqual([
      ["Design", "", "Logo", 100, 2, 9, 0, 200],
      ["Hosting", "", "", 50, 1, 0, 0, 50],
      ["Discount", "", "", "", "", "", "", -25],
    ]);
    // Qty is a count: never formatted as money on screen or in the PDF (#1001 review).
    expect(r.columns.find((c) => c.key === "qty")?.num).toBeFalsy();
  });

  it("shows Deposit Paid for an invoice whose deposit is paid (#1001 review)", async () => {
    const acme = await add("clients", { organization: "Acme Inc.", currencyCode: "USD" });
    const inv = await add("invoices", {
      clientSourceId: acme.sourceId,
      currencyCode: "USD",
      createDate: "2026-03-05",
      dueDate: "2099-01-01",
      status: "sent",
      depositAmount: 50,
      lines: [{ name: "Work", qty: 1, unitCost: 100 }],
    });
    await add("payments", { invoiceSourceId: inv.sourceId, date: "2026-03-06", amount: 50 });
    const r = runReport(app.db, "invoice-details", range);
    expect(r.rows.find((x) => x.href === `/invoices/${inv.sourceId}`)?.cells[3]).toBe(
      "DEPOSIT PAID",
    );
  });

  it("keeps two clients with the same name apart (#1001 review)", async () => {
    for (const amount of [100, 200]) {
      const c = await add("clients", { organization: "Same Name Inc.", currencyCode: "USD" });
      await add("invoices", {
        clientSourceId: c.sourceId,
        currencyCode: "USD",
        createDate: "2026-03-05",
        status: "sent",
        lines: [{ name: "Work", qty: 1, unitCost: amount }],
      });
    }
    const r = runReport(app.db, "invoice-details", range);
    expect(r.rows.filter((x) => x.kind === "section").map((x) => x.label)).toEqual([
      "Same Name Inc.",
      "Same Name Inc.",
    ]);
    expect(r.summaryCards?.find((c) => c.label === "Clients Billed")?.value).toBe(2);
  });
});

it("Item Sales rounds the quantity and the average price once, half a cent up", async () => {
  const client = await add("clients", { organization: "Acme Inc.", currencyCode: "USD" });
  const third = { name: "Consulting", qty: 0.333333, unitCost: 100 };
  await add("invoices", {
    clientSourceId: client.sourceId,
    currencyCode: "USD",
    createDate: "2026-03-05",
    status: "sent",
    lines: [{ name: "Screws", qty: 2, unitCost: 0.145 }, third, third, third],
  });
  const { rows } = runReport(app.db, "item-sales", range);
  const cells = (label: string) => rows.find((r) => r.label === label)!.cells;
  expect(cells("Screws").slice(0, 2)).toEqual([2, 0.15]);
  expect(cells("Consulting")[0]).toBe(1);
});
