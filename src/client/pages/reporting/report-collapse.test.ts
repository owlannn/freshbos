import { describe, expect, it } from "vite-plus/test";
import {
  buildParentMap,
  collapsibleRowKeys,
  isRowCollapsedByAncestor,
  toggleCollapsedKey,
} from "./report-collapse";

describe("collapsible report sections (#1003)", () => {
  const rows = [
    { label: "Income", rowKey: "income" },
    { label: "Sales", rowKey: "income:sales", parentKey: "income" },
    { label: "Invoice", parentKey: "income:sales" },
    { label: "Billed Expenses", parentKey: "income:sales" },
    { label: "Other", rowKey: "income:other", parentKey: "income" }, // leaf with rowKey
    { label: "Total Income" },
  ];

  it("only marks rows that actually have children as collapsible", () => {
    const keys = collapsibleRowKeys(rows);
    expect([...keys]).toEqual(["income", "income:sales"]);
    expect(keys.has("income:other")).toBe(false);
  });

  it("folds direct children and multi-level descendants when an ancestor is collapsed", () => {
    const parentByKey = buildParentMap(rows);
    // Collapsing Sales hides Invoice & Billed Expenses, but keeps Sales & Income visible.
    const salesCollapsed = toggleCollapsedKey(new Set(), "income:sales");
    expect(
      rows
        .filter((r) => !isRowCollapsedByAncestor(r, salesCollapsed, parentByKey))
        .map((r) => r.label),
    ).toEqual(["Income", "Sales", "Other", "Total Income"]);

    // Collapsing Income hides Sales, Invoice, Billed Expenses, and Other, while keeping Total Income.
    const incomeCollapsed = toggleCollapsedKey(new Set(), "income");
    expect(
      rows
        .filter((r) => !isRowCollapsedByAncestor(r, incomeCollapsed, parentByKey))
        .map((r) => r.label),
    ).toEqual(["Income", "Total Income"]);

    // Toggling again expands it back.
    const expanded = toggleCollapsedKey(incomeCollapsed, "income");
    expect(expanded.size).toBe(0);
    expect(rows.filter((r) => !isRowCollapsedByAncestor(r, expanded, parentByKey))).toHaveLength(
      rows.length,
    );
  });

  it("guards against parent cycles without hanging", () => {
    const cyclic = [
      { rowKey: "a", parentKey: "b" },
      { rowKey: "b", parentKey: "a" },
    ];
    const parentByKey = buildParentMap(cyclic);
    expect(isRowCollapsedByAncestor(cyclic[0], new Set(["other"]), parentByKey)).toBe(false);
    expect(isRowCollapsedByAncestor(cyclic[0], new Set(["b"]), parentByKey)).toBe(true);
  });
});
