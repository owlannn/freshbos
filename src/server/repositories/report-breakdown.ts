/**
 * Profit and Loss and Revenue by Client options (#964), as FreshBooks offers them
 * (https://support.freshbooks.com/hc/en-us/articles/219089507,
 * https://support.freshbooks.com/hc/en-us/articles/360022118351):
 *
 *  - Break Down Totals (`groupBy`): a column per month, quarter or year of the period, or the total
 *    only. Unset keeps the report's own default (months for a period of two to twelve months).
 *  - Comparisons: a `% of Income` column (`percentOfIncome=show`), and which change columns a
 *    comparison shows (`changes=amount|percent|none`; both when unset).
 *
 * Pure helpers; money math is in integer thousandths like report-compare.ts.
 */
import { monthBuckets, periodMonths } from "../../shared/fiscal-year";
import type { MonthBucket } from "../../shared/fiscal-year";
import { toMinor as toMinorAt } from "../../shared/business";

const toMinor = (v: number): number => toMinorAt(v, 3);

export const BREAKDOWNS = ["month", "quarter", "year", "total"] as const;
export type Breakdown = (typeof BREAKDOWNS)[number];

/** The most columns a breakdown draws; a longer period shows its total only. */
export const MAX_BREAKDOWN_COLUMNS = 60;

/** One column of a broken-down report: its key, heading and days (inclusive). */
export type PeriodBucket = { key: string; label: string; start: string; end: string };

const yy = (b: MonthBucket) => String(b.year).slice(2);

/**
 * The columns of a period for a Break Down Totals choice: null for the total only. `tooLong` says a
 * breakdown was asked for but the period has more than MAX_BREAKDOWN_COLUMNS of them (an All Time
 * period, say), so the report can say why it shows the total only.
 */
export function breakdownBuckets(
  start: string,
  end: string,
  groupBy?: string | null,
): { buckets: PeriodBucket[] | null; tooLong: boolean } {
  const choice = (BREAKDOWNS as readonly string[]).includes(groupBy ?? "")
    ? (groupBy as Breakdown)
    : null;
  if (choice === "total") return { buckets: null, tooLong: false };
  if (!choice) {
    // The report's default: the months of a two-to-twelve month period.
    const months = periodMonths(start, end);
    if (!months) return { buckets: null, tooLong: false };
    return { buckets: labelMonths(months), tooLong: false };
  }
  const size = choice === "month" ? 1 : choice === "quarter" ? 3 : 12;
  const months = monthBuckets(start, end, MAX_BREAKDOWN_COLUMNS * size);
  if (!months) return { buckets: null, tooLong: true };
  if (choice === "month") return { buckets: labelMonths(months), tooLong: false };
  const chunks: MonthBucket[][] = [];
  for (let i = 0; i < months.length; i += size) chunks.push(months.slice(i, i + size));
  const buckets = chunks.map((chunk) => {
    const first = chunk[0];
    const last = chunk[chunk.length - 1];
    const calendarAligned = first.start.endsWith("-01") && chunk.length === size;
    let label: string;
    if (choice === "quarter") {
      label =
        calendarAligned && (first.month - 1) % 3 === 0
          ? `Q${(first.month - 1) / 3 + 1} ${first.year}`
          : first === last
            ? `${first.label} ${first.year}`
            : first.year === last.year
              ? `${first.label}–${last.label} ${first.year}`
              : `${first.label} ${yy(first)}–${last.label} ${yy(last)}`;
    } else {
      label =
        calendarAligned && first.month === 1
          ? String(first.year)
          : first === last
            ? `${first.label} ${first.year}`
            : `${first.label} ${yy(first)}–${last.label} ${yy(last)}`;
    }
    return { key: `${choice}:${first.key}`, label, start: first.start, end: last.end };
  });
  return { buckets, tooLong: false };
}

/** Month columns, with the year on each label ("Jan 25") when the period spans years. */
function labelMonths(months: MonthBucket[]): PeriodBucket[] {
  const multiYear = months[0].year !== months.at(-1)!.year;
  return months.map((b) => ({
    key: b.key,
    label: multiYear ? `${b.label} ${yy(b)}` : b.label,
    start: b.start,
    end: b.end,
  }));
}

/**
 * A share of a whole as a percent with one decimal ("45.5%"), or "—" when the whole is zero or
 * negative (no income: no margin to speak of). Rounded half away from zero, from integers.
 */
export function percentOf(part: number, whole: number): string {
  const wholeMinor = toMinor(whole);
  if (wholeMinor <= 0) return "—";
  const scaled = (toMinor(part) * 1000) / wholeMinor;
  const tenths = Math.sign(scaled) * Math.round(Math.abs(scaled));
  const text = (tenths / 10).toFixed(1).replace(/\.0$/, "");
  return `${text === "-0" ? "0" : text}%`;
}

type Column = { key: string; label: string; num?: boolean; align?: "left" | "right" | "center" };
type Row = {
  label: string;
  cells: Array<string | number>;
  kind?: "section" | "subtotal" | "total" | "line";
  badgeCells?: boolean;
  cellHrefs?: Array<string | null>;
};

/**
 * Adds FreshBooks' `% of Income` column: each money row's period total as a share of `income`.
 * `totalCell` is which cell holds a row's period total (the last, the first, or an explicit cell
 * index when period buckets precede the totals in a compared report). Section and percentage rows
 * get a blank.
 */
export function withPercentOfIncome<C extends Column, R extends Row>(
  columns: C[],
  rows: R[],
  income: number,
  totalCell: "first" | "last" | number,
): { columns: C[]; rows: R[] } {
  const cellOf = (r: R) =>
    r.cells[totalCell === "first" ? 0 : totalCell === "last" ? r.cells.length - 1 : totalCell];
  return {
    columns: [...columns, { key: "percentOfIncome", label: "% of Income", align: "right" } as C],
    rows: rows.map((r) => {
      const v = cellOf(r);
      const pct =
        r.kind === "section" || r.badgeCells || typeof v !== "number" ? "" : percentOf(v, income);
      return {
        ...r,
        cells: [...r.cells, pct],
        ...(r.cellHrefs ? { cellHrefs: [...r.cellHrefs, null] } : {}),
      };
    }),
  };
}

export const CHANGE_CHOICES = ["amount", "percent", "none"] as const;

/**
 * Comparisons: keeps the `Change` and `% Change` columns the `changes` choice asks for ("amount",
 * "percent", "none"; both when unset). A compared report's cells are [current, previous, change,
 * % change] (report-compare.ts), any added after them.
 */
export function pickChangeColumns<C extends Column, R extends Row>(
  columns: C[],
  rows: R[],
  changes?: string | null,
): { columns: C[]; rows: R[] } {
  const drop = new Set<string>();
  if (changes === "amount" || changes === "none") drop.add("changePercent");
  if (changes === "percent" || changes === "none") drop.add("change");
  if (!drop.size) return { columns, rows };
  // Cell i belongs to column i + 1 (column 0 is the label).
  const dropCells = new Set(columns.flatMap((c, i) => (i > 0 && drop.has(c.key) ? [i - 1] : [])));
  return {
    columns: columns.filter((c) => !drop.has(c.key)),
    rows: rows.map((r) => ({
      ...r,
      cells: r.cells.filter((_, i) => !dropCells.has(i)),
      ...(r.cellHrefs ? { cellHrefs: r.cellHrefs.filter((_, i) => !dropCells.has(i)) } : {}),
    })),
  };
}
