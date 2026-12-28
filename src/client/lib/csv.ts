// Client-side CSV helpers used by list "Import" / "Export" actions.
import { toCsv } from "../../shared/csv";

// The CSV writer is shared with the server (emailed report CSVs, #962).
export { csvCell, toCsv } from "../../shared/csv";

/** Largest CSV we will parse in the browser (characters). Bigger files should go through a server import. */
export const MAX_CSV_CHARS = 10 * 1024 * 1024;

/**
 * Minimal CSV parser. Handles quoted fields, escaped quotes, \r\n / \n / \r line endings (a line
 * break inside a quoted field comes back as \n) and a leading UTF-8 byte-order mark (Excel adds one), which would otherwise end up in the first header name.
 */
export function parseCsv(
  input: string,
  opts: { maxChars?: number } = {},
): Array<Record<string, string>> {
  return parseCsvRecords(input, opts).rows;
}

/**
 * parseCsv, with the line of the file each row starts on (`lines[i]` for `rows[i]`, the header being
 * line 1), so an import's "Line N" message points at the right line even after a quoted field that
 * spans several lines or a blank line (#763).
 */
export function parseCsvRecords(
  input: string,
  opts: { maxChars?: number; rejectExtraColumns?: boolean } = {},
): { rows: Array<Record<string, string>>; lines: number[] } {
  const maxChars = opts.maxChars ?? MAX_CSV_CHARS;
  if (input.length > maxChars) {
    throw new Error(`CSV file is too large (limit ${Math.round(maxChars / 1024 / 1024)} MB).`);
  }
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const rows: string[][] = [];
  const starts: number[] = [];
  let field = "";
  let row: string[] = [];
  let inQuotes = false;
  // The physical line being read, and the one the current row started on.
  let line = 1;
  let rowStart = 1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else if (ch === "\r") {
        // A line break inside a quoted field is kept as \n, whatever the file's line endings (#704).
        if (text[i + 1] === "\n") i++;
        field += "\n";
        line++;
      } else {
        if (ch === "\n") line++;
        field += ch;
      }
      continue;
    }
    if (ch === '"') inQuotes = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((c) => c.trim() !== "")) {
        rows.push(row);
        starts.push(rowStart);
      }
      row = [];
      line++;
      rowStart = line;
    } else field += ch;
  }
  if (field !== "" || row.length) {
    row.push(field);
    if (row.some((c) => c.trim() !== "")) {
      rows.push(row);
      starts.push(rowStart);
    }
  }
  if (rows.length === 0) return { rows: [], lines: [] };
  const header = rows[0].map((h) => h.trim());
  return {
    rows: rows.slice(1).map((r, index) => {
      if (opts.rejectExtraColumns && r.slice(header.length).some((c) => c.trim()))
        throw new Error(
          `Line ${starts[index + 1]} has more columns than the header. Use a decimal point for amounts and quote fields containing commas.`,
        );
      const obj: Record<string, string> = {};
      header.forEach((h, i) => {
        obj[h] = (r[i] ?? "").trim();
      });
      return obj;
    }),
    lines: starts.slice(1),
  };
}

// Read a File object as text (Promise wrapper around FileReader). Rejects files over MAX_CSV_CHARS bytes.
export function readFileText(file: File, maxBytes = MAX_CSV_CHARS): Promise<string> {
  if (file.size > maxBytes) {
    return Promise.reject(
      new Error(`File is too large (limit ${Math.round(maxBytes / 1024 / 1024)} MB).`),
    );
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

// Download rows as a CSV file. A UTF-8 BOM is prepended so Excel opens non-ASCII text correctly.
export function exportCsv(
  filename: string,
  rows: Array<Record<string, unknown>>,
  columns?: string[],
) {
  const csv = toCsv(rows, columns);
  const blob = new Blob(["﻿", csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename.endsWith(".csv") ? filename : `${filename}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
