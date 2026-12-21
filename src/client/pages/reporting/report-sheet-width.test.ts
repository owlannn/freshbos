import { describe, expect, it } from "vite-plus/test";
import { resolveSheetExpanded, toggleSheetExpanded } from "./report-sheet-width";
import type { SheetWidthOverride } from "./report-sheet-width";

describe("report sheet width Expand / Collapse (#1078)", () => {
  it("opens wide reports expanded by default and collapses/expands on click", () => {
    let override: SheetWidthOverride = null;
    expect(resolveSheetExpanded("revenue-by-client", true, override)).toBe(true);

    override = toggleSheetExpanded("revenue-by-client", true, override);
    expect(resolveSheetExpanded("revenue-by-client", true, override)).toBe(false);

    override = toggleSheetExpanded("revenue-by-client", true, override);
    expect(resolveSheetExpanded("revenue-by-client", true, override)).toBe(true);
  });

  it("opens narrow reports at standard width and expands/collapses on click", () => {
    let override: SheetWidthOverride = null;
    expect(resolveSheetExpanded("balance-sheet", false, override)).toBe(false);

    override = toggleSheetExpanded("balance-sheet", false, override);
    expect(resolveSheetExpanded("balance-sheet", false, override)).toBe(true);

    override = toggleSheetExpanded("balance-sheet", false, override);
    expect(resolveSheetExpanded("balance-sheet", false, override)).toBe(false);
  });

  it("resets the manual override when navigating to a different report", () => {
    const collapsed = toggleSheetExpanded("recurring-revenue", true, null);
    expect(resolveSheetExpanded("recurring-revenue", true, collapsed)).toBe(false);

    // Navigating to another wide report opens it expanded at its default width.
    expect(resolveSheetExpanded("revenue-by-client", true, collapsed)).toBe(true);
    // Navigating to a narrow report opens it at standard width.
    expect(resolveSheetExpanded("balance-sheet", false, collapsed)).toBe(false);
  });

  it("follows data-driven wide reports (>6 columns) until the user toggles", () => {
    // Before columns load, isWideReport may be false; once loaded (>6 cols), it becomes true.
    expect(resolveSheetExpanded("recurring-revenue-details", false, null)).toBe(false);
    expect(resolveSheetExpanded("recurring-revenue-details", true, null)).toBe(true);

    // Once the user clicks Collapse, it stays collapsed even while isWideReport is true.
    const collapsed = toggleSheetExpanded("recurring-revenue-details", true, null);
    expect(resolveSheetExpanded("recurring-revenue-details", true, collapsed)).toBe(false);
  });
});
