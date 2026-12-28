/**
 * Editing a bill after it's saved, and bills with several category lines. FreshBooks opens a
 * saved bill's edit screen from the pencil icon, and a bill has lines, each with a category, an
 * amount and its taxes (support.freshbooks.com "How do bills work?").
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { importDomainRecord } from "../../importers";
import { billLinesBody, billLinesFromRaw } from "../../client/pages/bill-lines";
import { createTestApp, TEST_OWNER } from "../test-utils";
import { runReport } from "./reports";

let app: ReturnType<typeof createTestApp>;

async function api(method: string, path: string, body?: unknown) {
  const { status, json } = await app.request(method, "/api/" + path, body);
  if (status < 200 || status >= 300)
    throw Error(method + " " + path + " " + status + " " + json.error);
  return json.data;
}

type Bill = {
  sourceId: string;
  vendorSourceId: string | null;
  billNumber: string;
  issueDate: string;
  dueDate: string;
  amount: string;
  paidAmount: string;
  outstandingAmount: string;
  currencyCode: string;
  status: string;
  notes: string | null;
  rawJson: Record<string, unknown> & { lines: Array<Record<string, unknown>> };
};

let vendor: { sourceId: string };

beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: {
      name: "Acme Inc.",
      country: "CA",
      currency: "CAD",
      timezone: "America/Vancouver",
      locale: "en-CA",
      province: "British Columbia",
    },
    owner: TEST_OWNER,
  });
  await api("POST", "resources/taxes", { name: "GST", amount: "5" });
  vendor = await api("POST", "resources/billVendors", { name: "Example Supplier" });
});
afterEach(() => {
  app.close();
});

function newBill(extra: object = {}): Promise<Bill> {
  return api("POST", "resources/bills", {
    vendorSourceId: vendor.sourceId,
    bill_number: "B-1",
    issue_date: "2026-11-08",
    due_date: "2026-12-08",
    category: "Supplies",
    subtotal: "100.00",
    tax: "5.00",
    taxName: "GST",
    amount: "105.00",
    currencyCode: "CAD",
    ...extra,
  });
}
const get = (b: Bill): Promise<Bill> => api("GET", "resources/bills/" + b.sourceId);
const edit = (b: Bill, body: object) =>
  app.request("PUT", "/api/resources/bills/" + b.sourceId, body);
function pay(b: Bill, amount: string, date = "2026-11-20") {
  return api("POST", "resources/billPayments", {
    billSourceId: b.sourceId,
    vendorSourceId: b.vendorSourceId,
    date,
    amount,
    currencyCode: "CAD",
    type: "Bank Transfer",
  });
}
function payable(end = "2026-11-30") {
  const row = runReport(app.db, "accounts-payable-aging", {
    method: "accrual",
    currency: "CAD",
    start: "2026-11-01",
    end,
    asOf: end,
  }).rows.find((r) => r.label === "Total Accounts Payable (CAD)");
  return Number(row?.cells[5]);
}

describe("editing a bill", () => {
  it("changes the vendor, number, dates, category, amount, tax, notes and currency", async () => {
    const b = await newBill();
    const other = await api("POST", "resources/billVendors", { name: "Other Supplier" });
    const res = await edit(b, {
      vendorSourceId: other.sourceId,
      billNumber: "B-2",
      issueDate: "2026-11-10",
      dueDate: "2026-12-10",
      currencyCode: "USD",
      notes: "Fixed typo",
      lines: [{ category: "Office", description: "Paper", amount: "200.00", taxName: "GST" }],
    });
    expect(res.status).toBe(200);
    const after = await get(b);
    expect(after).toMatchObject({
      vendorSourceId: other.sourceId,
      billNumber: "B-2",
      issueDate: "2026-11-10",
      dueDate: "2026-12-10",
      amount: "210.00",
      outstandingAmount: "210.00",
      currencyCode: "USD",
      notes: "Fixed typo",
      status: "unpaid",
    });
    expect(after.rawJson).toMatchObject({ category: "Office", bill_number: "B-2" });
    expect(after.rawJson.lines).toEqual([
      {
        description: "Paper",
        category: "Office",
        quantity: "1",
        unit_cost: { amount: "200.00", code: "USD" },
        amount: { amount: "200.00", code: "USD" },
        tax_name1: "GST",
        tax_percent1: "5",
        tax_amount1: { amount: "10.00", code: "USD" },
      },
    ]);
  });

  it("keeps the tax when only the amount changes", async () => {
    const b = await newBill();
    expect((await edit(b, { amount: "205.00" })).status).toBe(200);
    const after = await get(b);
    expect(after.amount).toBe("205.00");
    expect(after.rawJson.lines[0]).toMatchObject({
      amount: { amount: "200.00" },
      tax_name1: "GST",
      tax_amount1: { amount: "5.00" },
    });
  });

  it("works out paid, still owed and the status again from the payments", async () => {
    const b = await newBill();
    await pay(b, "105.00");
    expect((await get(b)).status).toBe("paid");
    expect((await edit(b, { amount: "155.00" })).status).toBe(200);
    expect(await get(b)).toMatchObject({
      paidAmount: "105.00",
      outstandingAmount: "50.00",
      status: "partial",
    });
    expect(payable()).toBe(50);
    expect((await edit(b, { amount: "105.00" })).status).toBe(200);
    expect(await get(b)).toMatchObject({ outstandingAmount: "0.00", status: "paid" });
  });

  it("refuses a total below what's been paid, and changes nothing", async () => {
    const b = await newBill();
    await pay(b, "60.00");
    const res = await edit(b, { amount: "50.00" });
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/can't be less than the 60\.00 CAD already paid/);
    expect(await get(b)).toMatchObject({ amount: "105.00", outstandingAmount: "45.00" });
  });

  it("refuses a new currency once there are payments", async () => {
    const b = await newBill();
    await pay(b, "10.00");
    const res = await edit(b, { currencyCode: "USD" });
    expect(res.status).toBe(400);
    expect((await get(b)).currencyCode).toBe("CAD");
  });

  it("moves the payments to the new vendor", async () => {
    const b = await newBill();
    const p = await pay(b, "10.00");
    const other = await api("POST", "resources/billVendors", { name: "Other Supplier" });
    expect((await edit(b, { vendorSourceId: other.sourceId })).status).toBe(200);
    expect((await api("GET", "resources/billPayments/" + p.sourceId)).vendorSourceId).toBe(
      other.sourceId,
    );
  });

  it("refuses an unknown vendor and a due date before the issue date", async () => {
    const b = await newBill();
    expect((await edit(b, { vendorSourceId: "999999" })).status).toBe(400);
    expect((await edit(b, { dueDate: "2026-11-01" })).status).toBe(400);
  });

  it("respects the lock date for the bill's date before and after the change", async () => {
    const locked = await newBill();
    const open = await newBill({ bill_number: "B-9", issue_date: "2026-12-05" });
    await api("PUT", "settings/accounting", { financialLockDate: "2026-11-30" });
    expect((await edit(locked, { amount: "500.00" })).status).toBe(409);
    expect((await get(locked)).amount).toBe("105.00");
    expect((await edit(open, { issueDate: "2026-11-15" })).status).toBe(409);
    expect((await get(open)).issueDate).toBe("2026-12-05");
    expect((await edit(open, { amount: "315.00", notes: "Still open" })).status).toBe(200);
  });

  it("lets the bill form correct a description after tax rates or compounding change", async () => {
    await api("POST", "resources/taxes", { name: "Local", amount: "10", compound: true });
    const bill = await newBill({
      issue_date: "2026-12-01",
      due_date: "2026-12-31",
      lines: [
        { description: "Parts", amount: "100", taxName: "GST", taxPercent: "4" },
        { description: "Tools", amount: "100", taxName: "GST", taxName2: "Local" },
      ],
    });
    await pay(bill, "52.00", "2026-11-10");
    await api("PUT", "settings/accounting", { financialLockDate: "2026-11-30" });
    app.sqlite.exec("UPDATE taxes SET compound = (name = 'GST')");
    const lines = billLinesFromRaw(
      bill.rawJson,
      bill.amount,
      [
        { name: "GST", percent: "5", compound: true },
        { name: "Local", percent: "10" },
      ],
      [],
      "CAD",
    );
    lines[0].description = "Replacement parts";
    const body = billLinesBody(lines, true);
    const result = await edit(bill, { lines: body });
    expect(result.status, JSON.stringify(result.json.error)).toBe(200);
    expect((await get(bill)).rawJson.lines).toEqual([
      { ...bill.rawJson.lines[0], description: "Replacement parts" },
      bill.rawJson.lines[1],
    ]);
    expect((await edit(bill, { lines: [{ ...body[0], taxPercent: "5" }, body[1]] })).status).toBe(
      409,
    );
  });

  it("refuses money edits on an open bill with a payment in the locked period", async () => {
    await api("POST", "resources/taxes", { name: "Field", amount: "10", recoverable: true });
    const bill = await api("POST", "resources/bills", {
      vendorSourceId: vendor.sourceId,
      bill_number: "B-LOCK",
      issue_date: "2026-12-01",
      due_date: "2026-12-31",
      currencyCode: "CAD",
      lines: [{ category: "Supplies", description: "Original", amount: "100.00" }],
    });
    const payment = await pay(bill, "55.00", "2026-11-10");
    await api("PUT", "settings/accounting", { financialLockDate: "2026-11-30" });

    const novCash = () => {
      const pl = runReport(app.db, "profit-loss", {
        start: "2026-11-01",
        end: "2026-11-30",
        currency: "CAD",
        method: "cash",
      });
      const tax = runReport(app.db, "tax-summary", {
        start: "2026-11-01",
        end: "2026-11-30",
        currency: "CAD",
        method: "cash",
      });
      return {
        expenses: pl.summaryCards?.find((c) => c.label === "Total Expenses")?.value,
        tax: tax.summaryCards?.find((c) => c.label === "Net Tax Owing")?.value,
      };
    };
    const before = novCash();
    expect(before).toEqual({ expenses: 55, tax: 0 });

    // Adding tax, changing amount, changing category, currency, vendor, draft or deleting are refused.
    const taxEdit = await edit(bill, {
      lines: [
        {
          category: "Supplies",
          description: "Original",
          amount: "100.00",
          taxName: "Field",
          taxPercent: 10,
        },
      ],
    });
    expect(taxEdit.status).toBe(409);
    expect(taxEdit.json.error).toContain(payment.sourceId);
    expect(taxEdit.json.error).toMatch(/Nov 10, 2026|2026-11-10/);
    expect(taxEdit.json.error).toContain("Settings → Accounting");

    expect((await edit(bill, { lines: [{ category: "Supplies", amount: "120.00" }] })).status).toBe(
      409,
    );
    expect((await edit(bill, { lines: [{ category: "Travel", amount: "100.00" }] })).status).toBe(
      409,
    );
    expect((await edit(bill, { currencyCode: "USD" })).status).toBe(409);
    expect((await edit(bill, { status: "draft" })).status).toBe(409);
    const otherVendor = await api("POST", "resources/billVendors", { name: "Other Supplier" });
    expect((await edit(bill, { vendorSourceId: otherVendor.sourceId })).status).toBe(409);
    expect((await app.request("DELETE", "/api/resources/bills/" + bill.sourceId)).status).toBe(409);
    expect(novCash()).toEqual(before);

    // Non-money edits (note, due date, bill number, line description) still work.
    expect(
      (
        await edit(bill, {
          notes: "Memo",
          dueDate: "2027-01-15",
          billNumber: "B-LOCK-2",
          lines: [{ category: "Supplies", description: "Clarified", amount: "100.00" }],
        })
      ).status,
    ).toBe(200);
    expect(novCash()).toEqual(before);

    // A bill whose payments are all after the lock date can still be edited.
    const openBill = await api("POST", "resources/bills", {
      vendorSourceId: vendor.sourceId,
      bill_number: "B-OPEN",
      issue_date: "2026-12-01",
      currencyCode: "CAD",
      lines: [{ category: "Supplies", amount: "100.00" }],
    });
    await pay(openBill, "55.00", "2026-12-05");
    expect(
      (
        await edit(openBill, {
          lines: [
            {
              category: "Supplies",
              amount: "100.00",
              taxName: "Field",
              taxPercent: 10,
            },
          ],
        })
      ).status,
    ).toBe(200);
  });

  it("keeps a line's saved compound tax order and total when editing after tax settings change", async () => {
    const qst = await api("POST", "resources/taxes", {
      name: "QST",
      amount: "10",
      recoverable: true,
      compound: true,
    });
    const bill = await newBill({
      bill_number: "B-CMP",
      issue_date: "2026-11-10",
      due_date: "2026-11-30",
      lines: [
        {
          description: "Parts",
          quantity: 1,
          unitCost: 100,
          taxName1: "GST",
          taxPercent1: "5",
          taxName2: "QST",
          taxPercent2: "10",
        },
      ],
    });
    expect(bill.amount).toBe("115.50");

    // Turn QST compound OFF: total and QST taxable purchases must stay 115.50 / 105.00.
    await api("PUT", `resources/taxes/${qst.sourceId}`, { compound: false });
    const resOff = await edit(bill, {
      notes: "Reviewed",
      lines: [
        {
          description: "Parts",
          quantity: 1,
          unitCost: 100,
          taxName1: "GST",
          taxPercent1: "5",
          taxName2: "QST",
          taxPercent2: "10",
          compoundedTax: true,
        },
      ],
    });
    expect(resOff.status).toBe(200);
    expect((await get(bill)).amount).toBe("115.50");

    // Even if GST becomes compound instead, the saved order (GST first, QST second) holds.
    const gst = (await api("GET", "resources/taxes")).find(
      (t: { name: string }) => t.name === "GST",
    );
    await api("PUT", `resources/taxes/${gst.sourceId}`, { compound: true });

    const res = await edit(bill, {
      notes: "Reviewed again",
      lines: [
        {
          description: "Parts",
          quantity: 1,
          unitCost: 100,
          taxName1: "GST",
          taxPercent1: "5",
          taxName2: "QST",
          taxPercent2: "10",
          compoundedTax: true,
        },
      ],
    });
    expect(res.status).toBe(200);
    const after = await get(bill);
    expect(after.amount).toBe("115.50");
    expect(after.rawJson.lines[0]).toMatchObject({
      tax_name1: "GST",
      tax_amount1: { amount: "5.00" },
      tax_name2: "QST",
      tax_amount2: { amount: "10.50" },
      compounded_tax: true,
    });

    const summary = runReport(app.db, "tax-summary", {
      start: "2026-11-01",
      end: "2026-11-30",
      currency: "CAD",
      method: "accrual",
    });
    const qstRow = summary.rows.find((r) => r.label === "QST");
    expect(qstRow?.cells[3]).toBe(105);
    expect(qstRow?.cells[4]).toBe(10.5);

    // Explicit compoundedTax: false also keeps the line non-compound even while GST is compound.
    const nonCompound = await edit(bill, {
      lines: [
        {
          description: "Parts",
          quantity: 1,
          unitCost: 100,
          taxName1: "GST",
          taxPercent1: "5",
          taxName2: "QST",
          taxPercent2: "10",
          compoundedTax: false,
        },
      ],
    });
    expect(nonCompound.status).toBe(200);
    const plain = await get(bill);
    expect(plain.amount).toBe("115.00");
    expect(plain.rawJson.lines[0].compounded_tax).toBeUndefined();
  });
});

describe("bills with several category lines", () => {
  it("totals each line's cost and tax, and keeps the lines", async () => {
    const b = await api("POST", "resources/bills", {
      vendorSourceId: vendor.sourceId,
      bill_number: "B-3",
      issue_date: "2026-11-08",
      lines: [
        { category: "Supplies", description: "Paper", amount: "100.00", taxName: "GST" },
        { category: "Travel", description: "Courier", amount: "40.00" },
        { category: "", description: "", amount: "" },
      ],
    });
    expect(b).toMatchObject({ amount: "145.00", outstandingAmount: "145.00" });
    expect(b.rawJson.category).toBe("Supplies");
    expect(b.rawJson.tax_amount).toEqual({ amount: "5.00", code: "CAD" });
    expect(b.rawJson.lines.map((l: Record<string, unknown>) => l.category)).toEqual([
      "Supplies",
      "Travel",
    ]);
    expect(payable()).toBe(145);
  });

  it("asks for lines when only the amount of a multi-line bill is sent", async () => {
    const b = await api("POST", "resources/bills", {
      vendorSourceId: vendor.sourceId,
      issue_date: "2026-11-08",
      lines: [
        { category: "Supplies", amount: "10.00" },
        { category: "Travel", amount: "20.00" },
      ],
    });
    expect((await edit(b, { amount: "50.00" })).status).toBe(400);
    expect((await edit(b, { notes: "Only the notes" })).status).toBe(200);
    expect((await get(b)).rawJson.lines).toHaveLength(2);
  });

  it("refuses a bill whose lines add up to nothing", async () => {
    const res = await app.request("POST", "/api/resources/bills", {
      vendorSourceId: vendor.sourceId,
      lines: [{ category: "Supplies", amount: "0" }],
    });
    expect(res.status).toBe(400);
  });
});

describe("vendor contact name", () => {
  it("keeps the primary contact sent as first and last names", async () => {
    const v = await api("POST", "resources/billVendors", {
      name: "Example Paper Supply",
      primary_contact_first_name: "Jane",
      primary_contact_last_name: "Doe",
    });
    expect(v.rawJson.primary_contact_name).toBe("Jane Doe");
    const w = await api("POST", "resources/billVendors", {
      name: "Example Ink Supply",
      contactName: "Jane Doe",
    });
    expect(w.rawJson.primary_contact_name).toBe("Jane Doe");
  });
});

describe("rate × qty on bill lines", () => {
  it("works out a line from its rate and quantity and keeps both", async () => {
    const b = await api("POST", "resources/bills", {
      vendorSourceId: vendor.sourceId,
      issue_date: "2026-11-08",
      lines: [
        { category: "Supplies", quantity: "3", unitCost: "12.50", taxName: "GST" },
        { category: "Travel", amount: "10.00" },
      ],
    });
    expect(b.amount).toBe("49.38");
    expect(b.rawJson.lines[0]).toMatchObject({
      quantity: "3",
      unit_cost: { amount: "12.50" },
      amount: { amount: "37.50" },
      tax_amount1: { amount: "1.88" },
    });
    expect(b.rawJson.lines[1]).toMatchObject({ quantity: "1", unit_cost: { amount: "10.00" } });
  });

  it("keeps a 3-decimal rate, so the saved total is the one the form showed", async () => {
    // The form (src/client/pages/bill-lines.ts) works this out as 37.04 + 50.00 + 1.85 = 88.89.
    const b = await api("POST", "resources/bills", {
      vendorSourceId: vendor.sourceId,
      issue_date: "2026-11-08",
      lines: [
        { category: "Supplies", quantity: "3", unitCost: "12.345", taxName: "GST" },
        { category: "Travel", quantity: "0.5", unitCost: "100" },
      ],
    });
    expect(b.rawJson.lines[0]).toMatchObject({
      unit_cost: { amount: "12.345" },
      amount: { amount: "37.04" },
      tax_amount1: { amount: "1.85" },
    });
    expect(b.amount).toBe("88.89");
  });
});

const money = (amount: string) => ({ amount, code: "CAD" });
function importBill(raw: Record<string, unknown>) {
  importDomainRecord(
    {
      sqlite: app.sqlite,
      importedAt: "2026-12-01T00:00:00.000Z",
      identity: {
        userSourceId: "1",
        businessSourceId: "1",
        accountSourceId: "1",
        baseCurrency: "CAD",
        timezone: "America/Vancouver",
      },
    },
    "bills",
    {
      id: 901,
      vendorid: vendor.sourceId,
      bill_number: "IMP-1",
      issue_date: "2026-11-05",
      due_date: "2026-12-05",
      currency_code: "CAD",
      vis_state: 0,
      amount: money("200.00"),
      tax_amount: money("10.00"),
      total_amount: money("210.00"),
      lines: [
        {
          description: "Toner",
          quantity: "4",
          unit_cost: money("50.00"),
          amount: money("200.00"),
          tax_name1: "GST",
          tax_percent1: "5",
          tax_amount1: money("10.00"),
        },
      ],
      ...raw,
    },
  );
  return api("GET", "resources/bills/901") as Promise<Bill>;
}

it("copies an imported line with a quantity, no rate and tax only on the bill", async () => {
  const bill = await importBill({
    lines: [{ description: "Paper", quantity: "4", amount: money("200.00") }],
  });
  const copy = await api("POST", `resources/bills/${bill.sourceId}/actions/duplicate`, {});
  expect(copy.amount).toBe("210.00");
  expect(copy.rawJson.lines[0]).toMatchObject({
    description: "Paper",
    quantity: "4",
    amount: money("200.00"),
    tax_amount1: money("10.00"),
  });
});

it("does not save a smaller bill when imported lines cannot account for its total", async () => {
  const bill = await importBill({
    lines: [{ amount: money("80.00") }, { amount: money("120.00") }],
  });
  const res = await app.request(
    "POST",
    `/api/resources/bills/${bill.sourceId}/actions/duplicate`,
    {},
  );
  expect(res.status).toBe(409);
  expect(res.json.error).toMatch(/enter.*manually/i);
  expect(await api("GET", "resources/bills")).toHaveLength(1);
});

describe("bill category identity", () => {
  const name = "Raw Materials";
  const line = { category: name, amount: "100.00", description: "Parts" };
  const rename = async () => {
    const cat = await api("POST", "resources/expenseCategories", { category: name, isCogs: true });
    const bill = await importBill({
      category: name,
      lines: [{ ...line, categoryid: cat.sourceId, amount: money("100.00") }],
      status: "unpaid",
      amount: money("100.00"),
      total_amount: money("100.00"),
      tax_amount: money("0.00"),
      paid: money("0.00"),
      outstanding: money("100.00"),
    });
    await api("PUT", "resources/expenseCategories/" + cat.sourceId, {
      category: "Direct materials",
    });
    return { bill, id: cat.sourceId as string };
  };

  function costs() {
    const pl = runReport(app.db, "profit-loss", {
      start: "2026-11-01",
      end: "2026-11-30",
      asOf: "2026-11-30",
      currency: "CAD",
      method: "accrual",
    });
    return ["Cost of Goods Sold", "Total Expenses", "Net Profit (CAD)"].map((label) =>
      Number(pl.summaryCards?.find((c) => c.label === label)?.value),
    );
  }

  it("keeps a renamed category on a name-only line save and an amount-only edit", async () => {
    const { bill, id } = await rename();
    expect(costs()).toEqual([100, 0, -100]);
    for (const body of [{ lines: [line] }, { amount: "100.00" }]) {
      expect((await edit(bill, body)).status).toBe(200);
      expect(costs()).toEqual([100, 0, -100]);
      expect((await get(bill)).rawJson.lines[0]!.categoryid).toBe(id);
    }
  });

  it("lets a caller deliberately replace and then clear a category", async () => {
    const { bill, id } = await rename();
    const other = await api("POST", "resources/expenseCategories", {
      category: name,
      isCogs: false,
    });
    expect((await edit(bill, { lines: [line] })).status).toBe(409);
    expect((await edit(bill, { lines: [{ ...line, categorySourceId: id }] })).status).toBe(200);
    expect(costs()).toEqual([100, 0, -100]);
    expect(
      (await edit(bill, { lines: [{ ...line, categorySourceId: other.sourceId }] })).status,
    ).toBe(200);
    expect(costs()).toEqual([0, 100, -100]);
    expect((await get(bill)).rawJson.lines[0]!.categoryid).toBe(other.sourceId);
    expect((await edit(bill, { category: null })).status).toBe(200);
    expect((await get(bill)).rawJson.lines[0]!.categoryid).toBeUndefined();
  });

  it("keeps an omitted category, rejects an unknown ID and accepts an explicit change by name", async () => {
    const { bill, id } = await rename();
    expect((await edit(bill, { lines: [{ amount: "100.00" }] })).status).toBe(200);
    expect((await edit(bill, { categorySourceId: "unknown" })).status).toBe(400);
    expect((await edit(bill, { categoryid: id, categorySourceId: "different" })).status).toBe(400);
    expect((await get(bill)).rawJson.lines[0]!.categoryid).toBe(id);
    expect(costs()).toEqual([100, 0, -100]);
    expect((await edit(bill, { lines: [{ ...line, category: "Overhead" }] })).status).toBe(200);
    expect(costs()).toEqual([0, 100, -100]);
  });

  it("refuses ambiguous names instead of assigning IDs by line position", async () => {
    const b = await importBill({
      lines: [
        { ...line, categoryid: 7 },
        { ...line, categoryid: 8 },
      ],
    });
    const response = await edit(b, { lines: [line, line] });
    expect(response.status).toBe(409);
    expect(response.json.error).toContain("categorySourceId");
    expect(response.json.code).toBe("bill_category_required");
    const missing = await edit(b, { lines: [{ amount: "100.00" }, { amount: "100.00" }] });
    expect(missing.status).toBe(409);
    expect(missing.json.code).toBe("bill_category_required");
    expect((await get(b)).rawJson.lines.map((l) => l.categoryid)).toEqual([7, 8]);
    expect(
      (
        await edit(b, {
          lines: [
            { ...line, categorySourceId: "8" },
            { ...line, categorySourceId: "7" },
          ],
        })
      ).status,
    ).toBe(200);
    expect((await get(b)).rawJson.lines.map((l) => l.categoryid)).toEqual(["8", "7"]);
  });

  it("binds a new bill to an existing category so renaming alone leaves costs alone", async () => {
    const cat = await api("POST", "resources/expenseCategories", { category: name, isCogs: true });
    await newBill({ lines: [line] });
    expect(costs()).toEqual([100, 0, -100]);
    await api("PUT", "resources/expenseCategories/" + cat.sourceId, {
      category: "Direct materials",
    });
    expect(costs()).toEqual([100, 0, -100]);
  });
});

describe("bills imported from FreshBooks", () => {
  it("keeps each line's quantity and unit cost when edited", async () => {
    const b = await importBill({
      status: "unpaid",
      paid: money("0.00"),
      outstanding: money("210.00"),
    });
    // An edit that doesn't touch the money keeps the lines as they are.
    expect((await edit(b, { notes: "Checked" })).status).toBe(200);
    expect((await get(b)).rawJson.lines[0]).toMatchObject({
      quantity: "4",
      unit_cost: { amount: "50.00" },
    });
    // The edit form sends every line back with its rate and qty.
    expect(
      (
        await edit(b, {
          lines: [{ description: "Toner", quantity: "5", unitCost: "50.00", taxName: "GST" }],
        })
      ).status,
    ).toBe(200);
    const after = await get(b);
    expect(after.amount).toBe("262.50");
    expect(after.rawJson.lines[0]).toMatchObject({
      quantity: "5",
      unit_cost: { amount: "50.00" },
      amount: { amount: "250.00" },
    });
    // A new tax sent the old way (no lines) keeps the line's qty and rate.
    expect((await edit(b, { tax: "12.50" })).status).toBe(200);
    expect((await get(b)).rawJson.lines[0]).toMatchObject({ quantity: "5" });
  });

  it("keeps a bill FreshBooks says is paid as paid, also after an edit", async () => {
    const b = await importBill({
      status: "paid",
      paid: money("210.00"),
      outstanding: money("0.00"),
    });
    expect(b).toMatchObject({ status: "paid", paidAmount: "210.00", outstandingAmount: "0.00" });
    expect((await edit(b, { notes: "Paid in FreshBooks", billNumber: "IMP-1A" })).status).toBe(200);
    expect(await get(b)).toMatchObject({
      status: "paid",
      paidAmount: "210.00",
      outstandingAmount: "0.00",
      billNumber: "IMP-1A",
    });
    // A bigger total leaves the difference owed; the total can't go below what FreshBooks paid.
    expect((await edit(b, { amount: "260.00" })).status).toBe(200);
    expect(await get(b)).toMatchObject({ status: "partial", outstandingAmount: "50.00" });
    expect((await edit(b, { amount: "100.00" })).status).toBe(400);
    // Paying the rest settles it.
    await pay(b, "50.00");
    expect(await get(b)).toMatchObject({ status: "paid", outstandingAmount: "0.00" });
  });

  it("keeps it paid, and refuses a payment beyond what FreshBooks says was paid (#233)", async () => {
    const b = await importBill({
      status: "paid",
      paid: money("210.00"),
      outstanding: money("0.00"),
    });
    await expect(pay(b, "0.01")).rejects.toThrow(/already paid in full/);
    expect(await get(b)).toMatchObject({ status: "paid", paidAmount: "210.00" });
  });

  it("counts imported payments as payments, not twice", async () => {
    const b = await importBill({
      status: "partial",
      paid: money("60.00"),
      outstanding: money("150.00"),
    });
    importDomainRecord(
      {
        sqlite: app.sqlite,
        importedAt: "2026-12-01T00:00:00.000Z",
        identity: {
          userSourceId: "1",
          businessSourceId: "1",
          accountSourceId: "1",
          baseCurrency: "CAD",
          timezone: "America/Vancouver",
        },
      },
      "billPayments",
      {
        id: 77,
        billid: 901,
        vendorid: vendor.sourceId,
        amount: money("60.00"),
        date: "2026-11-10",
        type: "Cash",
        vis_state: 0,
      },
    );
    expect((await edit(b, { notes: "Checked" })).status).toBe(200);
    expect(await get(b)).toMatchObject({
      status: "partial",
      paidAmount: "60.00",
      outstandingAmount: "150.00",
    });
  });
});
