/** The money of a saved invoice, estimate or proposal, as every view shows it. */
import { fromMinor, toMinor } from "./business";
import { taxesOnAmountMinor } from "./document-math";
import { booleanFlag } from "./freshbooks-flags";
import { currencyMinor, formatCurrencyMinor, lineAmountIn, moneyScale, storedMoney } from "./money";

export type TaxTotal = {
  name: string;
  percent: number;
  /** Registration number from the configured tax record, when known. */
  registrationNumber?: string;
  amount: number;
};

export type StoredTotals = {
  subtotal: number;
  discountAmount: number;
  taxes: TaxTotal[];
  taxTotal: number;
  total: number;
};

function n(v: unknown): number {
  const x = typeof v === "string" ? Number(v) : (v as number);
  return Number.isFinite(x) ? x : 0;
}

/** The amount of a money value as documents keep it: "12.50", 12.5 or { amount: "12.50" }. */
function amountOf(v: unknown): unknown {
  return typeof v === "object" && v !== null && "amount" in v ? v.amount : v;
}

/**
 * The amount, tax rates and taxes of a line that has no saved row, only the document's raw copy (where
 * taxAmountN is a percent), worked out as a new line's are.
 */
export function rawLineMoney(line: Record<string, unknown>, currency: string | null | undefined) {
  const qty = n(line.qty ?? line.quantity ?? 1);
  const unitCost = n(amountOf(line.unit_cost ?? line.unitCost));
  const amount = storedMoney(
    line.amount == null ? lineAmountIn(qty, unitCost, currency) : n(amountOf(line.amount)),
    currency,
  );
  const [rate1, rate2] = ([1, 2] as const).map((slot) =>
    n(line[`taxPercent${slot}`] ?? line[`taxRate${slot}`] ?? line[`taxAmount${slot}`]),
  );
  const compounded = booleanFlag(line.compoundedTax ?? line.compounded_tax) ?? false;
  const [tax1, tax2] = taxesOnAmountMinor(
    currencyMinor(amount, currency),
    [
      { name: "1", percent: rate1 },
      { name: "2", percent: rate2 },
    ],
    (name) => compounded && name === "2",
    currency,
  ).map((minor) => formatCurrencyMinor(minor, currency));
  return { qty, unitCost, amount, rate1, rate2, tax1, tax2 };
}

export function taxesFromMap(
  taxMap: Map<string, { name: string; percent: number; minor: number }>,
  taxNumbers?: Record<string, string | undefined>,
  scale = 2,
  unnamedTax = "Tax",
): TaxTotal[] {
  return Array.from(taxMap.values()).map((t) => ({
    name: t.name || unnamedTax,
    percent: t.percent,
    registrationNumber: taxNumbers?.[t.name] || undefined,
    amount: fromMinor(t.minor, scale),
  }));
}

/** A stored line row (from the API): amount and tax amounts already worked out by the server. */
export type StoredLine = {
  amount?: unknown;
  taxName1?: unknown;
  taxRate1?: unknown;
  taxAmount1?: unknown;
  taxName2?: unknown;
  taxRate2?: unknown;
  taxAmount2?: unknown;
};

function money(v: unknown): number {
  if (v && typeof v === "object" && "amount" in (v as Record<string, unknown>))
    return n((v as Record<string, unknown>).amount);
  return n(v);
}

/**
 * Totals of a saved document, read from what the server stored (line amounts, line tax amounts, the
 * discount and the total): the one reader for the pages, the client portal, the public API and the
 * prints, so they all show the same figures.
 */
export function storedDocumentTotals(
  lines: StoredLine[],
  doc: { discountTotal?: unknown; amount?: unknown; currencyCode?: string | null },
  taxNumbers?: Record<string, string | undefined>,
  unnamedTax = "Tax",
): StoredTotals {
  // Imported lines can carry extra digits. Add the amounts as shown in the document currency.
  const scale = moneyScale(doc.currencyCode);
  const taxMap = new Map<string, { name: string; percent: number; minor: number }>();
  const add = (rawName: unknown, rate: unknown, amount: unknown) => {
    const minor = toMinor(money(amount), scale);
    if (!minor) return;
    // The translated fallback label isn't a configured tax and has no registration number.
    const name = String(rawName ?? "").trim();
    const pct = n(rate);
    const key = `${name || unnamedTax}:${pct}:${taxNumbers?.[name] ?? ""}`;
    const cur = taxMap.get(key) ?? { name, percent: pct, minor: 0 };
    cur.minor += minor;
    taxMap.set(key, cur);
  };
  let subtotalMinor = 0;
  for (const l of lines) {
    subtotalMinor += toMinor(money(l.amount), scale);
    add(l.taxName1, l.taxRate1, l.taxAmount1);
    add(l.taxName2, l.taxRate2, l.taxAmount2);
  }
  const taxMinor = Array.from(taxMap.values()).reduce((a, t) => a + t.minor, 0);
  const discountMinor = Math.abs(toMinor(money(doc.discountTotal), scale));
  const totalMinor =
    doc.amount != null && doc.amount !== ""
      ? toMinor(money(doc.amount), scale)
      : subtotalMinor - discountMinor + taxMinor;
  return {
    subtotal: fromMinor(subtotalMinor, scale),
    discountAmount: fromMinor(discountMinor, scale),
    taxes: taxesFromMap(taxMap, taxNumbers, scale, unnamedTax),
    taxTotal: fromMinor(taxMinor, scale),
    total: fromMinor(totalMinor, scale),
  };
}
