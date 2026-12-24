/**
 * A report as a table to export, sort or email (#962), shared by the report page (Export for Excel,
 * sortable headers) and the server (More Actions → Send…, which attaches the same CSV or a PDF).
 */
import { toCsv } from "./csv";

export type ReportTableColumn = {
  key: string;
  label: string;
  num?: boolean;
  /** A number of hours: "8.02h" on screen and on paper, the plain number in a CSV. */
  hours?: boolean;
};
export type ReportTableRow = {
  label: string;
  cells: Array<string | number>;
  kind?: "section" | "subtotal" | "total" | "line";
  indent?: boolean;
  indentLevel?: 0 | 1 | 2;
  /** Stays where it is when sorting: a summary or notice row ("Showing the top 200 of 203"). */
  pinned?: boolean;
  /** The row's money is in this currency, not the report's (All Currencies, #969). */
  currency?: string;
};
export type ReportTable = {
  type?: string;
  title: string;
  companyName?: string;
  period: { start: string; end: string };
  columns: ReportTableColumn[];
  rows: ReportTableRow[];
};

/**
 * The report's rows as CSV records. The grouping (client, account, category…) is kept by carrying
 * each section's label into a "Group" column instead of dropping section rows; a section row with
 * no figures of its own is left out.
 */
export function reportCsvRows(
  report: Pick<ReportTable, "columns" | "rows">,
): Array<Record<string, string | number>> {
  let group = "";
  const out: Array<Record<string, string | number>> = [];
  for (const r of report.rows) {
    if (r.kind === "section") {
      group = r.label;
      if (!r.cells.some((c) => c !== "" && c !== null && c !== undefined)) continue;
    }
    const entries: Array<[string, string | number]> = [
      // A pinned row (the report's own summary and totals) belongs to no group (#1011 review).
      ["Group", r.kind === "section" ? r.label : r.pinned ? "" : group],
      [report.columns[0]?.label || "Account / Item", r.label],
      ...r.cells.map((c, i): [string, string | number] => [
        report.columns[i + 1]?.label ?? `Col ${i + 1}`,
        c,
      ]),
    ];
    out.push(Object.fromEntries(entries));
  }
  return out;
}

/** The report as CSV text, with the UTF-8 byte-order mark Excel needs for accented text. */
export function reportCsvText(report: Pick<ReportTable, "columns" | "rows">): string {
  return `﻿${toCsv(reportCsvRows(report))}`;
}

/** Characters file systems and mail clients refuse in a file name. */
const UNSAFE_FILENAME = /[\\/:*?"<>|\u0000-\u001f\u007f]+/g;

/**
 * "<Company> - <Report> for <start> to <end>.csv" (FreshBooks names its report files the same way),
 * or "... as of <date>" for a point-in-time report. Dates stay YYYY-MM-DD so files sort by date.
 */
export function reportFileName(
  report: Pick<ReportTable, "title" | "companyName" | "period">,
  extension: "csv" | "pdf",
  opts: { asOf?: boolean } = {},
): string {
  const { start, end } = report.period;
  const period = opts.asOf
    ? `as of ${end}`
    : start <= "1900-01-01" && end >= "9999-12-31"
      ? "for All Time"
      : `for ${start} to ${end}`;
  const name = [report.companyName?.trim(), `${report.title} ${period}`]
    .filter(Boolean)
    .join(" - ");
  const safe = name.replaceAll(UNSAFE_FILENAME, "-").replaceAll(/\s+/g, " ").trim().slice(0, 150);
  return `${safe || "Report"}.${extension}`;
}

export type SortDirection = "asc" | "desc";

/** A cell as a number when it is one ("1,234.50", "45%", 12); NaN otherwise. */
function numeric(v: string | number | undefined): number {
  if (typeof v === "number") return v;
  if (typeof v !== "string") return Number.NaN;
  const s = v.trim();
  // A long cell (an item named with a run of digits) isn't a number, and the test below backtracks.
  if (s.length > 40) return Number.NaN;
  return /^[-+]?[\d,]*\.?\d+%?$/.test(s) ? Number(s.replaceAll(/[,%]/g, "")) : Number.NaN;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Compares two cells; empty cells always go last. */
function compareCells(
  a: string | number | undefined,
  b: string | number | undefined,
  dir: SortDirection,
): number {
  // "—" (nothing to show, as a rate with no capacity) sorts with the empty cells, last (#974).
  const emptyA = a === "" || a === null || a === undefined || a === "—";
  const emptyB = b === "" || b === null || b === undefined || b === "—";
  if (emptyA || emptyB) return emptyA === emptyB ? 0 : emptyA ? 1 : -1;
  const na = numeric(a);
  const nb = numeric(b);
  const order =
    Number.isFinite(na) && Number.isFinite(nb) ? na - nb : collator.compare(String(a), String(b));
  return dir === "asc" ? order : -order;
}

const levelOf = (r: ReportTableRow) => r.indentLevel ?? (r.indent ? 1 : 0);

/**
 * The rows sorted by column `column` (0 = the first, label column). Section, subtotal and total rows
 * stay where they are, and so do pinned rows (summary lines and notices): the line rows between them
 * are sorted, so a grouped report is sorted within each group and its totals still sit under their
 * rows. An indented row travels with the row above
 * it (a sub-account with its account). Ties keep their order.
 */
export function sortReportRows<R extends ReportTableRow>(
  rows: R[],
  column: number,
  dir: SortDirection,
): R[] {
  const valueOf = (r: R) => (column === 0 ? r.label : r.cells[column - 1]);
  type Node = { row: R; children: Node[] };
  const sortNodes = (nodes: Node[]): R[] =>
    nodes
      .map((node, i) => ({ node, i }))
      .sort((x, y) => compareCells(valueOf(x.node.row), valueOf(y.node.row), dir) || x.i - y.i)
      .flatMap(({ node }) => [node.row, ...sortNodes(node.children)]);
  /** A run of line rows as a tree: each row's deeper rows below it are its children. */
  const sortRun = (run: R[]): R[] => {
    const roots: Node[] = [];
    const stack: Array<{ level: number; node: Node }> = [];
    for (const row of run) {
      const node = { row, children: [] as Node[] };
      const level = levelOf(row);
      while (stack.length && stack.at(-1)!.level >= level) stack.pop();
      (stack.length ? stack.at(-1)!.node.children : roots).push(node);
      stack.push({ level, node });
    }
    return sortNodes(roots);
  };
  const out: R[] = [];
  let run: R[] = [];
  for (const row of rows) {
    if ((!row.kind || row.kind === "line") && !row.pinned) {
      run.push(row);
      continue;
    }
    out.push(...sortRun(run), row);
    run = [];
  }
  out.push(...sortRun(run));
  return out;
}
