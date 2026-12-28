/**
 * The one set of money rules for documents (invoices, estimates, credit notes), shared by the server
 * (which stores the results) and the editor (which previews them), so both always agree to the cent:
 *
 *  - a unit cost keeps up to 4 decimals; each line amount is qty × unit cost, rounded once to the cent;
 *  - the subtotal is the sum of line amounts;
 *  - the discount (a percent of the subtotal, or a fixed amount) is rounded once, then spread over the
 *    lines in whole cents (largest remainder), so tax is charged on discounted amounts. A line marked
 *    `discountable: false` (a late fee) is left out of the discount: the fee is charged as set;
 *  - tax is worked out and rounded per line and per tax, half away from zero (the second tax can compound);
 *  - the total is subtotal − discount + tax.
 *
 * In a whole-unit currency (JPY, KRW, UGX, ISK: src/shared/money.ts moneyDecimals) "the cent" is the
 * whole unit: each line, the discount and each tax round to whole units, so the total is always an
 * amount that can be charged exactly (1,234 UGX + 18% is 1,456, never 1,456.12). Amounts stay in
 * cents (multiples of 100), so storage and the rest of the books don't change.
 */
import { lineAmountMinor, minorStep, moneyDecimals, parseMinor, percentOfMinor } from "./money";
import type { MoneyInput } from "./money";

export type DocumentMathLine = {
  qty: MoneyInput;
  unitCost: MoneyInput;
  taxRate1?: number | null;
  taxRate2?: number | null;
  compoundedTax?: boolean | null;
  /** The taxes' names, only needed for `taxRoundedOnce`. */
  taxName1?: string | null;
  taxName2?: string | null;
  /** False for a line the invoice discount doesn't apply to (a late fee). Default true. */
  discountable?: boolean | null;
};

export type DocumentMath = {
  lineMinor: number[];
  lineDiscountMinor: number[];
  /** Each line's discounted base (line amount − its share of the discount): what its tax is on. */
  lineBaseMinor: number[];
  tax1Minor: number[];
  tax2Minor: number[];
  subtotalMinor: number;
  discountMinor: number;
  taxMinor: number;
  totalMinor: number;
};

function finite(v: unknown): number {
  const n = typeof v === "string" ? Number(v) : (v as number);
  return Number.isFinite(n) ? n : 0;
}

/** Tax on a base in minor units at a percent rate, rounded half away from zero. */
export function lineTaxMinor(baseMinor: number, ratePercent: number): number {
  return percentOfMinor(baseMinor, ratePercent, null);
}

/**
 * Spreads a discount over lines in proportion to their amounts, in whole minor units (largest
 * remainder), so the shares add up to the discount exactly. Lines with `canDiscount[i] === false`
 * get no share.
 */
export function spreadDiscountMinor(
  lineMinor: number[],
  discountMinor: number,
  canDiscount: boolean[] = lineMinor.map(() => true),
): number[] {
  const lineDiscountMinor = lineMinor.map(() => 0);
  const discountableMinor = lineMinor.reduce((a, m, i) => (canDiscount[i] ? a + m : a), 0);
  if (discountMinor > 0 && discountableMinor > 0) {
    const exact = lineMinor.map((m, i) =>
      canDiscount[i] ? (m * discountMinor) / discountableMinor : 0,
    );
    const floors = exact.map((x) => Math.floor(x));
    let remaining = discountMinor - floors.reduce((a, b) => a + b, 0);
    const order = exact.map((x, i) => ({ i, r: x - Math.floor(x) })).sort((a, b) => b.r - a.r);
    for (const { i } of order) {
      if (remaining <= 0) break;
      floors[i] += 1;
      remaining -= 1;
    }
    floors.forEach((f, i) => (lineDiscountMinor[i] = f));
  }
  return lineDiscountMinor;
}

/**
 * Each line's discounted base: its amount less its share of the discount, spread exactly as the
 * document spreads it (spreadDiscountMinor). The bases add up to the lines less the discount.
 */
export function discountedLineBasesMinor(
  lineMinor: number[],
  discountMinor: number,
  canDiscount: boolean[] = lineMinor.map(() => true),
): number[] {
  const shares = spreadDiscountMinor(lineMinor, discountMinor, canDiscount);
  return lineMinor.map((m, i) => m - shares[i]);
}

/**
 * The per-line bases of a stored document, worked out from its pre-tax amount (total − tax): the
 * difference between the lines and the pre-tax amount is the document's discount, spread over the
 * discountable lines with the same rule the document used (so the bases are the ones its tax was
 * charged on). The bases add up to `preTaxMinor` exactly. When the pre-tax amount isn't the lines
 * less a discount they could carry (more than the lines, or a bigger discount than the
 * discountable lines), the line amounts are returned unchanged.
 *
 * This is the one per-line allocation reports use (taxable sales, Item Sales, income by line).
 */
export function documentLineBasesMinor(
  lines: ReadonlyArray<{ amountMinor: number; discountable?: boolean | null }>,
  preTaxMinor: number,
  currency?: string | null,
): number[] {
  const lineMinor = lines.map((l) => l.amountMinor);
  const canDiscount = lines.map((l) => l.discountable !== false);
  const discountMinor = lineMinor.reduce((a, b) => a + b, 0) - preTaxMinor;
  const discountableMinor = lineMinor.reduce((a, m, i) => (canDiscount[i] ? a + m : a), 0);
  if (discountMinor <= 0 || discountMinor > discountableMinor) return lineMinor;
  const step = minorStep(currency);
  // Keep any sub-unit residue on older records. New documents allocate in whole units.
  if (step === 1 || discountMinor % step || lineMinor.some((m) => m % step))
    return discountedLineBasesMinor(lineMinor, discountMinor, canDiscount);
  return discountedLineBasesMinor(
    lineMinor.map((m) => m / step),
    discountMinor / step,
    canDiscount,
  ).map((m) => m * step);
}

/**
 * Each line's taxes when every tax (by name and rate) is rounded once on the document, a compound one
 * last. A tax is spread over its lines: each keeps its own rounded tax, and the units left over go to
 * the lines whose rounding was furthest off.
 */
export function taxesRoundedOnce(
  lines: ReadonlyArray<Omit<DocumentMathLine, "qty" | "unitCost">>,
  /** What each line's tax is on, in the currency's smallest amounts. */
  bases: readonly number[],
): Array<{ tax1: number; tax2: number }> {
  const out = lines.map(() => ({ tax1: 0, tax2: 0 }));
  for (const compound of [false, true]) {
    const taxes = new Map<string, Array<{ i: number; slot: "tax1" | "tax2"; rate: number }>>();
    lines.forEach((l, i) => {
      for (const [slot, name, rate] of [
        ["tax1", l.taxName1, finite(l.taxRate1)],
        ["tax2", l.taxName2, finite(l.taxRate2)],
      ] as const) {
        if (rate === 0 || (slot === "tax2" && Boolean(l.compoundedTax)) !== compound) continue;
        const key = `${(name ?? "").trim().toLowerCase()}|${rate}`;
        taxes.set(key, [...(taxes.get(key) ?? []), { i, slot, rate }]);
      }
    });
    for (const list of taxes.values()) {
      const { rate } = list[0];
      const on = list.map(({ i }) => bases[i] + (compound ? out[i].tax1 : 0));
      const shares = on.map((base) => lineTaxMinor(base, rate));
      const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
      const left = lineTaxMinor(sum(on), rate) - sum(shares);
      const unit = Math.sign(left);
      const off = (n: number) => ((on[n] * rate) / 100 - shares[n]) * unit;
      const order = on.map((_, n) => n).sort((a, b) => off(b) - off(a));
      for (const n of order.slice(0, Math.abs(left))) shares[n] += unit;
      list.forEach(({ i, slot }, n) => (out[i][slot] = shares[n]));
    }
  }
  return out;
}

export function computeDocumentMath(
  lines: DocumentMathLine[],
  opts: {
    discountPercent?: MoneyInput;
    discountAmount?: MoneyInput;
    /** The document's currency: a whole-unit one (JPY) rounds every amount to whole units. */
    currency?: string | null;
    /** Round each tax once on the document instead of per line (isTaxRoundedOnce). */
    taxRoundedOnce?: boolean;
  } = {},
): DocumentMath {
  // Work in the currency's smallest amount (`step` cents: 1, or 100 for JPY), then back to cents.
  const step = minorStep(opts.currency);
  const lineUnits = lines.map((l) =>
    lineAmountMinor(l.qty, l.unitCost, moneyDecimals(opts.currency)),
  );
  const lineMinor = lineUnits.map((u) => u * step);
  const subtotalMinor = lineMinor.reduce((a, b) => a + b, 0);

  // The discount is worked out on, and spread over, the lines it applies to (not a late fee).
  const canDiscount = lines.map((l) => l.discountable !== false);
  const discountableUnits = lineUnits.reduce((a, u, i) => (canDiscount[i] ? a + u : a), 0);
  const discountRate = finite(opts.discountPercent);
  const explicitUnits = Math.abs(
    parseMinor(opts.discountAmount ?? 0, moneyDecimals(opts.currency)),
  );
  const discountUnits = Math.min(
    Math.max(0, discountableUnits),
    discountRate > 0 ? percentOfMinor(discountableUnits, discountRate, null) : explicitUnits,
  );
  const discountMinor = discountUnits * step;

  const lineDiscountMinor = spreadDiscountMinor(lineUnits, discountUnits, canDiscount).map(
    (u) => u * step,
  );
  const lineBaseMinor = lineMinor.map((m, i) => m - lineDiscountMinor[i]);

  const tax1Minor: number[] = [];
  const tax2Minor: number[] = [];
  const once = opts.taxRoundedOnce
    ? taxesRoundedOnce(
        lines,
        lineBaseMinor.map((m) => m / step),
      )
    : null;
  lines.forEach((l, i) => {
    if (once) {
      tax1Minor.push(once[i].tax1 * step);
      tax2Minor.push(once[i].tax2 * step);
      return;
    }
    const taxable = lineBaseMinor[i] / step;
    const t1 = lineTaxMinor(taxable, finite(l.taxRate1));
    const t2 = lineTaxMinor(l.compoundedTax ? taxable + t1 : taxable, finite(l.taxRate2));
    tax1Minor.push(t1 * step);
    tax2Minor.push(t2 * step);
  });
  const taxMinor = [...tax1Minor, ...tax2Minor].reduce((a, b) => a + b, 0);

  return {
    lineMinor,
    lineDiscountMinor,
    lineBaseMinor,
    tax1Minor,
    tax2Minor,
    subtotalMinor,
    discountMinor,
    taxMinor,
    totalMinor: Math.max(0, subtotalMinor - discountMinor + taxMinor),
  };
}

/**
 * Which tax on a line compounds, from the taxes' Compound setting (FreshBooks: "compound taxes are
 * calculated on top of primary taxes"). A line carries up to two taxes and, as in FreshBooks' line
 * model (`compounded_tax`), only the second can compound: it is charged on the line plus the first.
 *
 *  - a compound second tax over a primary first tax compounds;
 *  - a compound first tax over a primary second tax is moved to second (`swap`) and compounds;
 *  - a compound tax on its own, or two compound taxes, has no primary tax to sit on: it is charged
 *    on the line, like any tax.
 */
export function lineCompounding(
  line: { taxName1?: string | null; taxName2?: string | null },
  isCompound: (taxName: string) => boolean,
): { swap: boolean; compounded: boolean } {
  const name1 = line.taxName1?.trim();
  const name2 = line.taxName2?.trim();
  if (!name1 || !name2) return { swap: false, compounded: false };
  const c1 = isCompound(name1);
  const c2 = isCompound(name2);
  if (c1 === c2) return { swap: false, compounded: false };
  return { swap: c1, compounded: true };
}

/** A case-insensitive lookup of the configured taxes marked Compound, by name. */
export function compoundTaxLookup(
  taxes: ReadonlyArray<{ name?: string | null; compound?: boolean | number | null }>,
): (taxName: string) => boolean {
  const names = new Set(
    taxes
      .filter((t) => Boolean(t.compound) && t.name?.trim())
      .map((t) => t.name!.trim().toLowerCase()),
  );
  return (taxName) => names.has(taxName.trim().toLowerCase());
}

/**
 * Up to two taxes added on top of a pre-tax amount (an expense entered before tax), each from its
 * percent and rounded to the cent (the whole unit in JPY), half away from zero. A compound tax beside
 * a primary tax (lineCompounding) is charged on the amount plus the primary tax.
 */
export function taxesOnAmountMinor(
  subtotalMinor: number,
  taxes: ReadonlyArray<{ name?: string | null; percent: unknown }>,
  isCompound: (taxName: string) => boolean = () => false,
  currency?: string | null,
): number[] {
  const { swap, compounded } = lineCompounding(
    { taxName1: taxes[0]?.name, taxName2: taxes[1]?.name },
    isCompound,
  );
  const taxOn = (minor: number, percent: unknown) =>
    percentOfMinor(minor, finite(percent), currency);
  const out = taxes.map((t) => taxOn(subtotalMinor, t.percent));
  if (compounded && taxes.length === 2) {
    const [primary, compound] = swap ? [1, 0] : [0, 1];
    out[compound] = taxOn(subtotalMinor + out[primary], taxes[compound].percent);
  }
  return out;
}
