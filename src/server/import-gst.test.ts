// Regression test for #174, contributed by the issue reporter (prepared with Codex): an imported
// single-rate invoice keeps its source net, gross and GST whichever rounding produced the total.
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";

import { importDomainRecord } from "../importers";
import { copiedInvoiceSettings, copyLines } from "../client/pages/documents/line-taxes";
import { mapRawLinesToPaperLines } from "../client/pages/forms";
import { computeDocumentTotals } from "../client/pages/documents/totals";
import {
  creditDraftToApiLines,
  creditNoteToDrafts,
} from "../client/pages/documents/credit-note-lines";
let app: ReturnType<typeof createTestApp>;
const cents = (n: unknown) => {
  if (n == null || !Number.isFinite(Number(n))) throw Error("Missing monetary value");
  return Math.round(Number(n) * 100) || 0;
};
async function api(method: string, path: string, body?: unknown) {
  const { status, json } = await app.request(method, "/api/" + path, body);
  if (status < 200 || status >= 300)
    throw Error(method + " " + path + " " + status + " " + json.error);
  return json.data;
}
const create = (what: string, body: unknown) => api("POST", "resources/" + what, body);

beforeEach(async () => {
  app = createTestApp(
    {},
    {
      fetch: async () => {
        throw Error("No network");
      },
    },
  );
  await api("POST", "setup", {
    business: {
      name: "Example Store",
      currency: "CAD",
      country: "CA",
      timezone: "America/Vancouver",
      province: "British Columbia",
      locale: "en-CA",
    },
    owner: TEST_OWNER,
  });
  await create("taxes", { name: "GST", amount: "5", recoverable: true });
});
afterEach(() => app.close());
const endDec = "2026-12-31";
const report = (kind: string, end: string, start = "2026-11-01", method = "accrual") =>
  runReport(app.db, kind, { currency: "CAD", method, start, end, asOf: end });
function card(r: ReturnType<typeof runReport>, label: string) {
  return cents(r.summaryCards?.find((c) => c.label === label)?.value);
}

const money = (cents: number) => ({ amount: (cents / 100).toFixed(2), code: "CAD" });
for (const [unit, tax] of [
  [1010, 102],
  [1010, 101],
  [1009, 100],
  [1009, 101],
]) {
  it("preserves two " + unit + " cent lines and " + tax + " cents GST", () => {
    const net = unit * 2;
    const gross = net + tax;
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
      "invoices",
      {
        id: 1,
        invoiceid: 1,
        invoice_number: "TEST01",
        create_date: "2026-11-01",
        due_date: "2026-11-30",
        vis_state: 0,
        status: 2,
        v3_status: "sent",
        currency_code: "CAD",
        discount_value: "0",
        discount_total: money(0),
        amount: money(gross),
        paid: money(0),
        outstanding: money(gross),
        lines: [1, 2].map((lineid) => ({
          lineid,
          invoiceid: 1,
          qty: "1",
          name: "Example " + lineid,
          unit_cost: money(unit),
          amount: money(unit),
          taxName1: "GST",
          taxAmount1: "5",
          taxAmount2: "0",
          compounded_tax: false,
        })),
      },
    );
    const tb = report("trial-balance", endDec);
    function balance(name: string) {
      const row = tb.rows.find((r) => r.label.startsWith(name + " ("));
      return cents(row?.cells[1]) - cents(row?.cells[2]);
    }
    const summary = report("tax-summary", endDec);
    const actual = {
      receivable: balance("Accounts Receivable"),
      liability: -balance("Sales Taxes Payable"),
      gst: card(summary, "Taxes Billed (Sales)"),
      income: card(report("profit-loss", endDec), "Total Income"),
      taxable: cents(summary.rows.find((r) => r.label === "GST")?.cells[1]),
    };
    const expected = { receivable: gross, liability: tax, gst: tax, income: net, taxable: net };
    expect(actual, JSON.stringify({ actual, expected })).toEqual(expected);
  });
}

// BosBooks's own cases for #174: when the source total isn't explained by one tax rounded per line
// or on the combined base, the tax stays what the rates charge and the difference is its own line.
function importLines(gross: number, lines: Array<{ unit: number; tax: string; rate: string }>) {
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
    "invoices",
    {
      id: 2,
      invoiceid: 2,
      invoice_number: "TEST02",
      create_date: "2026-11-01",
      due_date: "2026-11-30",
      vis_state: 0,
      status: 2,
      v3_status: "sent",
      currency_code: "CAD",
      discount_value: "0",
      discount_total: money(0),
      amount: money(gross),
      paid: money(0),
      outstanding: money(gross),
      lines: lines.map((l, i) => ({
        lineid: i + 1,
        invoiceid: 2,
        qty: "1",
        name: "Example " + (i + 1),
        unit_cost: money(l.unit),
        amount: money(l.unit),
        taxName1: l.tax,
        taxAmount1: l.rate,
        taxAmount2: "0",
        compounded_tax: false,
      })),
    },
  );
  const tb = report("trial-balance", endDec);
  const balance = (name: string) => {
    const row = tb.rows.find((r) => r.label.startsWith(name + " ("));
    return cents(row?.cells[1]) - cents(row?.cells[2]);
  };
  const summary = report("tax-summary", endDec);
  const stored = app.sqlite
    .prepare("SELECT name, amount FROM invoice_lines WHERE invoice_source_id = '2' ORDER BY id")
    .all() as Array<{ name: string; amount: string }>;
  return {
    receivable: balance("Accounts Receivable"),
    taxBilled: card(summary, "Taxes Billed (Sales)"),
    income: card(report("profit-loss", endDec), "Total Income"),
    lines: stored.map((l) => [l.name, cents(l.amount)]),
  };
}

it("records a mixed-rate rounding difference as its own line, not in tax", async () => {
  await create("taxes", { name: "PST", amount: "7", recoverable: true });
  // Per line: 5% of 10.10 = 0.51 (×2) and 7% of 10.10 = 0.71 → 1.73 of tax. Each tax rounded once:
  // 1.01 + 0.71 = 1.72. The source says 1.71.
  const lines = [
    { unit: 1010, tax: "GST", rate: "5" },
    { unit: 1010, tax: "GST", rate: "5" },
    { unit: 1010, tax: "PST", rate: "7" },
  ];
  expect(importLines(3030 + 171, lines)).toEqual({
    receivable: 3201,
    taxBilled: 173,
    income: 3028,
    lines: [
      ["Example 1", 1010],
      ["Example 2", 1010],
      ["Example 3", 1010],
      ["Rounding difference", -2],
    ],
  });
});

it("keeps a difference no rounding explains out of tax, on an import difference line", () => {
  const lines = [
    { unit: 1010, tax: "GST", rate: "5" },
    { unit: 1010, tax: "GST", rate: "5" },
  ];
  expect(importLines(2020 + 102 + 500, lines)).toEqual({
    receivable: 2622,
    taxBilled: 102,
    income: 2520,
    lines: [
      ["Example 1", 1010],
      ["Example 2", 1010],
      ["Import difference", 500],
    ],
  });
});

it("adds no line when the lines and their taxes make the total", () => {
  const lines = [
    { unit: 1010, tax: "GST", rate: "5" },
    { unit: 1010, tax: "GST", rate: "5" },
  ];
  expect(importLines(2122, lines).lines).toHaveLength(2);
});

// #1273: the report has the tax that is on the invoices, also with two taxes or an untaxed line.
const line = (unit: number, tax: Record<string, unknown> = {}) => ({
  qty: "1",
  unit_cost: money(unit),
  amount: money(unit),
  taxAmount1: "0",
  taxAmount2: "0",
  compounded_tax: false,
  ...tax,
});
const gst = { taxName1: "GST", taxAmount1: "5" };
const both = { ...gst, taxName2: "PST", taxAmount2: "7" };
const switched = { taxName1: "PST", taxAmount1: "7", taxName2: "GST", taxAmount2: "5" };
const qst = { ...gst, taxName2: "QST", taxAmount2: "7.5", compounded_tax: true };

function importRecord(endpoint: string, record: Record<string, unknown>) {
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
    endpoint,
    record,
  );
}

function importDocument(endpoint: string, gross: number, lines: unknown[], discount = 0) {
  importRecord(endpoint, {
    id: 3,
    invoiceid: 3,
    creditid: 3,
    credit_type: "goodwill",
    create_date: "2026-11-01",
    vis_state: 0,
    status: endpoint === "invoices" ? 2 : "created",
    v3_status: "sent",
    currency_code: "CAD",
    discount_total: money(discount),
    amount: money(gross),
    paid: money(0),
    outstanding: money(gross),
    lines,
  });
  return Object.fromEntries(
    report("tax-summary", endDec)
      .rows.filter((r) => r.kind === "line")
      .map((r) => [r.label, [cents(r.cells[1]), cents(r.cells[2])]]),
  );
}

it.each([
  // Per line this would be 1.02 + 1.42; once per tax it is 1.01 + 1.41, as in the total.
  ["two taxes", 2020 + 242, [line(1010, both), line(1010, both)], { GST: 101, PST: 141 }],
  [
    "taxes in another order",
    2020 + 242,
    [line(1010, both), line(1010, switched)],
    { GST: 101, PST: 141 },
  ],
  ["an untaxed line", 3020 + 101, [line(1010, gst), line(1010, gst), line(1000)], { GST: 101 }],
  ["a negative line", 1520 + 76, [line(1010, gst), line(1010, gst), line(-500, gst)], { GST: 76 }],
  // 7.5% of 20.20 + 1.01 = 1.59; per line 1.02 + 1.60.
  ["a compound tax", 2020 + 260, [line(1010, qst), line(1010, qst)], { GST: 101, QST: 159 }],
])("keeps the tax of an imported invoice with %s", (_, gross, lines, taxes) => {
  const summary = importDocument("invoices", gross, lines);
  expect(Object.fromEntries(Object.entries(summary).map(([k, v]) => [k, v[1]]))).toEqual(taxes);
  const stored = app.sqlite.prepare("SELECT count(*) AS n FROM invoice_lines").get();
  expect(stored).toEqual({ n: lines.length });
});

it("keeps the calculated percentage deposit when an imported estimate is sent back", async () => {
  importRecord("estimates", {
    id: 3,
    estimateid: 3,
    vis_state: 0,
    create_date: "2026-11-01",
    deposit_percentage: "25",
    amount: money(100000),
    lines: [line(100000)],
  });
  const path = "resources/estimates/3";
  const saved = await api("GET", path);
  expect(saved.depositAmount).toBe("250.00");
  await api("PUT", path, saved);
  const edited = await api("PUT", path, { lines: [{ name: "Work", qty: 1, unitCost: 2000 }] });
  expect(edited.depositAmount).toBe("500.00");
});

it("keeps an imported credit's compound tax when editing a returned line", async () => {
  importDocument("creditNotes", 4515, [line(4000, qst)]);
  const path = "resources/creditNotes/3";
  const { lines } = await api("GET", path);
  expect(lines[0]).toMatchObject({
    taxRate1: "5",
    taxRate2: "7.5",
    compoundedTax: true,
    taxAmount1: "2.00",
    taxAmount2: "3.15",
  });
  const edited = await api("PUT", path, { lines: [{ ...lines[0], qty: 2 }] });
  expect(edited.amount).toBe("90.30");
});

it("keeps tax rounded once when editing an imported credit's description", async () => {
  importDocument("creditNotes", 2280, [line(1010, qst), line(1010, qst)]);
  const path = "resources/creditNotes/3";
  const drafts = creditNoteToDrafts(await api("GET", path));
  expect(drafts).toHaveLength(2);
  drafts[0].description = "Returned item";
  await api("PUT", path, { lines: creditDraftToApiLines(drafts, "CAD") });
  expect((await api("GET", path)).amount).toBe("22.80");
});

it("credits an invoice whose line IDs sort differently from the import", async () => {
  importDocument("invoices", 2121, [
    line(1010, { ...gst, lineid: 2 }),
    line(1010, { ...gst, lineid: 1 }),
  ]);
  const credit = await create("creditNotes", { invoiceSourceId: "3" });
  expect(credit.amount).toBe("21.21");
});

it("duplicates invoices and credits with their original tax rounding", async () => {
  importDocument("invoices", 2121, [line(1010, gst), line(1010, gst)]);
  const invoice = await api("GET", "resources/invoices/3");
  const fromForm = await create("invoices", {
    ...copiedInvoiceSettings(invoice, invoice.rawJson),
    lines: copyLines(invoice.rawJson.lines),
  });
  const copy = await api("POST", "resources/invoices/3/actions/duplicate", {});
  const credit = await create("creditNotes", { invoiceSourceId: "3" });
  const copyCredit = await api(
    "POST",
    `resources/creditNotes/${credit.sourceId}/actions/duplicate`,
    {},
  );
  expect([fromForm.amount, copy.amount, copyCredit.amount]).toEqual(["21.21", "21.21", "21.21"]);
});

it.each(["false", "0"])(
  "shows a saved invoice with compounded_tax %j before taxes load",
  async (flag) => {
    importDocument("invoices", 11200, [line(10000, { ...both, compounded_tax: flag })]);
    const invoice = await api("GET", "resources/invoices/3");
    const lines = mapRawLinesToPaperLines(invoice.rawJson);
    expect(computeDocumentTotals(lines).total).toBe(Number(invoice.amount));
  },
);

it("keeps a string false tax flag when editing or duplicating an imported credit", async () => {
  importDocument("creditNotes", 11200, [line(10000, { ...both, compounded_tax: "false" })]);
  const path = "resources/creditNotes/3";
  const copy = await api("POST", path + "/actions/duplicate", {});
  const drafts = creditNoteToDrafts(await api("GET", path));
  const edit = await api("PUT", path, { lines: creditDraftToApiLines(drafts, "CAD") });
  expect([copy.amount, edit.amount]).toEqual(["112.00", "112.00"]);
});

it("duplicates an imported credit at its original rates", async () => {
  importDocument("creditNotes", 2280, [line(1010, qst), line(1010, qst)]);
  const copy = await api("POST", "resources/creditNotes/3/actions/duplicate", {});
  expect(copy.amount).toBe("22.80");
});

it("keeps imported compounding on a duplicate even without a current tax setting", async () => {
  importDocument("invoices", 2282, [line(1010, qst), line(1010, qst)]);
  const invoice = await api("GET", "resources/invoices/3");
  const copy = await create("invoices", { lines: copyLines(invoice.rawJson.lines) });
  expect(copy.amount).toBe("22.82");
});

it("reads the taxes of an imported credit note as rates, not dollars", () => {
  expect(importDocument("creditNotes", 112_000, [line(100_000, both)])).toEqual({
    GST: [-100_000, -5000],
    PST: [-100_000, -7000],
  });
});

it("keeps an imported credit's own line base and tax even when its total differs", () => {
  expect(importDocument("creditNotes", 10499, [line(10000, gst)])).toEqual({ GST: [-10000, -500] });
});

it("credits the taxable base and tax when a credit line only gives unit cost", () => {
  expect(
    importDocument("creditNotes", 4200, [
      { unit_cost: money(1000), ...gst },
      { unit_cost: money(2000), qty: "1.5", ...gst },
    ]),
  ).toEqual({ GST: [-4000, -200] });
});

it("applies an invoice discount to the sale before tax and leaves the late fee alone", () => {
  const lines = [line(10000, gst), { ...line(1000), name: "Late Fee" }];
  expect(importDocument("invoices", 10450, lines, 1000)).toEqual({ GST: [9000, 450] });
  expect(app.sqlite.prepare("SELECT count(*) AS n FROM invoice_lines").get()).toEqual({ n: 2 });
});

it("counts expense tax in the expense currency when its amount has no code", () => {
  importRecord("expenses", {
    id: 4,
    date: "2026-11-01",
    currency_code: "USD",
    amount: "105.00",
    taxName1: "GST",
    taxPercent1: "5",
    taxAmount1: { amount: "5.00", code: "USD" },
  });
  const usd = runReport(app.db, "tax-summary", {
    currency: "USD",
    start: "2026-11-01",
    end: endDec,
  });
  expect(card(usd, "Taxes Paid (Expenses)")).toBe(500);
  expect(card(report("tax-summary", endDec), "Taxes Paid (Expenses)")).toBe(0);
});

it("drops a removed second expense tax on re-import", () => {
  const expense = {
    id: 4,
    date: "2026-11-01",
    amount: money(11200),
    taxName1: "GST",
    taxPercent1: "5",
    taxAmount1: money(500),
  };
  const paid = () => card(report("tax-summary", endDec), "Taxes Paid (Expenses)");
  importRecord("expenses", {
    ...expense,
    taxName2: "PST",
    taxPercent2: "7",
    taxAmount2: money(700),
  });
  expect(paid()).toBe(1200);
  importRecord("expenses", {
    ...expense,
    amount: money(10500),
    taxName2: null,
    taxPercent2: null,
    taxAmount2: null,
  });
  expect(paid()).toBe(500);
});
