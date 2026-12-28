/** Whether a stored document's taxes were rounded per line, as here, or once on the document. */
import { documentLineBasesMinor, lineTaxMinor, taxesRoundedOnce } from "./document-math";
import { booleanFlag } from "./freshbooks-flags";
import { isDiscountableLine } from "./late-payments";
import { currencyMinor, minorStep } from "./money";
import type { MoneyInput } from "./money";

/** A stored line, as far as its taxes go: the amount and the taxes as money, the rates as percents. */
export type StoredTaxLine = {
  id?: unknown;
  amount?: unknown;
  taxName1?: unknown;
  taxRate1?: unknown;
  taxAmount1?: unknown;
  taxName2?: unknown;
  taxRate2?: unknown;
  taxAmount2?: unknown;
  compoundedTax?: unknown;
  /** A credit note's stored line has its rates here only. */
  rawJson?: unknown;
};

/**
 * Whether a stored document's taxes were each rounded once on the document, as some imported invoices'
 * are, and not per line. Pass the answer as `taxRoundedOnce`, so an edit or a credit keeps its total.
 */
export function isTaxRoundedOnce(
  lines: readonly StoredTaxLine[] | null | undefined,
  amount: unknown,
  currency?: string | null,
): boolean {
  if (!lines?.length) return false;
  // Ties for the last cent were settled in insertion order, before sorting by source line ID.
  lines = [...lines].sort((a, b) => Number(a.id ?? 0) - Number(b.id ?? 0));
  const step = minorStep(currency);
  const units = (v: unknown) => currencyMinor(v as MoneyInput, currency) / step;
  const amounts = lines.map((l) => units(l.amount));
  const taxes = lines.map((l) => ({ tax1: units(l.taxAmount1), tax2: units(l.taxAmount2) }));
  const sum = (list: typeof taxes) => list.reduce((n, t) => n + t.tax1 + t.tax2, 0);
  const bases = documentLineBasesMinor(
    lines.map((l, i) => ({ amountMinor: amounts[i], discountable: isDiscountableLine(l) })),
    units(amount) - sum(taxes),
  );
  const rates = lines.map((l) => {
    // Imported credit rows keep the rates in FreshBooks' raw taxAmount fields.
    const raw = (l.rawJson ?? {}) as Record<string, unknown>;
    const compound = l.compoundedTax ?? raw.compoundedTax ?? raw.compounded_tax;
    return {
      taxName1: l.taxName1 as string | null,
      taxRate1: Number(l.taxRate1 ?? raw.taxRate1 ?? raw.taxAmount1) || 0,
      taxName2: l.taxName2 as string | null,
      taxRate2: Number(l.taxRate2 ?? raw.taxRate2 ?? raw.taxAmount2) || 0,
      compoundedTax: booleanFlag(compound) === true,
    };
  });
  const same = (list: typeof taxes) =>
    list.every((t, i) => t.tax1 === taxes[i].tax1 && t.tax2 === taxes[i].tax2);
  const perLine = rates.map((l, i) => {
    const tax1 = lineTaxMinor(bases[i], l.taxRate1);
    return { tax1, tax2: lineTaxMinor(l.compoundedTax ? bases[i] + tax1 : bases[i], l.taxRate2) };
  });
  return !same(perLine) && same(taxesRoundedOnce(rates, bases));
}
