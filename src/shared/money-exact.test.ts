import { expect, it } from "vite-plus/test";
import { billLineTaxesMinor, blankBillLine } from "../client/pages/bill-lines";
import { estimateOfferChanged } from "../client/pages/documents/estimate-status";
import { documentDeposit, invoiceDeposit } from "../client/pages/documents/line-taxes";
import { sumByCurrency } from "../client/pages/documents/locale";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../server/test-utils";
import { isTaxAtRate } from "../server/repositories/bill-tax";
import { runReport } from "../server/repositories/reports";
import { checkoutLinkTotalsMinor } from "./checkout-link-pricing";
import { requestedDepositMinor } from "./deposit";
import { computeDocumentMath, documentLineBasesMinor, taxesOnAmountMinor } from "./document-math";
import { expenseTaxesOnSubtotal } from "./expense-tax";
import { depositAmountOf, invoiceListStatus, invoiceListTotals } from "./invoice-list";
import { lateFeeMinor } from "./late-payments";
import { mileageAmount } from "./mileage";
import { lineAmountIn, percentOfMinor } from "./money";
import { installmentAmountsMinor } from "./payment-schedule";

// Independent oracle. Inputs are whole spendable units and thousandths of a percent.
// The database counts 100 minor units per yen, one per cent or fils.
function rounded(n: bigint, d: bigint) {
  return Number((n + d / 2n) / d);
}

function* examples() {
  yield* [
    [107, 8875],
    [8738, 8875],
    [1233, 1500],
    [11233, 1500],
    [333, 10000],
    [80779, 25000],
    [10008, 50000],
  ];
  let seed = 2061;
  const next = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0);
  for (let i = 0; i < 3000; i++) yield [1 + (next() % 100000), 1 + (next() % 50000)];
}

const currencies = [
  ["USD", 100, 1],
  ["JPY", 1, 100],
  ["KWD", 1000, 1],
] as const;

// Add a percentage calculation here, returning the result in storage units.
type Calculation = (
  minor: number,
  percent: number,
  currency: string,
  amount: number,
  scale: number,
) => number;
const calculations: Record<string, Calculation> = {
  percent: (m, p, c) => percentOfMinor(m, p, c),
  invoice: (_, p, c, a) =>
    computeDocumentMath([{ qty: 1, unitCost: a, taxRate1: p }], { currency: c }).taxMinor,
  tax: (m, p, c) => taxesOnAmountMinor(m, [{ percent: p }], undefined, c)[0],
  expense: (_, p, c, a, s) =>
    Math.round(Number(expenseTaxesOnSubtotal(a, [{ percent: p }], undefined, c)[0].amount) * s),
  bill: (_, p, c, a) =>
    billLineTaxesMinor(
      { ...blankBillLine(), rate: String(a), taxName: "Tax" },
      [{ name: "Tax", percent: String(p) }],
      c,
    )[0],
  checkout: (_, p, c, a) => checkoutLinkTotalsMinor(a, p, 0, c).taxMinor,
  fee: (m, p, c) =>
    lateFeeMinor(
      { type: "percent", value: String(p), calculation_type: "total" },
      { totalMinor: m, outstandingMinor: m },
      c,
    ),
  deposit: (m, p, c) =>
    requestedDepositMinor({ depositPercent: p }, m, { currencyCode: c }).amountMinor,
  list: (_, p, c, a, s) => Math.round(depositAmountOf({ percent: p }, a, c) * s),
  page: (_, p, c, a, s) =>
    Math.round((documentDeposit({ depositPercent: p }, a, c).depositAmount ?? 0) * s),
  installment: (m, p, c) =>
    installmentAmountsMinor(
      {
        mode: "percent",
        installments: [
          { dueDate: "2026-01-01", value: String(p) },
          { dueDate: "2026-02-01", value: String(100 - p) },
        ],
      },
      m,
      c,
    )[0],
};

for (const [currency, units, step] of currencies) {
  for (const [name, calculate] of Object.entries(calculations)) {
    it(`${currency} ${name} rounds once`, () => {
      for (const [n, r] of examples()) {
        const wanted = rounded(BigInt(n) * BigInt(r), 100000n) * step;
        const actual = calculate(n * step, r / 1000, currency, n / units, units * step);
        if (actual !== wanted) expect(actual, `${n} units at ${r / 1000}%`).toBe(wanted);
      }
    });
  }

  it(`${currency} mileage rounds the sum of both tiers`, () => {
    for (const [n, r] of examples()) {
      const distance = n / 100;
      const first = Math.min(n, 100);
      const expected =
        rounded((BigInt(first) * 725n + BigInt(n - first) * BigInt(r)) * BigInt(units), 100000n) /
        units;
      const trip = mileageAmount(
        { rate: "0.725", threshold: 1, rateAfter: String(r / 1000) },
        distance,
        0,
        "km",
        currency,
      );
      if (Number(trip.amount) !== expected)
        expect(Number(trip.amount), trip.breakdown).toBe(expected);
      const price = lineAmountIn(distance, r / 1000, currency);
      const exact = rounded(BigInt(n) * BigInt(r) * BigInt(units), 100000n) / units;
      if (price !== exact) expect(price).toBe(exact);
    }
  });

  it(`${currency} keeps a saved deposit when a late fee raises the total`, () => {
    const raw = { depositPercent: 25, depositAmount: 20.195 };
    const due = rounded(20195n * BigInt(units), 1000n);
    expect(
      requestedDepositMinor(raw, 100 * units * step, { currencyCode: currency }).amountMinor,
    ).toBe(due * step);
    expect(invoiceDeposit(raw, 100, due / units, currency).depositStatus).toBe("paid");
  });

  it(`${currency} recognizes the billed tax and rounds negative ties away from zero`, () => {
    expect(isTaxAtRate(9 * step, 107 * step, "8.875", currency)).toBe(true);
    expect(percentOfMinor(-step, 50, currency)).toBe(-step);
  });

  it(`${currency} report discounts use the same units as the document`, () => {
    for (const [n, r] of examples()) {
      // For two lines the first gets its nearest share, winning a tie.
      const sum = n + 500;
      const discount = rounded(BigInt(sum) * BigInt(r), 100000n);
      const first = rounded(BigInt(n) * BigInt(discount), BigInt(sum));
      const actual = documentLineBasesMinor(
        [{ amountMinor: n * step }, { amountMinor: 500 * step }],
        (sum - discount) * step,
        currency,
      );
      const expected = [(n - first) * step, (500 - discount + first) * step];
      if (actual[0] !== expected[0] || actual[1] !== expected[1]) expect(actual).toEqual(expected);
    }
  });

  const date = "2026-01-01";
  const row = {
    sourceId: "1",
    clientName: "Example",
    description: "",
    currencyCode: currency,
    deposit: {},
    status: "draft",
  };
  it(`${currency} draft totals keep each unit`, () => {
    const amount = 1004 / units;
    expect(
      invoiceListTotals(
        [
          { ...row, amount },
          { ...row, sourceId: "2", amount },
        ],
        [],
        currency,
        date,
        currency,
      ).draft,
    ).toBe(2008 / units);
  });
  it(`${currency} client balance keeps each unit`, () => {
    expect(sumByCurrency([100125 / units], () => currency, Number).get(currency)).toBe(
      100125 / units,
    );
  });
  it(`${currency} accepted estimate notices a one-unit discount`, () => {
    expect(
      estimateOfferChanged({ lines: [], total: 5000 / units }, { lines: [], total: 4999 / units }),
    ).toBe(true);
  });
  it.each([-1, 0, 1])(`${currency} list and page agree at deposit plus %i units`, (offset) => {
    for (const [n, percent, deposit] of [
      [80779, 25, 20195],
      [10008, 50, 5004],
    ]) {
      const paid = deposit + offset;
      const amount = n / units;
      const settings = { percent, amount: deposit / units };
      const status = invoiceListStatus(
        {
          ...row,
          amount,
          paymentStatus: "partial",
          outstanding: (n - paid) / units,
          dueDate: date,
        },
        date,
        settings,
      );
      const page = invoiceDeposit(
        { depositPercent: percent, depositAmount: settings.amount },
        amount,
        paid / units,
        currency,
      );
      expect(page.depositStatus).toBe(offset < 0 ? "partial" : "paid");
      expect(status).toBe(offset < 0 ? "Partially Paid" : "Deposit Paid");
    }
  });
}

it("keeps a saved yen deposit on a notes edit and reads a FreshBooks deposit in both lists", async () => {
  const app = createTestApp();
  try {
    const request = async (method: string, path: string, body?: unknown) => {
      const { status, json } = await app.request(method, "/api/" + path, body);
      expect(status, json.error).toBeLessThan(300);
      return json.data;
    };
    await request("POST", "setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const client = await request("POST", "resources/clients", { organization: "Example Studio" });
    const date = "2026-01-01";
    const invoice = await request("POST", "resources/invoices", {
      clientSourceId: client.sourceId,
      currencyCode: "JPY",
      status: "sent",
      createDate: date,
      dueDate: "2099-01-01",
      lines: [{ name: "Work", qty: 1, unitCost: 11233 }],
      depositPercent: 1.5,
    });
    expect(Number(invoice.depositAmount)).toBe(168);
    app.sqlite
      .prepare(`UPDATE invoices SET deposit_amount='169.00',
      raw_json=json_set(raw_json,'$.depositAmount',169) WHERE source_id=?`)
      .run(invoice.sourceId);
    const saved = await request("PUT", "resources/invoices/" + invoice.sourceId, {
      notes: "Thanks",
    });
    expect(Number(saved.depositAmount)).toBe(169);
    // The editor sends the lines and the percent on every save.
    const editor = {
      lines: [{ name: "Work", qty: 1, unitCost: 11233 }],
      depositPercent: 1.5,
      depositAmount: 168,
    };
    const deposit = async (body: object) =>
      Number((await request("PUT", "resources/invoices/" + invoice.sourceId, body)).depositAmount);
    expect(await deposit(editor)).toBe(169);
    expect(await deposit({ ...editor, depositPercent: 25 })).toBe(2808);
    expect(await deposit(editor)).toBe(168);

    app.sqlite
      .prepare(`UPDATE invoices SET deposit_percentage=NULL,
      raw_json=json_object('deposit_amount',json_object('amount','169.00','code','JPY')) WHERE source_id=?`)
      .run(invoice.sourceId);
    await request("POST", "resources/payments", {
      invoiceSourceId: invoice.sourceId,
      date,
      amount: 169,
      type: "Bank Transfer",
    });
    const list = await request("GET", "invoices/list?status=Deposit%20Paid");
    expect(list.rows.map((r: { sourceId: string }) => r.sourceId)).toEqual([invoice.sourceId]);
    const report = runReport(app.db, "invoice-details", {
      currency: "JPY",
      start: date,
      end: date,
    });
    expect(report.rows.find((r) => r.label === "#" + invoice.invoiceNumber)?.cells).toContain(
      "DEPOSIT PAID",
    );
  } finally {
    app.close();
  }
});

it("saves yen taxes on bills and expenses rounded once, and reports whole yen", async () => {
  const app = createTestApp();
  try {
    const post = async (path: string, body: unknown) => {
      const { status, json } = await app.request("POST", "/api/" + path, body);
      expect(status, json.error).toBeLessThan(300);
      return json.data;
    };
    await post("setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    await post("resources/taxes", { name: "City", amount: "8.875" });
    const date = "2026-01-01";
    const common = { currencyCode: "JPY", date, issueDate: date, createDate: date };
    // 8.875% of 107 is 9.496: 9 yen, but 10 when it becomes 9.50 first.
    const bill = await post("resources/bills", {
      ...common,
      vendorName: "Example Supplies",
      dueDate: "2099-01-01",
      lines: [{ category: "Office", quantity: 1, unitCost: 107, taxName: "City" }],
    });
    expect(Number(bill.amount)).toBe(116);
    const expense = await post("resources/expenses", {
      ...common,
      vendor: "Example Supplies",
      amount: 107,
      taxInclusive: false,
      taxName1: "City",
      taxPercent1: 8.875,
    });
    expect(Number(expense.taxes[0].taxAmount)).toBe(9);

    const client = await post("resources/clients", { organization: "Example Studio" });
    await post("resources/invoices", {
      ...common,
      clientSourceId: client.sourceId,
      status: "sent",
      dueDate: "2099-01-01",
      discountPercent: 10,
      lines: [
        { name: "Work", qty: 1, unitCost: 333, taxName1: "GST", taxPercent1: 10 },
        { name: "Other", qty: 1, unitCost: 500 },
      ],
    });
    // 83 off 833 in all: the first line takes 33 of it, not 33.18.
    const report = runReport(app.db, "tax-summary", { currency: "JPY", start: date, end: date });
    expect(report.rows.find((r) => r.label.startsWith("GST"))?.cells[1]).toBe(300);
  } finally {
    app.close();
  }
});
