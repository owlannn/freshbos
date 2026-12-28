/**
 * The lines of a credit made from an invoice (the credit form's Copy Lines From Invoice, and
 * `invoiceSourceId` in the API). A credit has no discount of its own, so each line is credited at
 * what the invoice charged for it, after its share of the invoice's discount: the credit then comes
 * to the invoice's total, tax included.
 */
import { documentLineBasesMinor } from "./document-math";
import { isDiscountableLine } from "./late-payments";
import { currencyMinor, lineAmountMinor, moneyScale } from "./money";
import type { MoneyInput } from "./money";

type InvoiceLineAmounts = {
  quantity?: unknown;
  unitCostAmount?: unknown;
  amount?: unknown;
  taxAmount1?: unknown;
  taxAmount2?: unknown;
  name?: unknown;
  rawJson?: unknown;
};

/** Each stored line's quantity and rate after the discount, in the same order. */
export function linesAfterDiscount(
  /** Every line of the invoice, late fees included. */
  lines: readonly InvoiceLineAmounts[],
  invoiceAmount: unknown,
  currency?: string | null,
): Array<{ qty: number; unitCost: number }> {
  const scale = moneyScale(currency);
  const minor = (v: unknown) => currencyMinor(v as MoneyInput, currency);
  const amounts = lines.map((l) => minor(l.amount));
  const tax = lines.reduce((sum, l) => sum + minor(l.taxAmount1) + minor(l.taxAmount2), 0);
  const bases = documentLineBasesMinor(
    lines.map((l, i) => ({ amountMinor: amounts[i], discountable: isDiscountableLine(l) })),
    minor(invoiceAmount) - tax,
    currency,
  );
  return lines.map((l, i) => {
    const qty = Number(l.quantity ?? 1);
    const base = bases[i];
    if (base === amounts[i]) return { qty, unitCost: Number(l.unitCostAmount ?? 0) };
    // Keep the quantity when a rate of up to 4 decimals gives the amount; else credit 1 × the amount.
    const each = qty ? Number((base / 10 ** scale / qty).toFixed(4)) : 0;
    return qty && lineAmountMinor(qty, each, scale) === base
      ? { qty, unitCost: each }
      : { qty: 1, unitCost: base / 10 ** scale };
  });
}
