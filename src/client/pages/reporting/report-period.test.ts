// #962: a report's period between the URL and the Settings drawer.
import { describe, expect, it } from "vite-plus/test";
import { DEFAULT_RANGE_PRESETS } from "../../../shared/report-presets";
import { periodFromSearch, periodOptions, periodToSearch } from "./report-period";

const range = { asOf: false, presets: DEFAULT_RANGE_PRESETS };
const asOf = { asOf: true, presets: [] };
const today = "2026-12-20";
const cal = { fiscalStartMonth: 1, fiscalStartDay: 1, weekStart: 0 };

describe("range reports", () => {
  it("default to This Year, with no params", () => {
    const p = periodFromSearch({}, range, today, cal);
    expect(p).toEqual({ preset: "thisYear", start: "2026-01-01", end: "2026-12-31" });
    expect(periodToSearch(p, range)).toEqual({});
  });

  it("keep a preset by name, so the link stays relative to today", () => {
    const p = periodFromSearch({ preset: "lastMonth" }, range, today, cal);
    expect(p).toEqual({ preset: "lastMonth", start: "2026-11-01", end: "2026-11-30" });
    expect(periodToSearch(p, range)).toEqual({ preset: "lastMonth" });
    expect(periodFromSearch({ preset: "lastMonth" }, range, "2027-03-02", cal)).toMatchObject({
      start: "2027-02-01",
      end: "2027-02-28",
    });
  });

  it("keep a custom range as dates", () => {
    const p = periodFromSearch({ start: "2026-02-03", end: "2026-04-05" }, range, today, cal);
    expect(p).toEqual({ preset: "custom", start: "2026-02-03", end: "2026-04-05" });
    expect(periodToSearch(p, range)).toEqual({ start: "2026-02-03", end: "2026-04-05" });
  });

  it("ignore an As Of preset", () => {
    expect(periodFromSearch({ preset: "endOfLastMonth" }, range, today, cal).preset).toBe(
      "thisYear",
    );
  });

  it("list the presets, then older years, All Time", () => {
    expect(periodOptions(range, today, cal).map((o) => o.value)).toContain("lastQuarter");
  });
});

describe("As Of reports", () => {
  it("default to Today, with no params", () => {
    const p = periodFromSearch({}, asOf, today, cal);
    expect(p).toEqual({ preset: "today", start: today, end: today });
    expect(periodToSearch(p, asOf)).toEqual({});
  });

  it("keep an As Of preset by name", () => {
    const p = periodFromSearch({ preset: "endOfLastQuarter" }, asOf, today, cal);
    expect(p).toEqual({ preset: "endOfLastQuarter", start: "2026-09-30", end: "2026-09-30" });
    expect(periodToSearch(p, asOf)).toEqual({ preset: "endOfLastQuarter" });
  });

  it("keep a chosen date as asOf (and read the old end param)", () => {
    const p = periodFromSearch({ asOf: "2026-05-05" }, asOf, today, cal);
    expect(p).toEqual({ preset: "custom", start: "2026-05-05", end: "2026-05-05" });
    expect(periodToSearch(p, asOf)).toEqual({ asOf: "2026-05-05" });
    expect(periodFromSearch({ end: "2026-05-06" }, asOf, today, cal).end).toBe("2026-05-06");
  });

  it("list the As Of presets", () => {
    expect(periodOptions(asOf, today, cal).map((o) => o.label)).toEqual([
      "Today",
      "End of Last Month",
      "End of Last Quarter",
      "End of Last Year",
    ]);
  });
});
