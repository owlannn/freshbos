// #962: report date presets (FreshBooks' This/Last Month, Quarter, Year, Week and the As Of dates).
import { describe, expect, it } from "vite-plus/test";
import { todayISO } from "./business";
import {
  asOfPreset,
  asOfPresetOptions,
  DEFAULT_RANGE_PRESETS,
  quarterRange,
  rangePreset,
  rangePresetOptions,
  TIME_RANGE_PRESETS,
  weekRange,
} from "./report-presets";

describe("range presets", () => {
  const today = "2026-12-20"; // a Sunday

  it("covers the calendar month, this one and the last", () => {
    expect(rangePreset("thisMonth", today)).toEqual({ start: "2026-12-01", end: "2026-12-31" });
    expect(rangePreset("lastMonth", today)).toEqual({ start: "2026-11-01", end: "2026-11-30" });
    // January's last month is last year's December.
    expect(rangePreset("lastMonth", "2027-01-15")).toEqual({
      start: "2026-12-01",
      end: "2026-12-31",
    });
    // February in a leap year.
    expect(rangePreset("lastMonth", "2028-03-31")).toEqual({
      start: "2028-02-01",
      end: "2028-02-29",
    });
  });

  it("covers calendar quarters for a January fiscal year", () => {
    expect(rangePreset("thisQuarter", today)).toEqual({ start: "2026-10-01", end: "2026-12-31" });
    expect(rangePreset("lastQuarter", today)).toEqual({ start: "2026-07-01", end: "2026-09-30" });
    expect(rangePreset("lastQuarter", "2026-02-10")).toEqual({
      start: "2025-10-01",
      end: "2025-12-31",
    });
    expect(rangePreset("thisQuarter", "2026-04-01")).toEqual({
      start: "2026-04-01",
      end: "2026-06-30",
    });
  });

  it("follows the fiscal year for quarters and years", () => {
    // A fiscal year from April 1 (a March 31 year end).
    const april = { fiscalStartMonth: 4, fiscalStartDay: 1 };
    expect(rangePreset("thisQuarter", "2026-12-20", april)).toEqual({
      start: "2026-10-01",
      end: "2026-12-31",
    });
    expect(rangePreset("thisQuarter", "2027-02-01", april)).toEqual({
      start: "2027-01-01",
      end: "2027-03-31",
    });
    expect(rangePreset("lastQuarter", "2026-05-01", april)).toEqual({
      start: "2026-01-01",
      end: "2026-03-31",
    });
    expect(rangePreset("thisYear", "2026-02-01", april)).toEqual({
      start: "2025-04-01",
      end: "2026-03-31",
    });
    expect(rangePreset("lastYear", "2026-02-01", april)).toEqual({
      start: "2024-04-01",
      end: "2025-03-31",
    });
    // The UK tax year: April 6 to April 5.
    const uk = { fiscalStartMonth: 4, fiscalStartDay: 6 };
    expect(rangePreset("thisQuarter", "2026-04-05", uk)).toEqual({
      start: "2026-01-06",
      end: "2026-04-05",
    });
    expect(rangePreset("thisQuarter", "2026-04-06", uk)).toEqual({
      start: "2026-04-06",
      end: "2026-07-05",
    });
  });

  it("clamps quarter starts to short months", () => {
    // A December 30 year end: the fiscal year starts December 31.
    const cal = { fiscalStartMonth: 12, fiscalStartDay: 31 };
    expect(quarterRange("2026-05-15", cal)).toEqual({ start: "2026-03-31", end: "2026-06-29" });
    expect(quarterRange("2026-07-01", cal)).toEqual({ start: "2026-06-30", end: "2026-09-29" });
  });

  it("starts weeks on the business's week start", () => {
    // 2026-12-20 is a Sunday; 2026-12-23 a Wednesday.
    expect(weekRange("2026-12-23", 0)).toEqual({ start: "2026-12-20", end: "2026-12-26" });
    expect(weekRange("2026-12-23", 1)).toEqual({ start: "2026-12-21", end: "2026-12-27" });
    expect(weekRange("2026-12-20", 1)).toEqual({ start: "2026-12-14", end: "2026-12-20" });
    expect(weekRange("2026-12-23", 6)).toEqual({ start: "2026-12-19", end: "2026-12-25" });
    expect(rangePreset("thisWeek", "2026-12-23", { weekStart: 1 })).toEqual({
      start: "2026-12-21",
      end: "2026-12-27",
    });
    expect(rangePreset("lastWeek", "2026-12-23", { weekStart: 1 })).toEqual({
      start: "2026-12-14",
      end: "2026-12-20",
    });
    // A week across the new year.
    expect(rangePreset("thisWeek", "2027-01-01")).toEqual({
      start: "2026-12-27",
      end: "2027-01-02",
    });
    // A bad week start falls back to Sunday.
    expect(weekRange("2026-12-23", 9)).toEqual({ start: "2026-12-20", end: "2026-12-26" });
  });

  it("knows bare fiscal years and All Time, and nothing else", () => {
    expect(rangePreset("2023", today)).toEqual({ start: "2023-01-01", end: "2023-12-31" });
    expect(rangePreset("allTime", today)).toEqual({ start: "1900-01-01", end: "9999-12-31" });
    expect(rangePreset("nextMonth", today)).toBeNull();
  });

  it("rolls twelve months back and forward, and runs the rest of a period from today (#972)", () => {
    expect(rangePreset("last12Months", today)).toEqual({ start: "2026-01-01", end: today });
    expect(rangePreset("next12Months", today)).toEqual({ start: today, end: "2027-11-30" });
    expect(rangePreset("last12Months", "2026-03-31")).toEqual({
      start: "2025-04-01",
      end: "2026-03-31",
    });
    expect(rangePreset("thisMonthFromToday", today)).toEqual({ start: today, end: "2026-12-31" });
    expect(rangePreset("thisQuarterFromToday", "2026-05-10")).toEqual({
      start: "2026-05-10",
      end: "2026-06-30",
    });
    expect(rangePreset("thisYearFromToday", "2026-05-10")).toEqual({
      start: "2026-05-10",
      end: "2026-12-31",
    });
    // Quarters and years are the fiscal year's (here starting July 1).
    const fiscal = { fiscalStartMonth: 7, fiscalStartDay: 1 };
    expect(rangePreset("thisYearFromToday", "2026-05-10", fiscal)).toEqual({
      start: "2026-05-10",
      end: "2026-06-30",
    });
    expect(rangePreset("thisQuarterFromToday", "2026-08-02", fiscal)).toEqual({
      start: "2026-08-02",
      end: "2026-09-30",
    });
    const labels = rangePresetOptions(["last12Months", "thisMonthFromToday"], today).map(
      (o) => o.label,
    );
    expect(labels).toEqual(["Last 12 Months", "This Month (From Today)", "All Time"]);
  });

  it("uses the business's date, not UTC, for today", () => {
    // 03:00 UTC on January 1 is still December 31 in Vancouver.
    const now = new Date("2027-01-01T03:00:00Z");
    const vancouver = todayISO("America/Vancouver", now);
    expect(vancouver).toBe("2026-12-31");
    expect(rangePreset("thisMonth", vancouver)).toEqual({
      start: "2026-12-01",
      end: "2026-12-31",
    });
    expect(rangePreset("thisYear", vancouver)).toEqual({ start: "2026-01-01", end: "2026-12-31" });
    // And 23:00 UTC on December 31 is already January 1 in Tokyo.
    const tokyo = todayISO("Asia/Tokyo", new Date("2026-12-31T23:00:00Z"));
    expect(tokyo).toBe("2027-01-01");
    expect(rangePreset("lastMonth", tokyo)).toEqual({ start: "2026-12-01", end: "2026-12-31" });
    expect(rangePreset("thisQuarter", tokyo)).toEqual({ start: "2027-01-01", end: "2027-03-31" });
  });
});

describe("As Of presets", () => {
  it("gives today and the ends of the last month, quarter and year", () => {
    expect(asOfPreset("today", "2026-12-20")).toBe("2026-12-20");
    expect(asOfPreset("endOfLastMonth", "2026-12-20")).toBe("2026-11-30");
    expect(asOfPreset("endOfLastMonth", "2026-03-01")).toBe("2026-02-28");
    expect(asOfPreset("endOfLastQuarter", "2026-12-20")).toBe("2026-09-30");
    expect(asOfPreset("endOfLastQuarter", "2026-01-01")).toBe("2025-12-31");
    expect(asOfPreset("endOfLastYear", "2026-12-20")).toBe("2025-12-31");
    expect(asOfPreset("tomorrow", "2026-12-20")).toBeNull();
  });

  it("follows the fiscal year", () => {
    const july = { fiscalStartMonth: 7, fiscalStartDay: 1 };
    expect(asOfPreset("endOfLastYear", "2026-12-20", july)).toBe("2026-06-30");
    expect(asOfPreset("endOfLastQuarter", "2026-12-20", july)).toBe("2026-09-30");
    expect(asOfPreset("endOfLastQuarter", "2026-08-20", july)).toBe("2026-06-30");
  });
});

describe("preset options", () => {
  it("lists the presets in order, then older fiscal years and All Time", () => {
    const options = rangePresetOptions(DEFAULT_RANGE_PRESETS, "2026-12-20");
    expect(options.map((o) => o.value)).toEqual([
      "thisMonth",
      "lastMonth",
      "thisQuarter",
      "lastQuarter",
      "thisYear",
      "lastYear",
      "2024",
      "2023",
      "2022",
      "allTime",
    ]);
    expect(options.find((o) => o.value === "thisYear")?.label).toBe("This Year (2026)");
    expect(options.find((o) => o.value === "lastMonth")).toMatchObject({
      label: "Last Month",
      start: "2026-11-01",
      end: "2026-11-30",
    });
  });

  it("names fiscal years that span two calendar years", () => {
    const options = rangePresetOptions(DEFAULT_RANGE_PRESETS, "2026-12-20", {
      fiscalStartMonth: 4,
    });
    expect(options.find((o) => o.value === "thisYear")?.label).toBe("This Year (2026–27)");
  });

  it("offers the weeks on time reports", () => {
    const options = rangePresetOptions(TIME_RANGE_PRESETS, "2026-12-23", { weekStart: 1 });
    expect(options.slice(0, 2)).toEqual([
      { value: "thisWeek", label: "This Week", start: "2026-12-21", end: "2026-12-27" },
      { value: "lastWeek", label: "Last Week", start: "2026-12-14", end: "2026-12-20" },
    ]);
  });

  it("lists the As Of presets", () => {
    expect(asOfPresetOptions("2026-12-20").map((o) => [o.label, o.end])).toEqual([
      ["Today", "2026-12-20"],
      ["End of Last Month", "2026-11-30"],
      ["End of Last Quarter", "2026-09-30"],
      ["End of Last Year", "2025-12-31"],
    ]);
  });
});
