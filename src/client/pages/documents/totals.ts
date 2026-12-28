// Document totals (invoices, estimates, proposals, credit notes) computed in integer minor units.
// Same rules as the server (shared/document-math): discount before tax, lines and taxes rounded per line.
import { fromMinor, toMinor } from "../../../shared/business";
import { computeDocumentMath, lineCompounding } from "../../../shared/document-math";
import { moneyScale } from "../../../shared/money";
import { isDiscountableLine, isLateFeeLine } from "../../../shared/late-payments";
import { taxesFromMap } from "../../../shared/stored-totals";
import type { TaxTotal } from "../../../shared/stored-totals";

export type TotalsLine = {
  /** A late fee line (marked, or an imported "Late Fee") is left out of the invoice discount, as on the server. */
  name?: string | null;
  lateFee?: boolean;
  /** An imported invoice's difference line: left out of the discount too. */
  importAdjustment?: boolean;
  rate: number | string;
  qty: number | string;
  taxName1?: string | null;
  taxPercent1?: number | null;
  taxName2?: string | null;
  taxPercent2?: number | null;
  /** The second tax is charged on the line plus the first (a stored line says so). */
  compoundedTax?: boolean | null;
};

export type DocumentTotals = {
  lineTotals: number[];
  subtotal: number;
  discountAmount: number;
  taxes: TaxTotal[];
  taxTotal: number;
  total: number;
  /** The total without late fees: what a percentage deposit is worked out on. */
  depositBase: number;
};

function n(v: unknown): number {
  const x = typeof v === "string" ? Number(v) : (v as number);
  return Number.isFinite(x) ? x : 0;
}

/**
 * Totals for a document being edited (or one with no stored totals), using the same rules as the server
 * (shared/document-math): discount before tax, spread over lines in whole cents, tax rounded per line.
 */
export function computeDocumentTotals(
  lines: TotalsLine[],
  opts: {
    discountPercent?: number | null;
    /** Absolute discount; used when there is no discountPercent. */
    discountAmount?: number | null;
    /** The document's currency: in JPY or UGX every amount rounds to whole units, as the server does. */
    currency?: string | null;
    /** Registration numbers by tax name, from the user's tax records. */
    taxNumbers?: Record<string, string | undefined>;
    /**
     * True for a tax marked Compound in the user's tax records (the editor). Lines then compound as
     * the server will save them (lineCompounding in shared/document-math); without it, a line
     * compounds when it says so (`compoundedTax`, as stored).
     */
    isCompound?: (taxName: string) => boolean;
    /** A credit reverses the invoice's taxes even if their settings have since changed. */
    keepStoredCompounding?: boolean;
    /** Each tax is rounded once on the document, as some imported invoices' are (isTaxRoundedOnce). */
    taxRoundedOnce?: boolean;
  } = {},
): DocumentTotals {
  // Each line in the order its taxes are charged: a compound tax goes second, on top of the first.
  const ordered = lines.map((l) => {
    if (!opts.isCompound || (opts.keepStoredCompounding && l.compoundedTax != null))
      return { ...l, compounded: Boolean(l.compoundedTax) };
    const { swap, compounded } = lineCompounding(l, opts.isCompound);
    return swap
      ? {
          ...l,
          taxName1: l.taxName2,
          taxPercent1: l.taxPercent2,
          taxName2: l.taxName1,
          taxPercent2: l.taxPercent1,
          compounded,
        }
      : { ...l, compounded };
  });
  const math = computeDocumentMath(
    ordered.map((l) => ({
      qty: n(l.qty),
      unitCost: n(l.rate),
      taxRate1: l.taxName1 ? n(l.taxPercent1) : 0,
      taxRate2: l.taxName2 ? n(l.taxPercent2) : 0,
      taxName1: l.taxName1,
      taxName2: l.taxName2,
      compoundedTax: l.compounded,
      discountable: isDiscountableLine(l),
    })),
    {
      discountPercent: n(opts.discountPercent),
      discountAmount: n(opts.discountAmount),
      currency: opts.currency,
      taxRoundedOnce: opts.taxRoundedOnce,
    },
  );

  const taxMap = new Map<string, { name: string; percent: number; minor: number }>();
  const addTax = (
    name: string | null | undefined,
    percent: number | null | undefined,
    minor: number,
  ) => {
    const pct = n(percent);
    if (!name || !pct) return;
    const key = `${name}:${pct}`;
    const cur = taxMap.get(key) ?? { name, percent: pct, minor: 0 };
    cur.minor += minor;
    taxMap.set(key, cur);
  };
  let lateFeeMinor = 0;
  ordered.forEach((line, i) => {
    addTax(line.taxName1, line.taxPercent1, math.tax1Minor[i]);
    addTax(line.taxName2, line.taxPercent2, math.tax2Minor[i]);
    if (isLateFeeLine(line))
      lateFeeMinor += math.lineMinor[i] + math.tax1Minor[i] + math.tax2Minor[i];
  });

  // computeDocumentMath works in the currency's minor units: thousandths for KWD (#460).
  const scale = moneyScale(opts.currency);
  return {
    lineTotals: math.lineMinor.map((m) => fromMinor(m, scale)),
    subtotal: fromMinor(math.subtotalMinor, scale),
    discountAmount: fromMinor(math.discountMinor, scale),
    taxes: taxesFromMap(taxMap, opts.taxNumbers, scale),
    taxTotal: fromMinor(math.taxMinor, scale),
    total: fromMinor(math.totalMinor, scale),
    depositBase: fromMinor(math.totalMinor - Math.max(0, lateFeeMinor), scale),
  };
}
