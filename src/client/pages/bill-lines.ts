/**
 * The New / Edit Bill form's lines (pure, no React). A FreshBooks bill has lines, each with a
 * category, a description, a rate, a quantity (1 by default) and its taxes (support.freshbooks.com
 * "How do bills work?"). The server (POST/PUT /api/resources/bills with `lines`) works the totals
 * out the same way: a line's amount is rate × qty, and each of its taxes (up to two, #310) is the
 * amount typed in, else the chosen tax's rate of the line's amount. A compound tax beside a
 * primary one is charged on the amount plus the primary tax (lineCompounding, as on invoices).
 */
import { billLineCategory } from "../../shared/bill-category";
import { booleanFlag } from "../../shared/freshbooks-flags";
import { lineCompounding } from "../../shared/document-math";
import { isActiveTax, uniqueTaxesByName } from "../../shared/tax-settings";
import type { TaxRow } from "../../shared/tax-settings";
import {
  lineAmountMinor,
  minorStep,
  moneyDecimals,
  moneyScale,
  parseMinor,
  percentOfMinor,
  roundMinorToCurrency,
  settleAmountText,
} from "../../shared/money";

export type BillLineDraft = {
  key: string;
  category: string;
  /** The name shown in the form may differ from the name stored at import. */
  savedCategory?: { sourceId: string; name: string | null; label: string };
  savedTaxes?: { first: string; second: string; compoundedTax: boolean };
  description: string;
  /** Unit cost (FreshBooks' Rate). */
  rate: string;
  /** Qty; blank means 1. */
  quantity: string;
  /** A tax from Settings → Taxes, or "" for none (a typed tax amount is then matched by its rate). */
  taxName: string;
  /** Typed tax amount; blank means "the tax's rate of the amount". */
  taxAmount: string;
  /** A second tax, or "" for none (#310). */
  taxName2: string;
  /** Typed second tax amount; blank means "the tax's rate" (of the amount plus the first, if compound). */
  taxAmount2: string;
};

export type BillTaxOption = { name: string; percent: string | null; compound?: boolean };

export function billEditorTaxes(rows: TaxRow[]) {
  const options = (list: TaxRow[]): BillTaxOption[] =>
    list.flatMap((t) => {
      const name = t.name?.trim();
      return name ? [{ name, percent: t.amount, compound: Boolean(t.compound) }] : [];
    });
  // Keep a deleted tax's saved amount as typed. Clearing it uses the server's rate again.
  return { active: options(rows.filter(isActiveTax)), rates: options(uniqueTaxesByName(rows)) };
}

export type VendorTaxDefaults = { taxName: string; taxName2: string };

let seq = 0;
export function blankBillLine(category = "", defaults?: Partial<VendorTaxDefaults>): BillLineDraft {
  seq += 1;
  return {
    key: `line-${seq}`,
    category,
    description: "",
    rate: "",
    quantity: "1",
    taxName: defaults?.taxName ?? "",
    taxAmount: "",
    taxName2: defaults?.taxName2 ?? "",
    taxAmount2: "",
  };
}

/**
 * A vendor's default sales taxes (stored on bill_vendors.default_tax1 / default_tax2, #998).
 * When `activeTaxes` is provided, resolves canonical names and skips taxes that are no longer active.
 */
export function vendorDefaultTaxes(
  vendor: unknown,
  activeTaxes?: ReadonlyArray<BillTaxOption>,
): VendorTaxDefaults {
  if (!vendor || typeof vendor !== "object") return { taxName: "", taxName2: "" };
  const row = vendor as Record<string, unknown>;
  const raw =
    row.rawJson && typeof row.rawJson === "object"
      ? (row.rawJson as Record<string, unknown>)
      : row.raw_json && typeof row.raw_json === "object"
        ? (row.raw_json as Record<string, unknown>)
        : {};
  const resolve = (value: unknown): string => {
    const name = typeof value === "string" ? value.trim() : "";
    if (!name) return "";
    if (!activeTaxes) return name;
    const hit = activeTaxes.find((t) => t.name.trim().toLowerCase() === name.toLowerCase());
    return hit ? hit.name : "";
  };
  const t1 = resolve(row.defaultTax1 ?? row.default_tax1 ?? raw.default_tax1);
  const t2Raw = resolve(row.defaultTax2 ?? row.default_tax2 ?? raw.default_tax2);
  const t2 = t2Raw && t2Raw.toLowerCase() !== t1.toLowerCase() ? t2Raw : "";
  if (!t1 && t2) return { taxName: t2, taxName2: "" };
  return { taxName: t1, taxName2: t2 };
}

/**
 * Applies a newly picked vendor's default taxes to new bill lines that haven't been manually given
 * taxes (either blank or still carrying the previous vendor's untouched defaults).
 */
export function applyVendorTaxesToBillLines(
  lines: BillLineDraft[],
  next: VendorTaxDefaults,
  prev: VendorTaxDefaults = { taxName: "", taxName2: "" },
): BillLineDraft[] {
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  return lines.map((l) => {
    if (l.taxAmount.trim() || l.taxAmount2.trim()) return l;
    const empty = !l.taxName.trim() && !l.taxName2.trim();
    const matchesPrev =
      (prev.taxName !== "" || prev.taxName2 !== "") &&
      same(l.taxName, prev.taxName) &&
      same(l.taxName2, prev.taxName2);
    if (!empty && !matchesPrev) return l;
    return { ...l, taxName: next.taxName, taxName2: next.taxName2 };
  });
}

const minor = (v: string, currency?: string | null): number => {
  const n = parseMinor(v.trim(), moneyScale(currency));
  return Number.isFinite(n) ? n : 0;
};

const qtyOf = (line: BillLineDraft) => line.quantity.trim() || "1";

/**
 * A line's amount in the bill currency's minor units (cents, or fils for KWD and the other
 * three-decimal currencies, #460): rate × qty, rounded once to what the currency keeps (whole yen).
 */
export function billLineAmountMinor(line: BillLineDraft, currency?: string | null): number {
  const rate = line.rate.trim();
  if (!rate || !Number.isFinite(Number(rate)) || !Number.isFinite(Number(qtyOf(line)))) return 0;
  return lineAmountMinor(qtyOf(line), rate, moneyDecimals(currency)) * minorStep(currency);
}

function taxOption(name: string, taxes: BillTaxOption[]): BillTaxOption | undefined {
  if (!name) return undefined;
  return taxes.find((t) => t.name.toLowerCase() === name.toLowerCase());
}

function savedTaxRule(line: BillLineDraft) {
  const saved = line.savedTaxes;
  return saved && saved.first === line.taxName && saved.second === line.taxName2
    ? { compoundedTax: saved.compoundedTax }
    : undefined;
}

/**
 * A line's two taxes in minor units (`[first, second]`): each the typed amount, else the tax's rate
 * of the line's amount. A compound tax beside a primary one is charged on the amount plus the
 * primary tax, whichever slot it is in.
 */
export function billLineTaxesMinor(
  line: BillLineDraft,
  taxes: BillTaxOption[],
  currency?: string | null,
): [number, number] {
  const amount = billLineAmountMinor(line, currency);
  const saved = savedTaxRule(line);
  const { swap, compounded } = saved
    ? { swap: false, compounded: saved.compoundedTax }
    : lineCompounding({ taxName1: line.taxName, taxName2: line.taxName2 }, (name) =>
        Boolean(taxOption(name, taxes)?.compound),
      );
  const slots = [
    { name: line.taxName, typed: line.taxAmount },
    { name: line.taxName2, typed: line.taxAmount2 },
  ];
  const order = swap ? [1, 0] : [0, 1];
  const out: [number, number] = [0, 0];
  for (const [step, i] of order.entries()) {
    const { name, typed } = slots[i];
    if (typed.trim()) {
      out[i] = minor(typed, currency);
      continue;
    }
    const rate = taxOption(name, taxes)?.percent;
    const base = step === 1 && compounded ? amount + out[order[0]] : amount;
    out[i] = percentOfMinor(base, rate, currency);
  }
  return out;
}

/** A line's tax in minor units: both its taxes. */
export function billLineTaxMinor(
  line: BillLineDraft,
  taxes: BillTaxOption[],
  currency?: string | null,
): number {
  const [a, b] = billLineTaxesMinor(line, taxes, currency);
  return a + b;
}

/** The bill's totals in its currency's minor units (fils for KWD, #460). */
export function billTotalsMinor(
  lines: BillLineDraft[],
  taxes: BillTaxOption[],
  currency?: string | null,
) {
  const subtotal = lines.reduce((s, l) => s + billLineAmountMinor(l, currency), 0);
  const tax = lines.reduce((s, l) => s + billLineTaxMinor(l, taxes, currency), 0);
  return { subtotal, tax, total: subtotal + tax };
}

/** The lines as the API takes them. Blank rows are left out. */
export function billLinesBody(lines: BillLineDraft[], editing = false) {
  return lines
    .filter(
      (l) =>
        l.rate.trim() ||
        l.taxAmount.trim() ||
        l.taxAmount2.trim() ||
        l.category.trim() ||
        l.description.trim(),
    )
    .map((l) => ({
      ...(l.savedCategory && l.category.trim() === l.savedCategory.label
        ? { category: l.savedCategory.name, categorySourceId: l.savedCategory.sourceId }
        : {
            category: l.category.trim() || null,
            ...(l.savedCategory || editing ? { categorySourceId: null } : {}),
          }),
      description: l.description.trim() || null,
      quantity: qtyOf(l),
      unitCost: l.rate.trim() || "0",
      ...(l.taxName ? { taxName: l.taxName } : {}),
      ...(l.taxAmount.trim() ? { taxAmount: l.taxAmount.trim() } : {}),
      ...(l.taxName2 ? { taxName2: l.taxName2 } : {}),
      ...(l.taxAmount2.trim() ? { taxAmount2: l.taxAmount2.trim() } : {}),
      ...savedTaxRule(l),
    }));
}

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const moneyText = (v: unknown): string => {
  const a = isRecord(v) ? v.amount : v;
  return a === undefined || a === null ? "" : String(a);
};
const text = (v: unknown): string => (v === undefined || v === null ? "" : String(v));

/**
 * A saved bill's lines for the edit form, with each line's quantity and rate (bills imported from
 * FreshBooks keep theirs). A line with no rate, or whose rate × qty isn't its amount, is shown as
 * 1 × its amount. A tax that is exactly its rate of the amount is left blank, so changing the
 * amount changes the tax too; any other tax amount is kept as typed. `currency` is the bill's; a JPY
 * bill saved with fractions of a yen is compared in whole yen, as it is saved now.
 */
export function billLinesFromRaw(
  raw: Json,
  billAmount: string | number | null | undefined,
  taxes: BillTaxOption[],
  categories: { sourceId: string; title: string | null }[] = [],
  currency?: string | null,
): BillLineDraft[] {
  const saved = (v: string) => roundMinorToCurrency(minor(v, currency), currency);
  const names = new Map(categories.map((c) => [c.sourceId, c.title?.trim()]));
  const draft = (row: Json) => {
    const { sourceId, name } = billLineCategory(row);
    const label = (sourceId && names.get(sourceId)) || name || "";
    const line = blankBillLine(label);
    if (sourceId) line.savedCategory = { sourceId, name, label };
    return line;
  };
  const stored = Array.isArray(raw.lines) ? raw.lines.filter(isRecord) : [];
  if (stored.length === 0) {
    // A bill with no lines (an old import): one line for its total.
    const line = draft(raw);
    line.rate = billAmount === undefined || billAmount === null ? "" : String(billAmount);
    return [line];
  }
  return stored.map((l) => {
    const line = draft(l);
    line.description = text(l.description);
    const amount = moneyText(l.amount ?? l.subtotal);
    const qty = text(l.quantity ?? l.qty);
    const rate = moneyText(l.unit_cost);
    line.quantity = qty || "1";
    line.rate = rate;
    if (!rate || billLineAmountMinor(line, currency) !== saved(amount)) {
      line.quantity = "1";
      line.rate = amount;
    }
    // Each tax: typed unless it's just the named tax's rate (of the amount, or of the amount plus
    // the first tax when compound). A tax that isn't in Settings → Taxes (an import) keeps its
    // name and amount.
    const slots = [1, 2].map((i) => ({
      name: text(l[`tax_name${i}`]),
      amount: moneyText(l[`tax_amount${i}`]),
    }));
    const kept = slots.filter((t) => t.name && t.amount && minor(t.amount, currency) !== 0);
    // An unnamed tax amount (an old import) is kept as typed on the first tax.
    if (kept.length === 0 && slots[0].amount && minor(slots[0].amount, currency) !== 0)
      kept.push({ name: "", amount: slots[0].amount });
    line.taxName = kept[0]?.name ?? "";
    line.taxName2 = kept[1]?.name ?? "";
    if (line.taxName && line.taxName2) {
      line.savedTaxes = {
        first: line.taxName,
        second: line.taxName2,
        compoundedTax: booleanFlag(l.compounded_tax ?? l.compoundedTax) === true,
      };
    }
    const auto = billLineTaxesMinor(line, taxes, currency);
    if (kept[0] && auto[0] !== saved(kept[0].amount))
      line.taxAmount = settleAmountText(kept[0].amount, currency);
    if (kept[1] && auto[1] !== saved(kept[1].amount))
      line.taxAmount2 = settleAmountText(kept[1].amount, currency);
    return line;
  });
}
