// Applied filter chips resolve option labels instead of raw option values (#1092).
import { describe, expect, it } from "vite-plus/test";
import { filterOptionLabel } from "./ListTable";
import type { FilterField } from "./ListTable";

describe("filterOptionLabel (#1092)", () => {
  it("returns the matching label for { value, label } select options", () => {
    const projectField: FilterField = {
      key: "project",
      label: "Project",
      type: "select",
      options: [
        { value: "3", label: "Website Redesign" },
        { value: "7", label: "Brand Refresh" },
      ],
    };
    expect(filterOptionLabel(projectField, "3")).toBe("Website Redesign");
    expect(filterOptionLabel(projectField, "7")).toBe("Brand Refresh");
  });

  it("returns the matching label for Items tax filter options", () => {
    const taxField: FilterField = {
      key: "tax",
      label: "Tax",
      type: "select",
      options: [{ value: "HST", label: "HST (13%)" }],
    };
    expect(filterOptionLabel(taxField, "HST")).toBe("HST (13%)");
  });

  it("supports plain string options and falls back to the raw value when unmatched", () => {
    const statusField: FilterField = {
      key: "status",
      label: "Billing Status",
      type: "select",
      options: ["Billed", "Unbilled"],
    };
    expect(filterOptionLabel(statusField, "Billed")).toBe("Billed");
    expect(filterOptionLabel(statusField, "Other")).toBe("Other");
    expect(filterOptionLabel(undefined, "3")).toBe("3");
  });
});
