import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import * as schema from "../db/schema";
import { sourceExports, sourceRecords } from "../db/schema";
import { isRecord, money, numberOrNull, sourceId, stringOrNull } from "../importers/context";
import { liveReferencedClientIds, missingReferencedClientIds } from "../importers/records";
import { formatMinor, moneyDecimals, parseMinor } from "../shared/money";
import type { SnapshotManifest, ValidationCheck } from "../shared/types";
import { getConfig } from "./lib/config";

const config = await getConfig();
const dbPath = config.databaseUrl.replace(/^file:/, "");

if (dbPath !== ":memory:" && !existsSync(dbPath)) {
  console.log(
    "No imported snapshot found. Run `pnpm run freshbooks:export` and `pnpm run freshbooks:import` first.",
  );
  process.exitCode = 1;
} else {
  const sqlite = new Database(dbPath, { readonly: true, fileMustExist: true });
  const db = drizzle(sqlite, { schema });

  try {
    const latestExport = db
      .select()
      .from(sourceExports)
      .orderBy(sourceExports.createdAt)
      .all()
      .at(-1);

    if (!latestExport) {
      console.log(
        "No imported snapshot found. Run `pnpm run freshbooks:export` and `pnpm run freshbooks:import` first.",
      );
      process.exitCode = 1;
    } else {
      const manifest = latestExport.manifestJson as Partial<SnapshotManifest> | null;
      const entries = Array.isArray(manifest?.entries) ? manifest.entries : [];
      const checks: ValidationCheck[] = [];

      const snapshot = new Map<string, Record<string, unknown>[]>();
      for (const entry of entries) {
        if (entry.status !== "ok") continue;
        const records = await loadEntryRecords(manifest?.id ?? latestExport.id, entry);
        if (records) snapshot.set(entry.endpointId, records);
      }
      const referencedClients = liveReferencedClientIds(snapshot);

      for (const entry of entries) {
        if (entry.status !== "ok") {
          checks.push({
            id: `coverage:${entry.endpointId}`,
            label: `${entry.label} coverage`,
            status: "fail",
            details: entry.error ?? "Endpoint was not exported.",
          });
          continue;
        }

        const dbIds = new Set(
          db
            .select({ sourceId: sourceRecords.sourceId })
            .from(sourceRecords)
            .where(eq(sourceRecords.endpointId, entry.endpointId))
            .all()
            .map((r) => r.sourceId),
        );
        const snapshotIds = expectedSourceIds(entry, snapshot, referencedClients);
        const expected = snapshotIds ? snapshotIds.size : entry.records;
        const count = dbIds.size;

        let missing = 0;
        let extra = 0;
        if (snapshotIds) {
          for (const id of snapshotIds) if (!dbIds.has(id)) missing += 1;
          for (const id of dbIds) if (!snapshotIds.has(id)) extra += 1;
        } else {
          missing = Math.max(0, expected - count);
          extra = Math.max(0, count - expected);
        }

        const extraNote =
          missing > 0 && extra > 0
            ? ` (${missing} missing from snapshot, ${extra} from earlier import(s))`
            : extra > 0
              ? ` (${extra} from earlier import(s))`
              : "";

        checks.push({
          id: `count:${entry.endpointId}`,
          label: `${entry.label} count`,
          status: missing === 0 ? "pass" : "fail",
          details: `FreshBooks rows: ${entry.records}; distinct source entities: ${expected}; SQLite source_records: ${count}${extraNote}`,
        });
      }

      const baseCurrency =
        (
          sqlite
            .prepare(
              "SELECT base_currency FROM business_settings WHERE base_currency IS NOT NULL AND base_currency != '' LIMIT 1",
            )
            .get() as { base_currency: string } | undefined
        )?.base_currency?.toUpperCase() ?? "USD";

      checks.push(validateClientReferences(sqlite));
      checks.push(validateInvoiceBalances(sqlite, baseCurrency));
      checks.push(validatePaymentTotals(sqlite, baseCurrency));

      console.table(checks);
      if (checks.some((check) => check.status === "fail")) process.exitCode = 1;
    }
  } finally {
    sqlite.close();
  }
}

type CurrencyInvoiceTotals = {
  count: number;
  deletedCount: number;
  amountMinor: number;
  outstandingMinor: number;
};
type CurrencyPaymentTotals = { count: number; deletedCount: number; amountMinor: number };

function currencyCodeOf(code: string | null | undefined, fallback: string): string {
  const trimmed = code?.trim();
  return trimmed ? trimmed.toUpperCase() : fallback;
}

function validateClientReferences(sqlite: Database.Database): ValidationCheck {
  const missing = [...missingReferencedClientIds(sqlite)].sort();
  if (missing.length > 0) {
    return {
      id: "clients:references",
      label: "Client references",
      status: "fail",
      details: `${missing.length} missing client(s) referenced by live records: ${missing.slice(0, 20).join(", ")}${missing.length > 20 ? ", …" : ""}`,
    };
  }
  const archived = (
    sqlite
      .prepare(
        `SELECT COUNT(*) AS n FROM clients
         WHERE visibility_state = 2 AND json_valid(raw_json)
           AND json_extract(raw_json, '$.deleted_in_freshbooks') = 1`,
      )
      .get() as { n: number }
  ).n;
  return {
    id: "clients:references",
    label: "Client references",
    status: "pass",
    details: archived
      ? `All live records point to an existing client (${archived} archived from deleted FreshBooks clients)`
      : "All live records point to an existing client",
  };
}

function validateInvoiceBalances(sqlite: Database.Database, baseCurrency: string): ValidationCheck {
  const fbRows = sqlite
    .prepare("SELECT source_id, raw_json FROM source_records WHERE endpoint_id = 'invoices'")
    .all() as Array<{ source_id: string; raw_json: string }>;

  const localTotalCount = (
    sqlite.prepare("SELECT COUNT(*) AS n FROM invoices").get() as { n: number }
  ).n;

  if (fbRows.length === 0) {
    return {
      id: "invoice:balances",
      label: "Invoice totals",
      status: "not compared",
      details: `No FreshBooks invoice source records to compare against (${localTotalCount} invoice(s) in BosBooks).`,
    };
  }

  const fbByCurrency = new Map<string, CurrencyInvoiceTotals>();
  const fbIds = new Set<string>();
  for (const row of fbRows) {
    fbIds.add(row.source_id);
    const raw = parseJsonObject(row.raw_json);
    const amt = money(raw.amount);
    const out = money(raw.outstanding);
    const code = currencyCodeOf(
      stringOrNull(raw.currency_code) ?? amt.code ?? out.code,
      baseCurrency,
    );
    const decimals = moneyDecimals(code);
    const bucket = fbByCurrency.get(code) ?? {
      count: 0,
      deletedCount: 0,
      amountMinor: 0,
      outstandingMinor: 0,
    };
    const isDeleted = Number(raw.vis_state ?? 0) === 1;
    bucket.count += 1;
    if (isDeleted) {
      bucket.deletedCount += 1;
    } else {
      bucket.amountMinor += parseMinor(amt.amount, decimals);
      bucket.outstandingMinor += parseMinor(out.amount, decimals);
    }
    fbByCurrency.set(code, bucket);
  }

  const bbRows = sqlite
    .prepare("SELECT source_id, currency_code, amount, outstanding, visibility_state FROM invoices")
    .all() as Array<{
    source_id: string;
    currency_code: string | null;
    amount: string | null;
    outstanding: string | null;
    visibility_state: number | null;
  }>;

  const bbByCurrency = new Map<string, CurrencyInvoiceTotals>();
  const seenImported = new Set<string>();
  let localOnlyCount = 0;

  for (const row of bbRows) {
    if (!fbIds.has(row.source_id)) {
      localOnlyCount += 1;
      continue;
    }
    seenImported.add(row.source_id);
    const code = currencyCodeOf(row.currency_code, baseCurrency);
    const decimals = moneyDecimals(code);
    const bucket = bbByCurrency.get(code) ?? {
      count: 0,
      deletedCount: 0,
      amountMinor: 0,
      outstandingMinor: 0,
    };
    bucket.count += 1;
    if (row.visibility_state === 1) {
      bucket.deletedCount += 1;
    } else {
      bucket.amountMinor += parseMinor(row.amount, decimals);
      bucket.outstandingMinor += parseMinor(row.outstanding, decimals);
    }
    bbByCurrency.set(code, bucket);
  }

  const missingCount = fbIds.size - seenImported.size;
  const currencies = [...new Set([...fbByCurrency.keys(), ...bbByCurrency.keys()])].sort();
  const mismatches: string[] = [];
  const summary: string[] = [];

  for (const code of currencies) {
    const decimals = moneyDecimals(code);
    const fb = fbByCurrency.get(code) ?? {
      count: 0,
      deletedCount: 0,
      amountMinor: 0,
      outstandingMinor: 0,
    };
    const bb = bbByCurrency.get(code) ?? {
      count: 0,
      deletedCount: 0,
      amountMinor: 0,
      outstandingMinor: 0,
    };
    const fbTotal = formatMinor(fb.amountMinor, decimals);
    const bbTotal = formatMinor(bb.amountMinor, decimals);
    const fbOut = formatMinor(fb.outstandingMinor, decimals);
    const bbOut = formatMinor(bb.outstandingMinor, decimals);
    if (
      fb.count !== bb.count ||
      fb.deletedCount !== bb.deletedCount ||
      fb.amountMinor !== bb.amountMinor ||
      fb.outstandingMinor !== bb.outstandingMinor
    ) {
      mismatches.push(
        `${code}: FreshBooks ${fb.count - fb.deletedCount} active/${fb.deletedCount} deleted (total ${fbTotal}, outstanding ${fbOut}) vs BosBooks ${bb.count - bb.deletedCount} active/${bb.deletedCount} deleted (total ${bbTotal}, outstanding ${bbOut})`,
      );
    } else {
      summary.push(
        `${code}: ${bb.count - bb.deletedCount} active invoices, total ${bbTotal}, outstanding ${bbOut}`,
      );
    }
  }

  const localSuffix = localOnlyCount > 0 ? `; ${localOnlyCount} local-only excluded` : "";
  if (missingCount > 0 || mismatches.length > 0) {
    const parts = [
      ...(missingCount > 0 ? [`${missingCount} FreshBooks invoice(s) missing in BosBooks`] : []),
      ...mismatches,
    ];
    return {
      id: "invoice:balances",
      label: "Invoice totals",
      status: "fail",
      details: `${parts.join("; ")}${localSuffix}`,
    };
  }

  return {
    id: "invoice:balances",
    label: "Invoice totals",
    status: "pass",
    details: `Matched FreshBooks (${summary.join("; ")})${localSuffix}`,
  };
}

function validatePaymentTotals(sqlite: Database.Database, baseCurrency: string): ValidationCheck {
  const fbRows = sqlite
    .prepare("SELECT source_id, raw_json FROM source_records WHERE endpoint_id = 'payments'")
    .all() as Array<{ source_id: string; raw_json: string }>;

  const localTotalCount = (
    sqlite.prepare("SELECT COUNT(*) AS n FROM payments").get() as { n: number }
  ).n;

  if (fbRows.length === 0) {
    return {
      id: "payment:totals",
      label: "Payment totals",
      status: "not compared",
      details: `No FreshBooks payment source records to compare against (${localTotalCount} payment(s) in BosBooks).`,
    };
  }

  const fbByCurrency = new Map<string, CurrencyPaymentTotals>();
  const fbIds = new Set<string>();
  for (const row of fbRows) {
    fbIds.add(row.source_id);
    const raw = parseJsonObject(row.raw_json);
    const amt = money(raw.amount);
    const code = currencyCodeOf(amt.code ?? stringOrNull(raw.currency_code), baseCurrency);
    const decimals = moneyDecimals(code);
    const bucket = fbByCurrency.get(code) ?? { count: 0, deletedCount: 0, amountMinor: 0 };
    const isDeleted = Number(raw.vis_state ?? 0) === 1;
    bucket.count += 1;
    if (isDeleted) bucket.deletedCount += 1;
    else bucket.amountMinor += parseMinor(amt.amount, decimals);
    fbByCurrency.set(code, bucket);
  }

  const bbRows = sqlite
    .prepare("SELECT source_id, currency_code, amount, visibility_state FROM payments")
    .all() as Array<{
    source_id: string;
    currency_code: string | null;
    amount: string | null;
    visibility_state: number | null;
  }>;

  const bbByCurrency = new Map<string, CurrencyPaymentTotals>();
  const seenImported = new Set<string>();
  let localOnlyCount = 0;

  for (const row of bbRows) {
    if (!fbIds.has(row.source_id)) {
      localOnlyCount += 1;
      continue;
    }
    seenImported.add(row.source_id);
    const code = currencyCodeOf(row.currency_code, baseCurrency);
    const decimals = moneyDecimals(code);
    const bucket = bbByCurrency.get(code) ?? { count: 0, deletedCount: 0, amountMinor: 0 };
    bucket.count += 1;
    if (row.visibility_state === 1) bucket.deletedCount += 1;
    else bucket.amountMinor += parseMinor(row.amount, decimals);
    bbByCurrency.set(code, bucket);
  }

  const missingCount = fbIds.size - seenImported.size;
  const currencies = [...new Set([...fbByCurrency.keys(), ...bbByCurrency.keys()])].sort();
  const mismatches: string[] = [];
  const summary: string[] = [];

  for (const code of currencies) {
    const decimals = moneyDecimals(code);
    const fb = fbByCurrency.get(code) ?? { count: 0, deletedCount: 0, amountMinor: 0 };
    const bb = bbByCurrency.get(code) ?? { count: 0, deletedCount: 0, amountMinor: 0 };
    const fbTotal = formatMinor(fb.amountMinor, decimals);
    const bbTotal = formatMinor(bb.amountMinor, decimals);
    if (
      fb.count !== bb.count ||
      fb.deletedCount !== bb.deletedCount ||
      fb.amountMinor !== bb.amountMinor
    ) {
      mismatches.push(
        `${code}: FreshBooks ${fb.count - fb.deletedCount} active/${fb.deletedCount} deleted (total ${fbTotal}) vs BosBooks ${bb.count - bb.deletedCount} active/${bb.deletedCount} deleted (total ${bbTotal})`,
      );
    } else {
      summary.push(`${code}: ${bb.count - bb.deletedCount} active payments, total ${bbTotal}`);
    }
  }

  const localSuffix = localOnlyCount > 0 ? `; ${localOnlyCount} local-only excluded` : "";
  if (missingCount > 0 || mismatches.length > 0) {
    const parts = [
      ...(missingCount > 0 ? [`${missingCount} FreshBooks payment(s) missing in BosBooks`] : []),
      ...mismatches,
    ];
    return {
      id: "payment:totals",
      label: "Payment totals",
      status: "fail",
      details: `${parts.join("; ")}${localSuffix}`,
    };
  }

  return {
    id: "payment:totals",
    label: "Payment totals",
    status: "pass",
    details: `Matched FreshBooks (${summary.join("; ")})${localSuffix}`,
  };
}

function parseJsonObject(json: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(json) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function loadEntryRecords(
  exportId: string,
  entry: SnapshotManifest["entries"][number],
): Promise<Record<string, unknown>[] | null> {
  const recordsFile = entry.files.find((file) => file.endsWith("records.json"));
  if (!recordsFile) return null;

  const recordsPath = path.join(config.importDir, "raw", exportId, recordsFile);
  if (!existsSync(recordsPath)) return null;
  return (JSON.parse(await readFile(recordsPath, "utf-8")) as unknown[]).filter(isRecord);
}

/** The ids the import should have: a deleted client only when a live record points to it. */
function expectedSourceIds(
  entry: SnapshotManifest["entries"][number],
  snapshot: Map<string, Record<string, unknown>[]>,
  referencedClients: Set<string>,
): Set<string> | null {
  const records = snapshot.get(entry.endpointId);
  if (!records) return null;
  const expected =
    entry.endpointId === "clients"
      ? records.filter(
          (raw) => numberOrNull(raw.vis_state) !== 1 || referencedClients.has(sourceId(raw)),
        )
      : records;
  return new Set(expected.map(sourceId));
}
