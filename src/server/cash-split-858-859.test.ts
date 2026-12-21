// #858, #859 (reported by ApicVir): cash-basis reports split each payment over a document's
// categories, taxes and taxed lines. A positive payment must never make a category or a tax go
// negative, a receipt's taxable sales never exceed its income, and the split never depends on line
// order. Adapted from the issues' reproductions; all amounts are fictional CAD.
import { describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";

const cents = (x: unknown) => {
  if (x == null || !Number.isFinite(Number(x))) throw Error("Missing amount");
  return Math.round(Number(x) * 100) || 0;
};

async function app(province: string, timezone: string) {
  const t = createTestApp(
    {},
    {
      fetch: async () => {
        throw new Error("offline");
      },
    },
  );
  const post = async (path: string, body: unknown) => {
    const r = await t.request("POST", "/api/" + path, body);
    if (r.status < 200 || r.status >= 300) throw Error(`${path} ${r.status} ${r.json.error}`);
    return r.json.data;
  };
  await post("setup", {
    business: {
      name: "Example",
      country: "CA",
      currency: "CAD",
      province,
      timezone,
      locale: "en-CA",
    },
    owner: TEST_OWNER,
  });
  return { t, post };
}

const month = (start: string, end: string) => ({
  method: "cash",
  start,
  end,
  asOf: end,
  currency: "CAD",
});

/** #858: a bill paid in two parts; the October report's categories or taxes. */
async function october(taxed: boolean, first: string) {
  const { t, post } = await app("Quebec", "America/Toronto");
  try {
    if (taxed)
      for (const [name, amount] of [
        ["GST", "5"],
        ["QST", "9.975"],
      ])
        await post("resources/taxes", { name, amount, recoverable: true, compound: false });
    const vendor = await post("resources/billVendors", { name: "Vendor", currencyCode: "CAD" });
    const bill = await post("resources/bills", {
      vendorSourceId: vendor.sourceId,
      billNumber: "A",
      issueDate: "2026-09-01",
      dueDate: "2026-11-30",
      currencyCode: "CAD",
      status: "unpaid",
      lines: taxed
        ? [{ category: "Office Supplies", amount: "200.00", taxName: "GST", taxName2: "QST" }]
        : [
            { category: "Office Supplies", amount: "1.00" },
            { category: "Rent", amount: "200.00" },
            { category: "Advertising", amount: "200.00" },
          ],
    });
    expect(Number(bill.amount)).toBe(taxed ? 229.95 : 401);
    const rest = taxed ? 22995 - cents(first) - 1 : 40100 - cents(first) - 101;
    for (const [date, amount] of [
      ["2026-09-10", first],
      ["2026-10-10", taxed ? "0.01" : "1.01"],
      ["2026-11-10", (rest / 100).toFixed(2)],
    ])
      await post("resources/billPayments", {
        date,
        amount,
        vendorSourceId: vendor.sourceId,
        billSourceId: bill.sourceId,
        currencyCode: "CAD",
        type: "Bank Transfer",
      });
    const parts = (start: string, end: string) => {
      const pl = runReport(t.db, "profit-loss", month(start, end));
      const tx = runReport(t.db, "tax-summary", month(start, end));
      const expense = cents(pl.summaryCards?.find((c) => c.label === "Total Expenses")?.value);
      const tax = cents(tx.summaryCards?.find((c) => c.label === "Taxes Paid (Expenses)")?.value);
      const split = taxed
        ? ["GST", "QST"].map((name) => cents(tx.rows.find((r) => r.label === name)?.cells[4] ?? 0))
        : ["Office Supplies", "Rent", "Advertising"].map((name) =>
            cents(pl.rows.find((r) => r.label === name)?.cells.at(-1) ?? 0),
          );
      return { expense, tax, split };
    };
    const oct = parts("2026-10-01", "2026-10-31");
    const all = parts("2026-09-01", "2026-11-30");
    return { oct, all };
  } finally {
    t.close();
  }
}

describe("#858: a positive bill payment never takes a category or a tax back", () => {
  for (const [label, taxed, control, witness] of [
    ["expense category", false, "101.59", "101.60"],
    ["tax paid", true, "100.13", "100.14"],
  ] as const) {
    for (const [which, first] of [
      ["control", control],
      ["witness", witness],
    ]) {
      it(`${label}, ${which}`, async () => {
        const { oct, all } = await october(taxed, first);
        expect(oct.expense + oct.tax).toBe(taxed ? 1 : 101);
        expect(oct.split.reduce((a, b) => a + b, 0)).toBe(taxed ? 0 : 101);
        expect(Math.min(...oct.split), JSON.stringify(oct)).toBeGreaterThanOrEqual(0);
        // Paid in full by November: exactly the bill's categories and taxes.
        expect(all.split).toEqual(taxed ? [1000, 1995] : [100, 20000, 20000]);
      });
    }
  }
});

/** #859: an invoice paid in part; October's cash Sales Tax Summary and P&L. */
async function paid(prices: number[], receipt: number, pst: "first" | "last" | "none" = "none") {
  const { t, post } = await app("British Columbia", "America/Vancouver");
  try {
    await post("resources/taxes", { name: "GST", amount: "5", recoverable: true });
    if (pst !== "none")
      await post("resources/taxes", { name: "PST", amount: "7", recoverable: false });
    const buyer = await post("resources/clients", {
      organization: "Acme Inc.",
      currencyCode: "CAD",
    });
    const lines = prices.map((price, i) => ({
      name: "Item " + i,
      qty: 1,
      unitCost: price / 100,
      taxName1: "GST",
      taxPercent1: 5,
      ...(pst !== "none" && i === 0 ? { taxName2: "PST", taxPercent2: 7 } : {}),
    }));
    if (pst === "last") lines.push(lines.shift()!);
    const inv = await post("resources/invoices", {
      clientSourceId: buyer.sourceId,
      currencyCode: "CAD",
      status: "sent",
      createDate: "2026-10-01",
      dueDate: "2026-10-31",
      lines,
    });
    await post("resources/payments", {
      invoiceSourceId: inv.sourceId,
      amount: receipt / 100,
      date: "2026-10-31",
      type: "Bank Transfer",
    });
    const opts = month("2026-10-01", "2026-10-31");
    const tx = runReport(t.db, "tax-summary", opts);
    const pl = runReport(t.db, "profit-loss", opts);
    const amount = (label: string, col: number) =>
      cents(tx.rows.find((r) => r.label.startsWith(label))?.cells[col]);
    return {
      invoice: cents(inv.amount),
      received: amount("Total Collected", 1),
      income: cents(pl.summaryCards?.find((r) => r.label === "Total Income")?.value),
      taxable: amount("Net Tax Owing", 1),
      gst: amount("GST", 2),
      pst: pst === "none" ? 0 : amount("PST", 2),
    };
  } finally {
    t.close();
  }
}

describe("#859: a receipt's taxable sales and taxes", () => {
  it("control: a single GST line reconciles", async () => {
    expect(await paid([202], 106)).toEqual({
      invoice: 212,
      received: 106,
      income: 101,
      taxable: 101,
      gst: 5,
      pst: 0,
    });
  });

  it("two GST lines: the taxable sales equal the receipt's income", async () => {
    const x = await paid([101, 101], 106);
    expect(x, JSON.stringify(x)).toEqual({
      invoice: 212,
      received: 106,
      income: 101,
      taxable: 101,
      gst: 5,
      pst: 0,
    });
  });

  it("moving a line doesn't change the taxes, and no tax goes negative", async () => {
    const lines = Array(10).fill(101);
    const a = await paid(lines, 534, "first");
    const b = await paid(lines, 534, "last");
    for (const x of [a, b])
      expect([x.invoice, x.received, x.income, x.gst + x.pst]).toEqual([1067, 534, 505, 29]);
    expect({ gst: b.gst, pst: b.pst }, JSON.stringify({ a, b })).toEqual({
      gst: a.gst,
      pst: a.pst,
    });
    expect(Math.min(a.gst, a.pst)).toBeGreaterThanOrEqual(0);
  });
});
