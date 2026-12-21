/**
 * Pure helpers for collapsible report sections and parent category rows (#1003).
 *
 * Rows opt in via optional `rowKey` and `parentKey` metadata. Only rows whose `rowKey` is
 * referenced by at least one child row's `parentKey` show a collapse toggle; collapsing a parent
 * hides every descendant (at any depth) on screen while keeping all rows in CSV exports and print.
 */
export type CollapsibleRow = {
  rowKey?: string;
  parentKey?: string;
};

/** Returns the set of `rowKey` values that have at least one child referencing them. */
export function collapsibleRowKeys(rows: readonly CollapsibleRow[]): Set<string> {
  const parentRefs = new Set<string>();
  for (const r of rows) {
    if (r.parentKey) parentRefs.add(r.parentKey);
  }
  const out = new Set<string>();
  for (const r of rows) {
    if (r.rowKey && parentRefs.has(r.rowKey)) out.add(r.rowKey);
  }
  return out;
}

/** Maps each `rowKey` to its immediate `parentKey` for multi-level ancestry checks. */
export function buildParentMap(rows: readonly CollapsibleRow[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const r of rows) {
    if (r.rowKey && r.parentKey) map.set(r.rowKey, r.parentKey);
  }
  return map;
}

/** True when any ancestor of `row` is currently collapsed. */
export function isRowCollapsedByAncestor(
  row: CollapsibleRow,
  collapsedKeys: ReadonlySet<string>,
  parentByKey: ReadonlyMap<string, string>,
): boolean {
  if (collapsedKeys.size === 0 || !row.parentKey) return false;
  let current: string | undefined = row.parentKey;
  const seen = new Set<string>();
  while (current && !seen.has(current)) {
    if (collapsedKeys.has(current)) return true;
    seen.add(current);
    current = parentByKey.get(current);
  }
  return false;
}

/** Returns a new Set with `rowKey` toggled. */
export function toggleCollapsedKey(
  collapsedKeys: ReadonlySet<string>,
  rowKey: string,
): Set<string> {
  const next = new Set(collapsedKeys);
  if (next.has(rowKey)) next.delete(rowKey);
  else next.add(rowKey);
  return next;
}
