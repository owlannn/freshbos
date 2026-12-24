import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_LAYOUT,
  isDefaultLayout,
  moveWidget,
  moveWidgetTo,
  normalizeLayout,
  readLegacyHidden,
  splitIntoColumns,
} from "./dashboard-layout";

describe("dashboard layout (#567)", () => {
  it("fills in widgets added since the layout was saved, and drops unknown ones", () => {
    expect(normalizeLayout(null)).toEqual(DEFAULT_LAYOUT);
    const known = ["a", "b", "c", "d"];
    expect(normalizeLayout({ order: ["c", "gone", "a"], hidden: ["gone", "b"] }, known)).toEqual({
      order: ["c", "d", "a", "b"],
      hidden: ["b"],
    });
    expect(normalizeLayout({ order: ["d"] }, known).order).toEqual(["a", "b", "c", "d"]);
  });

  it("moves widgets up, down and onto another", () => {
    expect(moveWidget(["a", "b", "c"], "c", -1)).toEqual(["a", "c", "b"]);
    expect(moveWidget(["a", "b", "c"], "a", -1)).toEqual(["a", "b", "c"]);
    expect(moveWidgetTo(["a", "b", "c"], "a", "c")).toEqual(["b", "c", "a"]);
    expect(moveWidgetTo(["a", "b", "c"], "c", "a")).toEqual(["c", "a", "b"]);
  });

  it("knows the default and reads the old per-browser choice", () => {
    expect(isDefaultLayout(normalizeLayout(null))).toBe(true);
    expect(isDefaultLayout(normalizeLayout({ hidden: ["bank"] }))).toBe(false);
    const storage = (v: string | null) => ({ getItem: () => v });
    expect(readLegacyHidden(storage(null))).toBeNull();
    expect(readLegacyHidden(storage('{"bank":true,"pl":false}'))).toEqual(["bank"]);
    expect(readLegacyHidden(storage("not json"))).toBeNull();
  });

  it("splits the cards into columns that keep the member's order (#1203)", () => {
    const ids = DEFAULT_LAYOUT.order;
    expect(splitIntoColumns(ids, 1)).toEqual([ids]);
    for (const count of [2, 3]) {
      for (const order of [ids, [...ids].reverse()]) {
        const columns = splitIntoColumns(order, count);
        expect(columns).toHaveLength(count);
        expect(columns.flat()).toEqual(order);
        expect(columns.every((c) => c.length > 0)).toBe(true);
      }
    }
    // Balanced by height: the short bank card doesn't count as much as a chart.
    expect(splitIntoColumns(["outstanding", "bank", "pl", "spending"], 2)).toEqual([
      ["outstanding", "bank"],
      ["pl", "spending"],
    ]);
    // Fewer cards than columns leave the last ones empty.
    expect(splitIntoColumns(["pl"], 3)).toEqual([["pl"], [], []]);
    expect(splitIntoColumns([], 2).flat()).toEqual([]);
  });
});
