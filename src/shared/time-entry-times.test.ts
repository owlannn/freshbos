import { describe, expect, it } from "vite-plus/test";
import {
  clockString,
  durationInputError,
  entryLocalStart,
  entryStartMinutes,
  entryStartMs,
  parseClockTime,
  parseDurationInput,
  startEndToEntry,
  timerMinuteSeconds,
  timeWeekStart,
  timeEntryFormat,
  timeInvoiceFormat,
} from "./time-entry-times";

describe("parseClockTime", () => {
  it("reads 24-hour and AM/PM times", () => {
    expect(parseClockTime("09:30")).toBe(570);
    expect(parseClockTime("9:30")).toBe(570);
    expect(parseClockTime("930")).toBe(570);
    expect(parseClockTime("13:05")).toBe(785);
    expect(parseClockTime("9")).toBe(540);
    expect(parseClockTime("9am")).toBe(540);
    expect(parseClockTime("5:30 PM")).toBe(1050);
    expect(parseClockTime("12 AM")).toBe(0);
    expect(parseClockTime("12:15 p.m.")).toBe(735);
  });
  it("rejects anything else", () => {
    for (const v of ["", "25:00", "9:75", "13pm", "noon", null, undefined])
      expect(parseClockTime(v)).toBeNull();
  });
});

describe("startEndToEntry", () => {
  it("gives a local start and the seconds between", () => {
    expect(startEndToEntry("2026-03-02", "9:15", "11:45")).toEqual({
      startedAt: "2026-03-02T09:15:00",
      duration: 9000,
    });
  });
  it("needs an end after the start", () => {
    expect(startEndToEntry("2026-03-02", "10:00", "10:00")).toHaveProperty("error");
    expect(startEndToEntry("2026-03-02", "", "10:00")).toHaveProperty("error");
    expect(startEndToEntry("March 2", "9:00", "10:00")).toHaveProperty("error");
    expect(startEndToEntry("2026-03-02", "23:00", "00:30")).toHaveProperty("error");
  });
  it("takes an earlier end as the next morning when editing an entry past midnight", () => {
    expect(startEndToEntry("2026-03-02", "23:00", "00:30", true)).toEqual({
      startedAt: "2026-03-02T23:00:00",
      duration: 5400,
    });
    expect(startEndToEntry("2026-03-02", "23:00", "23:00", true)).toHaveProperty("error");
  });
});

describe("entryStartMinutes", () => {
  it("reads a local start as is, and converts a UTC timer start to the business timezone", () => {
    expect(entryStartMinutes("2026-03-02T09:15:00")).toBe(555);
    expect(entryStartMinutes("2026-03-02T14:15:00Z", "America/New_York")).toBe(555);
    expect(entryStartMinutes("2026-03-02")).toBeNull();
  });
  it("entryLocalStart converts an instant to the business's wall clock and keeps a local time", () => {
    expect(entryLocalStart("2026-12-21T01:30:00Z", "America/New_York")).toBe("2026-12-20T20:30:00");
    expect(entryLocalStart("2026-12-21T04:30:00Z", "America/New_York")).toBe("2026-12-20T23:30:00");
    expect(entryLocalStart("2026-12-21T05:00:00Z", "America/New_York")).toBe("2026-12-21T00:00:00");
    expect(entryLocalStart("2026-12-21T05:15:00Z", "America/New_York")).toBe("2026-12-21T00:15:00");
    expect(entryLocalStart("2026-12-20T14:30:00Z", "Asia/Tokyo")).toBe("2026-12-20T23:30:00");
    expect(entryLocalStart("2026-12-20T15:00:00Z", "Asia/Tokyo")).toBe("2026-12-21T00:00:00");
    expect(entryLocalStart("2026-12-20T15:15:00Z", "Asia/Tokyo")).toBe("2026-12-21T00:15:00");
    expect(entryLocalStart("2026-12-21T01:30:00.000Z", "America/New_York")).toBe(
      "2026-12-20T20:30:00",
    );
    expect(entryLocalStart("2026-07-01T20:30:00-04:00", "America/New_York")).toBe(
      "2026-07-01T20:30:00",
    );
    expect(entryLocalStart("2026-12-20T18:30:00", "America/New_York")).toBe("2026-12-20T18:30:00");
    expect(entryLocalStart("2026-12-20", "America/New_York")).toBe("2026-12-20");
    expect(entryLocalStart("2026-12-21T01:30:00Z", "Not/AZone")).toBe("2026-12-21T01:30:00");
  });
  it("entryStartMs reads a local time in the business timezone, across clock changes", () => {
    const ny = "America/New_York";
    expect(entryStartMs("2026-12-20T18:30:00", ny)).toBe(Date.parse("2026-12-20T23:30:00Z"));
    expect(entryStartMs("2026-12-20T23:30:00", ny)).toBe(Date.parse("2026-12-21T04:30:00Z"));
    expect(entryStartMs("2026-12-21T00:15:00", ny)).toBe(Date.parse("2026-12-21T05:15:00Z"));
    expect(entryStartMs("2026-12-21T00:15:00", "Asia/Tokyo")).toBe(
      Date.parse("2026-12-20T15:15:00Z"),
    );
    expect(entryStartMs("2026-07-01T20:30:00", ny)).toBe(Date.parse("2026-07-02T00:30:00Z"));
    // Clocks go forward at 2 AM on Mar 8 and back at 2 AM on Nov 1, 2026.
    expect(entryStartMs("2026-03-08T01:59:00", ny)).toBe(Date.parse("2026-03-08T06:59:00Z"));
    expect(entryStartMs("2026-03-08T03:00:00", ny)).toBe(Date.parse("2026-03-08T07:00:00Z"));
    expect(entryStartMs("2026-11-01T03:00:00", ny)).toBe(Date.parse("2026-11-01T08:00:00Z"));
    expect(entryStartMs("2026-04-05T03:30:00", "Australia/Sydney")).toBe(
      Date.parse("2026-04-04T17:30:00Z"),
    );
    expect(entryStartMs("2026-10-04T03:30:00", "Australia/Sydney")).toBe(
      Date.parse("2026-10-03T16:30:00Z"),
    );
    expect(entryStartMs("2026-12-20T18:30:00.250", ny)).toBe(
      Date.parse("2026-12-20T23:30:00.250Z"),
    );
    expect(entryStartMs("2026-12-21T01:30:00Z", ny)).toBe(Date.parse("2026-12-21T01:30:00Z"));
    expect(entryStartMs("2026-12-20T18:30:00", "UTC")).toBe(Date.parse("2026-12-20T18:30:00Z"));
  });
  it("clockString wraps past midnight", () => {
    expect(clockString(555)).toBe("09:15");
    expect(clockString(1440 + 30)).toBe("00:30");
  });
});

it("formats default safely", () => {
  expect(timeEntryFormat("startEnd")).toBe("startEnd");
  expect(timeEntryFormat("x")).toBe("duration");
  expect(timeInvoiceFormat(undefined)).toBe("detailed");
  expect(timeInvoiceFormat("grouped")).toBe("grouped");
  expect(timeInvoiceFormat("summary")).toBeNull();
});

describe("parseDurationInput", () => {
  it("reads H:MM, decimals and 1h30m (#275)", () => {
    expect(parseDurationInput("1:30")).toBe(5400);
    expect(parseDurationInput("0:90")).toBe(5400);
    expect(parseDurationInput("1.5")).toBe(5400);
    expect(parseDurationInput("1h30m")).toBe(5400);
    expect(parseDurationInput("1h 30m")).toBe(5400);
    expect(parseDurationInput("2h")).toBe(7200);
    expect(parseDurationInput("45m")).toBe(2700);
    expect(parseDurationInput("90 min")).toBe(5400);
    expect(parseDurationInput("1.5h")).toBe(5400);
    expect(parseDurationInput("")).toBe(0);
    expect(parseDurationInput("abc")).toBeNull();
    expect(parseDurationInput("h")).toBeNull();
  });
  it("says whether a refused duration isn't one or is zero", () => {
    for (const v of ["-1:00", "1:2abc", "1:1.5", "-1:90"])
      expect(durationInputError(v)).toBe(
        `"${v}" is not a valid duration. Use h:mm (e.g. 1:30) or hours (e.g. 1.5).`,
      );
    for (const v of ["", "0:00", "0.00001"])
      expect(durationInputError(v)).toBe("Enter a duration greater than zero (e.g. 1:30)");
  });
});

describe("timer rounding and week start", () => {
  it("rounds a timer to the nearest minute, at least one", () => {
    expect(timerMinuteSeconds(89)).toBe(60);
    expect(timerMinuteSeconds(90)).toBe(120);
    expect(timerMinuteSeconds(5)).toBe(60);
  });
  it("reads the week start day, Sunday by default", () => {
    expect(timeWeekStart(1)).toBe(1);
    expect(timeWeekStart("6")).toBe(6);
    expect(timeWeekStart(undefined)).toBe(0);
    expect(timeWeekStart(9)).toBe(0);
  });
});
