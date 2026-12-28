import { existsSync } from "node:fs";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "../db/schema";
import { getConfig } from "./lib/config";
import {
  compareFreshBooksReports,
  countsAsDifference,
  formatDetailedComparison,
  formatShareableComparison,
  shareableDelta,
} from "./lib/compare-freshbooks-reports";
import type { ComparedReportType } from "./lib/compare-freshbooks-reports";

const USAGE = `Usage: pnpm run freshbooks:compare [--db=<path>] [--report=<type>] [--share] [--json]

Compares FreshBooks' saved report_runs line by line against BosBooks' own reports
for the same dates, currency and accounting basis. Strictly read-only.

  --db=<path>      SQLite database file (defaults to DATABASE_URL)
  --report=<type>  Filter to one or more comma-separated types:
                   tax-summary,profit-loss,trial-balance,payments-collected,invoice-details
  --share          Redacted output safe to share (no names, invoice numbers, or real amounts)
  --json           Machine-readable JSON output (respects --share)`;

const argValue = (name: string) =>
  process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(`--${name}=`.length);

if (process.argv.includes("--help")) {
  console.log(USAGE);
} else {
  const config = await getConfig();
  const dbPath = (argValue("db") ?? config.databaseUrl).replace(/^file:/, "");
  if (dbPath !== ":memory:" && !existsSync(dbPath)) {
    console.error(`Database file not found: ${dbPath}`);
    process.exitCode = 1;
  } else {
    const share = process.argv.includes("--share");
    const asJson = process.argv.includes("--json");
    const reportArg = argValue("report");
    const reportTypes = reportArg
      ? (reportArg
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean) as ComparedReportType[])
      : undefined;

    const sqlite = new Database(dbPath, { readonly: true, fileMustExist: true });
    const db = drizzle(sqlite, { schema });
    try {
      const result = compareFreshBooksReports(db, sqlite, { reportTypes });
      if (asJson) {
        if (share) {
          console.log(
            JSON.stringify(
              {
                reports: result.reports.map((r) => ({
                  reportType: r.reportType,
                  period: r.period,
                  currency: r.currency,
                  basis: r.basis,
                  linesCompared: r.linesCompared,
                  linesUnread: r.linesUnread,
                  note: r.note,
                  differenceCount: r.differences.filter(countsAsDifference).length,
                })),
                notCompared: result.notCompared,
                differences: result.differences.map((d) => ({
                  reportType: d.reportType,
                  period: d.period,
                  currency: d.currency,
                  basis: d.basis,
                  line: d.shareableLine,
                  category: d.category,
                  delta: shareableDelta(d),
                })),
              },
              null,
              2,
            ),
          );
        } else {
          console.log(JSON.stringify(result, null, 2));
        }
      } else {
        console.log(share ? formatShareableComparison(result) : formatDetailedComparison(result));
      }
      if (result.differences.some(countsAsDifference) || result.reports.length === 0)
        process.exitCode = 1;
    } finally {
      sqlite.close();
    }
  }
}
