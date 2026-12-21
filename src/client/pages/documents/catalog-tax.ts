/**
 * Resolves a saved catalog item's or service's default taxes (`tax1` / `tax2`) against the
 * business's configured taxes (#998). When both taxes are set, orders them with the same compound
 * rule (`lineCompounding`) that invoices, estimates and bills use: a compound tax beside a primary
 * tax goes second and marks `compoundedTax: true`.
 */
import { compoundTaxLookup, lineCompounding } from "../../../shared/document-math";

type Raw = Record<string, unknown>;

export type CatalogTaxRow = {
  sourceId: string;
  title?: string | null;
  name?: string | null;
  amount?: string | number | null;
  compound?: boolean | number | null;
  rawJson?: unknown;
};

export type CatalogLineTaxes = {
  taxName1?: string;
  taxPercent1?: number;
  taxName2?: string;
  taxPercent2?: number;
  compoundedTax?: boolean;
};

function parsePercent(v: unknown): number | null {
  if (v === undefined || v === null || v === "") return null;
  const inner = typeof v === "object" && v !== null && "amount" in v ? (v as Raw).amount : v;
  const n = Number(inner);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function emptyRef(ref: unknown): boolean {
  return (
    ref === undefined || ref === null || ref === "" || ref === 0 || ref === "0" || ref === false
  );
}

function resolveCatalogTax(
  ref: unknown,
  taxRows: ReadonlyArray<CatalogTaxRow>,
): { name: string; percent: number; compound: boolean } | null {
  if (emptyRef(ref)) return null;
  const key = String(ref).trim();
  const keyLower = key.toLowerCase();
  const row = taxRows.find((t) => {
    const tr = (t.rawJson && typeof t.rawJson === "object" ? t.rawJson : {}) as Raw;
    return (
      t.sourceId === key ||
      String(tr.taxid ?? tr.id ?? "") === key ||
      String(tr.name ?? t.name ?? t.title ?? "")
        .trim()
        .toLowerCase() === keyLower
    );
  });
  if (!row) return null;
  const tr = (row.rawJson && typeof row.rawJson === "object" ? row.rawJson : {}) as Raw;
  const name = String(tr.name ?? row.name ?? row.title ?? "").trim();
  const percent = parsePercent(tr.amount ?? row.amount);
  if (!name || percent === null) return null;
  return { name, percent, compound: Boolean(row.compound ?? tr.compound) };
}

/**
 * Maps a catalog item's or service's default taxes (`tax1`/`tax2`) to document line fields.
 * Never invents a tax name or rate; respects the business's Compound tax rule when two taxes apply.
 */
export function catalogItemTax(
  raw: Raw,
  taxRows: ReadonlyArray<CatalogTaxRow> | undefined,
  record?: Raw,
): CatalogLineTaxes {
  if (!taxRows || taxRows.length === 0) return {};
  const ref1 = record?.tax1SourceId ?? record?.tax1 ?? raw.tax1 ?? raw.taxName1;
  const ref2 = record?.tax2SourceId ?? record?.tax2 ?? raw.tax2 ?? raw.taxName2;
  const t1 = resolveCatalogTax(ref1, taxRows);
  const t2Raw = resolveCatalogTax(ref2, taxRows);
  const t2 = t2Raw && (!t1 || t2Raw.name.toLowerCase() !== t1.name.toLowerCase()) ? t2Raw : null;

  if (!t1 && !t2) return {};
  if (!t1 && t2) return { taxName1: t2.name, taxPercent1: t2.percent };
  if (t1 && !t2) return { taxName1: t1.name, taxPercent1: t1.percent };

  const isCompound = compoundTaxLookup(
    taxRows.map((t) => {
      const tr = (t.rawJson && typeof t.rawJson === "object" ? t.rawJson : {}) as Raw;
      return {
        name: String(tr.name ?? t.name ?? t.title ?? ""),
        compound: Boolean(t.compound ?? tr.compound),
      };
    }),
  );
  const { swap, compounded } = lineCompounding(
    { taxName1: t1!.name, taxName2: t2!.name },
    isCompound,
  );
  const [first, second] = swap ? [t2!, t1!] : [t1!, t2!];
  return {
    taxName1: first.name,
    taxPercent1: first.percent,
    taxName2: second.name,
    taxPercent2: second.percent,
    compoundedTax: compounded,
  };
}
