/**
 * The tax inside a total is one sum everywhere: total × rate ÷ (100 + rate), rounded once, and the
 * subtotal is what's left. The expense form took it from a rounded subtotal instead, so a $229.36
 * receipt with 7% inside was $15.01 in the form and $15.00 in the API.
 */
import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import { otherIncomeSuggestedTaxes } from "../client/pages/other-income";
import { compoundTaxLookup } from "../shared/document-math";
import { expenseTaxesForEntry, splitExpenseTotal } from "../shared/expense-tax";
import { formatCurrencyMinor, moneyDecimals } from "../shared/money";
import { expenseAmounts } from "./repositories/resources";
import { extractInclusiveTax } from "./services/banking-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

type Tax = { name: string; percent: string | null; amount: string };

/** a × rate ÷ (100 + rates) in whole smallest units, half up, in integers only. Rates in thousandths. */
function exact(units: number, rate: number, rates = rate): number {
  const divisor = 100_000n + BigInt(rates);
  return Number((2n * BigInt(units) * BigInt(rate) + divisor) / (2n * divisor));
}
const rateText = (thousandths: number) => String(thousandths / 1000);
/** Smallest units of the currency (cents, yen, fils) as the amount typed in. */
const text = (units: number, currency: string) => {
  const d = moneyDecimals(currency);
  return (units / 10 ** d).toFixed(d);
};
const units = (amount: string | number, currency: string) =>
  Math.round(Number(amount) * 10 ** moneyDecimals(currency));

const isCompound = compoundTaxLookup([{ name: "QST", compound: true }]);
const RATES = [5000, 7000, 8500, 8875, 9975, 10_000, 13_000, 14_975, 15_000, 19_000, 20_000];

/** What the form and the API make of a total, in smallest units. */
function both(total: string, taxes: Tax[], currency: string) {
  const form = expenseTaxesForEntry(total, taxes, true, isCompound, currency);
  const api = expenseAmounts(
    Number(total),
    true,
    taxes.map((t) => ({ ...t, amount: t.percent ? null : t.amount })),
    isCompound,
    currency,
  );
  return {
    form: form.map((t) => units(t.amount, currency)),
    api: api.taxes.map((t) => units(t.amount, currency)),
    apiSubtotal: units(api.subtotal, currency),
  };
}

it.each(RATES)(
  "one tax of %i thousandths of a percent, every price from 1.00 to 500.00",
  (rate) => {
    const taxes = [{ name: "Tax", percent: rateText(rate), amount: "" }];
    const wrong: string[] = [];
    for (let cents = 100; cents <= 50_000; cents++) {
      const total = text(cents, "USD");
      const tax = exact(cents, rate);
      const got = both(total, taxes, "USD");
      if (got.form[0] !== tax || got.api[0] !== tax || got.apiSubtotal !== cents - tax)
        wrong.push(`${total}: right ${tax}, form ${got.form[0]}, API ${got.api[0]}`);
    }
    expect(wrong).toEqual([]);
  },
);

it.each(["USD", "JPY", "KWD"])("two taxes, compound and fixed ones in %s", (currency) => {
  const wrong: string[] = [];
  const check = (n: number, taxes: Tax[], right: number[]) => {
    const got = both(text(n, currency), taxes, currency);
    const left = n - right.reduce((a, b) => a + b, 0);
    if (`${got.form}` !== `${right}` || `${got.api}` !== `${right}` || got.apiSubtotal !== left)
      wrong.push(`${n} ${JSON.stringify(taxes)}: right ${right}, form ${got.form}, API ${got.api}`);
  };
  const gst = { name: "GST", percent: "5", amount: "" };
  const qst = { name: "QST", percent: "9.975", amount: "" };
  for (let n = 100; n <= 20_000; n += 3) {
    check(n, [gst], [exact(n, 5000)]);
    check(
      n,
      [gst, { ...gst, name: "PST", percent: "7" }],
      [exact(n, 5000, 12_000), exact(n, 7000, 12_000)],
    );
    // The compound tax is the outer layer (#315), in either slot.
    const outer = exact(n, 9975);
    const inner = exact(n - outer, 5000);
    check(n, [gst, qst], [inner, outer]);
    check(n, [qst, gst], [outer, inner]);
    // A tax typed from the receipt is kept, and comes off before a tax beside it.
    const typed = { name: "Levy", percent: null, amount: text(33, currency) };
    check(n, [gst, typed], [exact(n - 33, 5000), 33]);
    check(n, [typed, qst], [33, outer]);
  }
  expect(wrong.slice(0, 5)).toEqual([]);
});

it("adds a compound rate on top of a typed primary tax in either slot", () => {
  const levy = { name: "Levy", amount: "5.00", percent: null };
  const qst = { name: "QST", amount: "", percent: "10" };
  for (const taxes of [
    [levy, qst],
    [qst, levy],
  ]) {
    const api = expenseAmounts(100, false, taxes, isCompound, "USD");
    expect(api.total).toBe(115.5);
    const form = expenseTaxesForEntry("100", taxes, false, isCompound, "USD");
    expect(form.map((t) => Number(t.amount))).toEqual(api.taxes.map((t) => t.amount));
  }
});

it("rounds a half up, as the tax and not as the subtotal", () => {
  // 0.09 at 20% is 1.5 cents of tax and 7.5 of subtotal.
  expect(both("0.09", [{ name: "VAT", percent: "20", amount: "" }], "USD")).toEqual({
    form: [2],
    api: [2],
    apiSubtotal: 7,
  });
  expect(extractInclusiveTax("0.09", 20, "USD")).toBe(0.02);
  // 1,049 yen at 10% holds 95.36: once, not to 95.4 and then again.
  expect(extractInclusiveTax("1049", 10, "JPY")).toBe(95);
});

let app: ReturnType<typeof createTestApp>;
beforeAll(async () => {
  app = createTestApp();
  await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
});
afterAll(() => app.close());

it.each([
  ["USD", "229.36", 7, "15.00"],
  ["USD", "58.05", 9.975, "5.27"],
  ["USD", "1.15", 5, "0.05"],
  ["JPY", "1049", 10, "95"],
  ["KWD", "12.345", 5, "0.588"],
])(
  "%s %s with %s percent inside holds %s on every way in",
  async (currencyCode, amount, rate, tax) => {
    const percent = String(rate);
    const line: Tax = { name: "Tax", percent, amount: "" };
    const stored = async (sourceId: string) => {
      const row = (await app.request("GET", `/api/resources/expenses/${sourceId}`)).json.data;
      expect(Number(row.amount)).toBe(Number(amount));
      expect(Number(row.subtotalAmount)).toBeCloseTo(Number(amount) - Number(tax), 6);
      return Number(row.taxes[0].taxAmount);
    };
    const expense = {
      vendor: "Shop",
      date: "2026-06-01",
      currencyCode,
      taxInclusive: true,
      taxName1: "Tax",
      taxPercent1: percent,
    };
    // The form, the drawer, other income and a bank line.
    expect(
      Number(expenseTaxesForEntry(amount, [line], true, undefined, currencyCode)[0].amount),
    ).toBe(Number(tax));
    expect(Number(splitExpenseTotal(amount, [line], undefined, currencyCode).tax)).toBe(
      Number(tax),
    );
    expect(
      Number(otherIncomeSuggestedTaxes(Number(amount), [line], () => false, currencyCode)[0]),
    ).toBe(Number(tax));
    expect(extractInclusiveTax(amount, rate, currencyCode)).toBe(Number(tax));
    // The API, and an edit that changes only the total.
    const made = await app.request("POST", "/api/expenses", { ...expense, amount });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    expect(await stored(made.json.data.sourceId)).toBe(Number(tax));
    const other = await app.request("POST", "/api/expenses", { ...expense, amount: "500" });
    const edit = await app.request("PUT", `/api/resources/expenses/${other.json.data.sourceId}`, {
      amount,
    });
    expect(edit.status, JSON.stringify(edit.json)).toBe(200);
    expect(await stored(other.json.data.sourceId)).toBe(Number(tax));
    // A tax typed from the receipt stays, whatever the rate gives.
    const typed = await app.request("POST", "/api/expenses", {
      ...expense,
      amount,
      taxAmount1: formatCurrencyMinor(currencyCode === "KWD" ? 40 : 100, currencyCode),
    });
    const row = await app.request("GET", `/api/resources/expenses/${typed.json.data.sourceId}`);
    expect(Number(row.json.data.taxes[0].taxAmount)).toBe(currencyCode === "KWD" ? 0.04 : 1);
  },
);
