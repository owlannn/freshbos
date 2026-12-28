import { useMemo } from "react";
import { compoundTaxLookup } from "../../../shared/document-math";
import { isActiveTax, uniqueTaxesByName } from "../../../shared/tax-settings";
import type { TaxRow } from "../../../shared/tax-settings";
import { useResourceList } from "../../lib/api";

// A deleted tax can still price a saved line, even if it was the only tax on that line.
export function editorTaxes(rows: TaxRow[]) {
  const active = rows.filter(isActiveTax);
  const seen = new Set<string>();
  const options = active.flatMap((t) => {
    const name = t.name?.trim();
    const percent = Number(t.amount) || 0;
    const key = `${name}:${percent}`;
    if (!name || seen.has(key)) return [];
    seen.add(key);
    return [{ id: t.sourceId, name, percent, number: t.number ?? undefined }];
  });
  return { active, options, isCompound: compoundTaxLookup(uniqueTaxesByName(rows)) };
}

export function useEditorTaxes() {
  const taxesQuery = useResourceList<TaxRow>("taxes", undefined, {
    list: { includeArchived: true },
  });
  const taxes = useMemo(() => taxesQuery.data && editorTaxes(taxesQuery.data), [taxesQuery.data]);
  return { taxesQuery, taxes };
}
