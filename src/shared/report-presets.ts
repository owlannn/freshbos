/**
 * Report date presets (#962): the named periods FreshBooks' report filters offer, as date ranges.
 *
 * - Range reports: This/Last Week, This/Last Month, This/Last Quarter, This/Last Year, All Time,
 *   and a bare fiscal year ("2023").
 * - Recurring Revenue (#972): Last/Next 12 Months, and This Month/Quarter/Year (From Today).
 * - As Of reports: Today, End of Last Month, End of Last Quarter, End of Last Year.
 *
 * Everything is worked out from `today`, the business's own date (todayISO(business timezone)), so a
 * report opened at 11 pm in Vancouver on December 31 still says "This Month" is December. Years are
 * the business's fiscal years (Settings → fiscal year end) and quarters are the fiscal year's
 * quarters: with a January 1 start they are the calendar quarters. Weeks start on the business's
 * week start (Settings → Time Tracking → Week starts on), Sunday by default. Months are calendar
 * months.
 *
 * Pure functions on YYYY-MM-DD strings (UTC date math, no local time), shared by the report page,
 * its tests and anything on the server that needs the same periods.
 */
import { fiscalYearLabel, fiscalYearOf, fiscalYearRange } from "./fiscal-year";

export const RANGE_PRESET_KEYS = [
  "thisWeek",
  "lastWeek",
  "thisMonth",
  "lastMonth",
  "thisQuarter",
  "lastQuarter",
  "thisYear",
  "lastYear",
  "allTime",
  // Recurring Revenue (#972): rolling twelve months, and the rest of a period from today.
  "last12Months",
  "next12Months",
  "thisMonthFromToday",
  "thisQuarterFromToday",
  "thisYearFromToday",
] as const;
export type RangePresetKey = (typeof RANGE_PRESET_KEYS)[number];

export const AS_OF_PRESET_KEYS = [
  "today",
  "endOfLastMonth",
  "endOfLastQuarter",
  "endOfLastYear",
] as const;
export type AsOfPresetKey = (typeof AS_OF_PRESET_KEYS)[number];

export type PresetCalendar = {
  /** Month (1-12) the fiscal year starts in. */
  fiscalStartMonth?: number;
  /** Day of that month the fiscal year starts on. */
  fiscalStartDay?: number;
  /** First day of the week: 0 = Sunday … 6 = Saturday. */
  weekStart?: number;
};

export type DateRange = { start: string; end: string };

/** The range All Time stands for (the server treats it as "everything"). */
export const ALL_TIME: DateRange = { start: "1900-01-01", end: "9999-12-31" };

const pad = (n: number) => String(n).padStart(2, "0");
const DAY = 86_400_000;

function toUtc(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}

function fromUtc(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** `date` moved by `days` days. */
export function addDays(date: string, days: number): string {
  return fromUtc(toUtc(date) + days * DAY);
}

/** Last day of month `m` (1-12, may overflow into other years) of year `y`. */
function lastDayOfMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** Day `d` of month `m` (1-based, may overflow), clamped to the month's last day. */
function clampedDate(y: number, m: number, d: number): string {
  const first = new Date(Date.UTC(y, m - 1, 1));
  const yy = first.getUTCFullYear();
  const mm = first.getUTCMonth() + 1;
  return `${yy}-${pad(mm)}-${pad(Math.min(d, lastDayOfMonth(yy, mm)))}`;
}

function fiscalStart(cal: PresetCalendar) {
  const month =
    cal.fiscalStartMonth && cal.fiscalStartMonth >= 1 && cal.fiscalStartMonth <= 12
      ? Math.floor(cal.fiscalStartMonth)
      : 1;
  const day =
    cal.fiscalStartDay && cal.fiscalStartDay >= 1 && cal.fiscalStartDay <= 31
      ? Math.floor(cal.fiscalStartDay)
      : 1;
  return { month, day };
}

/** The calendar month containing `date`, `offset` months away (−1 = last month). */
export function monthRange(date: string, offset = 0): DateRange {
  const [y, m] = date.split("-").map(Number);
  const first = new Date(Date.UTC(y, m - 1 + offset, 1));
  const yy = first.getUTCFullYear();
  const mm = first.getUTCMonth() + 1;
  return { start: `${yy}-${pad(mm)}-01`, end: `${yy}-${pad(mm)}-${pad(lastDayOfMonth(yy, mm))}` };
}

/** The week containing `date`, `offset` weeks away, starting on `weekStart` (0 = Sunday). */
export function weekRange(date: string, weekStart = 0, offset = 0): DateRange {
  const ws = Number.isInteger(weekStart) && weekStart >= 0 && weekStart <= 6 ? weekStart : 0;
  const dow = new Date(toUtc(date)).getUTCDay();
  const back = (dow - ws + 7) % 7;
  const start = addDays(date, -back + offset * 7);
  return { start, end: addDays(start, 6) };
}

/** The fiscal quarter containing `date`, `offset` quarters away. */
export function quarterRange(date: string, cal: PresetCalendar = {}, offset = 0): DateRange {
  const { month, day } = fiscalStart(cal);
  const fy = fiscalYearOf(date, month, day);
  // The quarter starts are the fiscal year's start plus 0, 3, 6 and 9 months (the day clamped to
  // the month's length, so a December 31 start gives March 31, June 30, September 30).
  const startOf = (q: number) => clampedDate(fy, month + q * 3, day);
  let q = 3;
  while (q > 0 && startOf(q) > date) q--;
  const target = q + offset;
  const start = startOf(target);
  const end = addDays(startOf(target + 1), -1);
  return { start, end };
}

/** The fiscal year containing `date`, `offset` years away. */
export function yearRange(date: string, cal: PresetCalendar = {}, offset = 0): DateRange {
  const { month, day } = fiscalStart(cal);
  return fiscalYearRange(fiscalYearOf(date, month, day) + offset, month, day);
}

export function isRangePresetKey(value: string): value is RangePresetKey {
  return (RANGE_PRESET_KEYS as readonly string[]).includes(value);
}

export function isAsOfPresetKey(value: string): value is AsOfPresetKey {
  return (AS_OF_PRESET_KEYS as readonly string[]).includes(value);
}

/**
 * The dates a range preset covers on `today`: a named preset or a bare fiscal year ("2023").
 * Null for anything else.
 */
export function rangePreset(
  preset: string,
  today: string,
  cal: PresetCalendar = {},
): DateRange | null {
  const { month, day } = fiscalStart(cal);
  if (/^\d{4}$/.test(preset)) return fiscalYearRange(Number(preset), month, day);
  switch (preset) {
    case "thisWeek":
      return weekRange(today, cal.weekStart);
    case "lastWeek":
      return weekRange(today, cal.weekStart, -1);
    case "thisMonth":
      return monthRange(today);
    case "lastMonth":
      return monthRange(today, -1);
    case "thisQuarter":
      return quarterRange(today, cal);
    case "lastQuarter":
      return quarterRange(today, cal, -1);
    case "thisYear":
      return yearRange(today, cal);
    case "lastYear":
      return yearRange(today, cal, -1);
    case "allTime":
      return { ...ALL_TIME };
    // The twelve months up to today: from the first of the month eleven months back.
    case "last12Months":
      return { start: monthRange(today, -11).start, end: today };
    // Today through the end of the month eleven months ahead (twelve month ends).
    case "next12Months":
      return { start: today, end: monthRange(today, 11).end };
    case "thisMonthFromToday":
      return { start: today, end: monthRange(today).end };
    case "thisQuarterFromToday":
      return { start: today, end: quarterRange(today, cal).end };
    case "thisYearFromToday":
      return { start: today, end: yearRange(today, cal).end };
    default:
      return null;
  }
}

/** The date an As Of preset stands for on `today`, or null for anything else. */
export function asOfPreset(preset: string, today: string, cal: PresetCalendar = {}): string | null {
  switch (preset) {
    case "today":
      return today;
    case "endOfLastMonth":
      return monthRange(today, -1).end;
    case "endOfLastQuarter":
      return addDays(quarterRange(today, cal).start, -1);
    case "endOfLastYear":
      return addDays(yearRange(today, cal).start, -1);
    default:
      return null;
  }
}

export type PresetOption = { value: string; label: string; start: string; end: string };

/** FreshBooks' names for the presets. Years add the fiscal year: "This Year (2026)". */
const RANGE_LABELS: Record<RangePresetKey, string> = {
  thisWeek: "This Week",
  lastWeek: "Last Week",
  thisMonth: "This Month",
  lastMonth: "Last Month",
  thisQuarter: "This Quarter",
  lastQuarter: "Last Quarter",
  thisYear: "This Year",
  lastYear: "Last Year",
  allTime: "All Time",
  last12Months: "Last 12 Months",
  next12Months: "Next 12 Months",
  thisMonthFromToday: "This Month (From Today)",
  thisQuarterFromToday: "This Quarter (From Today)",
  thisYearFromToday: "This Year (From Today)",
};

const AS_OF_LABELS: Record<AsOfPresetKey, string> = {
  today: "Today",
  endOfLastMonth: "End of Last Month",
  endOfLastQuarter: "End of Last Quarter",
  endOfLastYear: "End of Last Year",
};

/** The range presets most reports offer, in FreshBooks' order. */
export const DEFAULT_RANGE_PRESETS: readonly RangePresetKey[] = [
  "thisMonth",
  "lastMonth",
  "thisQuarter",
  "lastQuarter",
  "thisYear",
  "lastYear",
];

/** Time reports also offer the weeks (FreshBooks: Time Entry Details, Team Utilization). */
export const TIME_RANGE_PRESETS: readonly RangePresetKey[] = [
  "thisWeek",
  "lastWeek",
  ...DEFAULT_RANGE_PRESETS,
];

/**
 * The options of a report's Date Range select: `keys` in order, then the three fiscal years before
 * last year, then All Time (the presets Freshbos had before #962, kept so old links still work).
 * Custom is added by the select itself.
 */
export function rangePresetOptions(
  keys: readonly RangePresetKey[],
  today: string,
  cal: PresetCalendar = {},
): PresetOption[] {
  const { month, day } = fiscalStart(cal);
  const fy = fiscalYearOf(today, month, day);
  const name = (y: number) => fiscalYearLabel(y, month, day);
  const out: PresetOption[] = [];
  for (const key of keys) {
    if (key === "allTime") continue;
    const range = rangePreset(key, today, cal)!;
    const label =
      key === "thisYear"
        ? `${RANGE_LABELS[key]} (${name(fy)})`
        : key === "lastYear"
          ? `${RANGE_LABELS[key]} (${name(fy - 1)})`
          : RANGE_LABELS[key];
    out.push({ value: key, label, ...range });
  }
  if (keys.includes("lastYear")) {
    for (const k of [2, 3, 4])
      out.push({
        value: String(fy - k),
        label: name(fy - k),
        ...fiscalYearRange(fy - k, month, day),
      });
  }
  out.push({ value: "allTime", label: RANGE_LABELS.allTime, ...ALL_TIME });
  return out;
}

/** The options of an As Of report's preset select (Custom is added by the select itself). */
export function asOfPresetOptions(
  today: string,
  cal: PresetCalendar = {},
  keys: readonly AsOfPresetKey[] = AS_OF_PRESET_KEYS,
): PresetOption[] {
  return keys.map((key) => {
    const date = asOfPreset(key, today, cal)!;
    return { value: key, label: AS_OF_LABELS[key], start: date, end: date };
  });
}
