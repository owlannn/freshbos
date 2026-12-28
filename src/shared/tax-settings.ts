export type TaxRow = {
  id: number;
  sourceId: string;
  name: string | null;
  amount: string | null;
  number: string | null;
  compound: boolean | null;
  visibilityState: number | null;
};

export const taxKey = (name: string | null | undefined) => (name ?? "").trim().toLowerCase();

/** True for a tax that hasn't been deleted or archived (visibilityState 0 or null). */
export function isActiveTax(t: { visibilityState?: number | null }): boolean {
  return (t.visibilityState ?? 0) !== 1 && (t.visibilityState ?? 0) !== 2;
}

/**
 * Orders taxes so active rows come first (oldest first, as before), followed by archived/deleted
 * rows (newest first). Lookups by tax name then prefer an active tax while still finding a deleted
 * tax's number, rate, compound flag and account mapping for historical transactions (#998).
 */
export function activeFirstTaxes<T extends { id?: number | null; visibilityState?: number | null }>(
  rows: readonly T[],
): T[] {
  return [...rows].sort((a, b) => {
    const aa = isActiveTax(a) ? 0 : 1;
    const ba = isActiveTax(b) ? 0 : 1;
    if (aa !== ba) return aa - ba;
    const ai = a.id ?? 0;
    const bi = b.id ?? 0;
    return aa === 0 ? ai - bi : bi - ai;
  });
}

/** One tax per case-insensitive name, preferring active rows over archived/deleted ones (#998). */
export function uniqueTaxesByName<
  T extends { id?: number | null; name?: string | null; visibilityState?: number | null },
>(rows: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const t of activeFirstTaxes(rows)) {
    const key = taxKey(t.name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}
