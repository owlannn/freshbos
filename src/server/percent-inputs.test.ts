/**
 * A percent sent as "12,5" or "5%" is refused with the field's name, on create and on edit, instead of
 * being saved as 0. And a currency sent as "usd" is saved as USD, so a client has one USD balance.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { clients, expenses, invoices } from "../db/schema";
import { recomputeClientBalances } from "./repositories/resources";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

type Row = Record<string, any>;

let app: ReturnType<typeof createTestApp>;
let clientSourceId: string;
let vendorSourceId: string;

const post = (path: string, body: Row) => app.request("POST", `/api/${path}`, body);
const put = (path: string, body: Row) => app.request("PUT", `/api/${path}`, body);
async function made(path: string, body: Row): Promise<Row> {
  const res = await post(path, body);
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.data;
}

beforeAll(async () => {
  app = createTestApp();
  await post("setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  clientSourceId = (await made("resources/clients", { organization: "Acme Inc." })).sourceId;
  vendorSourceId = (await made("resources/billVendors", { name: "Paper Co." })).sourceId;
});
afterAll(() => app.close());

const line = { name: "Work", description: "Work", qty: 1, unitCost: 100, taxName1: "GST" };
const record = (path: string): Row =>
  path === "resources/bills"
    ? { vendorSourceId, issueDate: "2026-06-01", lines: [line] }
    : path === "expenses"
      ? { vendor: "Shop", amount: "100", date: "2026-06-01" }
      : { clientSourceId, frequency: "m", lines: [line] };

const DOCUMENTS = [
  "resources/invoices",
  "resources/estimates",
  "resources/creditNotes",
  "resources/recurringProfiles",
];

/** Every percent a record takes, by the names the code reads it under. */
const FIELDS: Array<[path: string, field: string]> = [
  ...DOCUMENTS.flatMap((path) =>
    ["discountPercent", "discount_percent", "discountValue", "discount_value"].map(
      (field): [string, string] => [path, field],
    ),
  ),
  ["resources/invoices", "depositPercent"],
  ["resources/estimates", "depositPercent"],
  ["resources/invoices", "depositPercentage"],
  ["resources/estimates", "depositPercentage"],
  ["resources/expenses", "markupPercent"],
  ["resources/expenses", "markup_percent"],
  ["expenses", "markupPercent"],
  ["expenses", "taxPercent1"],
  ["expenses", "taxPercent2"],
  ["resources/bills", "taxPercent"],
  ["resources/bills", "tax_percent"],
  ["resources/bills", "taxPercent1"],
  ["resources/bills", "tax_percent1"],
];
const LINE_FIELDS: Array<[path: string, field: string]> = [
  ...DOCUMENTS.flatMap((path) =>
    [
      "taxPercent1",
      "taxPercent2",
      "taxRate1",
      "taxRate2",
      "tax_rate_1",
      "tax_rate_2",
      "taxAmount1",
      "taxAmount2",
      "unitCostAmount",
    ].map((field): [string, string] => [path, field]),
  ),
  ...[
    "taxPercent",
    "taxPercent1",
    "taxPercent2",
    "taxRate1",
    "taxRate2",
    "tax_percent",
    "tax_percent1",
    "tax_percent2",
  ].map((field): [string, string] => ["resources/bills", field]),
];
const UNREADABLE = ["12,5", "5%", "abc"];

describe("an amount that can't be kept as sent", () => {
  it("is refused as an item's rate, on create and on edit", async () => {
    const item = await made("resources/items", { name: "Logo", unitCost: "12.5055" });
    expect(item.unitCostAmount).toBe("12.5055");
    for (const field of ["unitCostAmount", "unitCost", "rate"])
      for (const value of ["12,50", "abc", "1000000000", { amount: "12,50" }, { value: "12.50" }]) {
        const why = `${field} ${JSON.stringify(value)}`;
        expect((await post("resources/items", { name: "Logo", [field]: value })).status, why).toBe(
          400,
        );
        expect(
          (await put(`resources/items/${item.sourceId}`, { [field]: value })).status,
          why,
        ).toBe(400);
      }
    // No rate is still no charge.
    expect((await made("resources/items", { name: "Free", unitCost: "" })).unitCostAmount).toBe(
      "0.00",
    );
  });

  it("is refused as a bank line's amount, on create as on edit", async () => {
    const bank = await made("resources/bankConnections", {
      institutionName: "Example Bank",
      currencyCode: "USD",
    });
    const row = { bankConnectionSourceId: bank.sourceId, date: "2026-06-02", merchant: "Shop" };
    const kept = await made("resources/bankTransactions", { ...row, amount: "-12.50" });
    expect(kept.amount).toBe("-12.50");
    for (const [amount, currencyCode] of [
      ["1.005", "USD"],
      ["1.250", "JPY"],
      ["1.2345", "KWD"],
      ["", "USD"],
      ["1,250", "USD"],
      [null, "USD"],
    ]) {
      const why = `${amount} ${currencyCode}`;
      const res = await post("resources/bankTransactions", { ...row, amount, currencyCode });
      expect(res.status, why).toBe(400);
      const edit = await put(`resources/bankTransactions/${kept.sourceId}`, {
        amount,
        currencyCode,
      });
      expect(edit.status, why).toBe(400);
    }
  });
});

describe("a percent that can't be read", () => {
  it.each(FIELDS)("%s refuses %s", async (path, field) => {
    const body = path === "resources/expenses" ? record("expenses") : record(path);
    for (const value of UNREADABLE) {
      const res = await post(path, { ...body, [field]: value });
      expect(res.status, value).toBe(400);
      expect(res.json.error).toContain(field);
    }
  });

  it.each(LINE_FIELDS)("%s refuses %s on a line", async (path, field) => {
    for (const value of UNREADABLE) {
      const body = record(path);
      const good = body.lines[0];
      const res = await post(path, { ...body, lines: [good, { ...good, [field]: value }] });
      expect(res.status, value).toBe(400);
      expect(res.json.error).toContain(`lines.1.${field}`);
    }
  });

  it("is refused in FreshBooks' discount shape and in linesJson", async () => {
    const invoice = await post("resources/invoices", {
      ...record("resources/invoices"),
      discount: { rate: "12,5", type: "percent" },
    });
    expect(invoice.status).toBe(400);
    expect(invoice.json.error).toContain("discount.rate");
    const { lines, ...template } = record("resources/recurringProfiles");
    const res = await post("resources/recurringProfiles", {
      ...template,
      linesJson: [{ ...lines[0], taxPercent1: "5%" }],
    });
    expect(res.status).toBe(400);
    expect(res.json.error).toContain("lines.0.taxPercent1");
  });

  it("leaves the record as it was when an edit is refused", async () => {
    const invoice = await made("resources/invoices", {
      clientSourceId,
      lines: [{ ...line, taxPercent1: 5 }],
      discountPercent: 20,
      depositPercent: 25,
    });
    expect(invoice).toMatchObject({ amount: "84.00", rawJson: { depositPercent: 25 } });
    const path = `resources/invoices/${invoice.sourceId}`;
    for (const edit of [
      { discountPercent: "5%" },
      { depositPercent: "12,5" },
      { lines: [{ ...line, taxPercent1: "5%" }] },
    ])
      expect((await put(path, edit)).status, JSON.stringify(edit)).toBe(400);
    const expense = await made("expenses", { ...record("expenses"), markupPercent: 10 });
    expect((await put(`expenses/${expense.sourceId}`, { markupPercent: "12,5" })).status).toBe(400);
    const bulk = await post("expenses/bulk-update", {
      sourceIds: [expense.sourceId],
      changes: { taxName1: "GST", taxPercent1: "5%" },
    });
    expect(bulk.status).toBe(400);

    expect((await app.request("GET", `/api/${path}`)).json.data).toMatchObject({
      amount: "84.00",
      rawJson: { depositPercent: 25, depositAmount: 21 },
    });
    const after = await app.request("GET", `/api/expenses/${expense.sourceId}`);
    expect(Number(after.json.data.expense.markup_percent)).toBe(10);
  });
});

describe("a percent that can be read", () => {
  it.each(["resources/bills", "resources/expenses"])(
    "reads the amount inside a percentage object on %s",
    async (path) => {
      const body = (rate: string) => {
        const tax = { taxName1: "GST", taxPercent1: { amount: rate } };
        return path === "resources/bills"
          ? { ...record(path), lines: [{ ...line, ...tax }] }
          : { ...record("expenses"), taxInclusive: false, ...tax };
      };
      const created = await made(path, body("5"));
      expect(created.amount).toBe("105.00");
      const edited = await put(`${path}/${created.sourceId}`, body("7"));
      expect(edited.json.data.amount).toBe("107.00");
    },
  );

  it.each([
    [12.5, "87.50"],
    ["12.5", "87.50"],
    [" 12.5 ", "87.50"],
    [".5", "99.50"],
    ["5.", "95.00"],
    [{ amount: "12.5" }, "87.50"],
    [0, "100.00"],
    ["0", "100.00"],
    ["", "100.00"],
    [null, "100.00"],
  ])("as a discount, %j makes 100.00 %s", async (discountPercent, amount) => {
    const sent = { clientSourceId, lines: [{ ...line, taxName1: null }], discountPercent };
    const invoice = await made("resources/invoices", sent);
    expect(invoice.amount).toBe(amount);
    // On an edit too, where a blank clears it.
    const other = await made("resources/invoices", { ...sent, discountPercent: 20 });
    const edited = await put(`resources/invoices/${other.sourceId}`, { discountPercent });
    expect(edited.json.data.amount).toBe(amount);
  });

  it.each([5, "5", ".5", "5.", "", null])("as a line's tax, %j is read", async (taxPercent1) => {
    const tax = Number(taxPercent1 ?? 0);
    const lines = [{ ...line, taxPercent1 }];
    for (const [path, body] of [
      ["resources/invoices", { clientSourceId, lines }],
      ["resources/bills", { ...record("resources/bills"), lines }],
    ] as const)
      expect(Number((await made(path, body)).amount), path).toBe(100 + tax);
  });
});

describe("a currency in small letters", () => {
  it("bills and edits an older usd expense in USD", async () => {
    const expense = await made("resources/expenses", {
      ...record("expenses"),
      clientSourceId,
      currencyCode: "USD",
      billable: true,
    });
    app.db
      .update(expenses)
      .set({ currencyCode: "usd" })
      .where(eq(expenses.sourceId, expense.sourceId))
      .run();
    await made("resources/invoices", {
      clientSourceId,
      currencyCode: "USD",
      lines: [{ ...line, expenseSourceId: expense.sourceId }],
    });
    const path = `resources/expenses/${expense.sourceId}`;
    const edit = await put(path, { currencyCode: "usd", notes: "Updated" });
    expect(edit.status, JSON.stringify(edit.json)).toBe(200);
    expect(edit.json.data.currencyCode).toBe("USD");
    expect((await put(path, { currencyCode: "EUR" })).status).toBe(409);
  });

  it.each([
    ...DOCUMENTS,
    "resources/bills",
    "resources/items",
    "resources/clients",
    "resources/payments",
  ])("is saved in capitals on %s", async (path) => {
    const body =
      path === "resources/items"
        ? { name: "Thing", unitCost: "5" }
        : path === "resources/clients"
          ? { organization: "Globex" }
          : path === "resources/payments"
            ? {
                invoiceSourceId: (
                  await made("resources/invoices", {
                    ...record("resources/invoices"),
                    status: "sent",
                  })
                ).sourceId,
                date: "2026-06-02",
                amount: "10",
              }
            : record(path);
    const codes = (row: Row) => JSON.stringify(row).match(/"(usd|eur)"/g);
    const created = await made(path, { ...body, currencyCode: "usd" });
    expect(codes(created)).toBeNull();
    expect(JSON.stringify(created)).toContain('"USD"');
    if (path === "resources/creditNotes" || path === "resources/payments") return;
    const edited = await put(`${path}/${created.sourceId}`, { currencyCode: " eur " });
    expect(edited.status, JSON.stringify(edited.json)).toBe(200);
    expect(codes(edited.json.data)).toBeNull();
    expect(JSON.stringify(edited.json.data)).toContain('"EUR"');
  });

  it("gives a client one balance per currency, older records included", async () => {
    const { sourceId: ownerId } = await made("resources/clients", { organization: "Two of them" });
    for (const currencyCode of ["usd", "USD"])
      await made("resources/invoices", {
        clientSourceId: ownerId,
        currencyCode,
        status: "sent",
        lines: [{ ...line, taxName1: null, unitCost: 14 }],
      });
    const balance = () =>
      app.db.select().from(clients).where(eq(clients.sourceId, ownerId)).get()!
        .outstandingBalanceJson;
    expect(balance()).toEqual([{ amount: { amount: "28.00", code: "USD" } }]);

    // Saved before codes were put in capitals.
    const [first] = app.db
      .select()
      .from(invoices)
      .where(eq(invoices.clientSourceId, ownerId))
      .all();
    app.db
      .update(invoices)
      .set({ currencyCode: "usd" })
      .where(eq(invoices.sourceId, first.sourceId))
      .run();
    recomputeClientBalances(app.db, ownerId);
    expect(balance()).toEqual([{ amount: { amount: "28.00", code: "USD" } }]);
  });

  it("follows an older client's into capitals, and leaves codes it doesn't know alone", async () => {
    app.db
      .update(clients)
      .set({ currencyCode: "eur" })
      .where(eq(clients.sourceId, clientSourceId))
      .run();
    expect((await made("resources/invoices", record("resources/invoices"))).currencyCode).toBe(
      "EUR",
    );
    const custom = { ...record("resources/invoices"), currencyCode: "XYZ" };
    expect((await made("resources/invoices", custom)).currencyCode).toBe("XYZ");
  });
});
