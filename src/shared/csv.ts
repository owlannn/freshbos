// CSV writing, shared by the browser's exports and the server's emailed reports (#962).

const NUMERIC = /^[-+]?(\d[\d,]*)?(\.\d+)?$/;

/**
 * Encode one value as a CSV cell.
 * - Text starting with = + - @ tab or CR is prefixed with ' so spreadsheets don't run it as a formula (CSV injection).
 *   Plain numbers such as "-12.50" are left alone.
 * - Values containing a quote, comma, LF or CR are quoted.
 */
export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  let s = typeof v === "object" ? JSON.stringify(v) : String(v);
  if (/^[=+\-@\t\r]/.test(s) && !NUMERIC.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

/** Build CSV text. With no rows, the file holds just the header row (or is empty when no columns are known). */
export function toCsv(rows: Array<Record<string, unknown>>, columns?: string[]): string {
  const cols = columns ?? Array.from(new Set(rows.flatMap((r) => Object.keys(r))));
  const lines = [
    cols.map(csvCell).join(","),
    ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(",")),
  ];
  return cols.length === 0 && rows.length === 0 ? "" : lines.join("\r\n");
}
