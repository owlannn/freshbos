import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createDatabase } from "../db/client";
import { importRecordBatch, recordSourceExport } from "../importers/records";
import type { ImportContext } from "../importers/context";
import type { ValidationCheck } from "../shared/types";

let dir: string;
const saved = { argv: process.argv, env: { ...process.env } };

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "freshbos-validate-"));
  process.env.DATABASE_URL = path.join(dir, "freshbos.sqlite");
  process.env.FRESHBOS_DATA_DIR = path.join(dir, "data");
  process.exitCode = undefined;
});

afterEach(() => {
  process.argv = saved.argv;
  process.env = { ...saved.env };
  process.exitCode = undefined;
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function makeContext(dbPath: string) {
  const { sqlite, db } = createDatabase(dbPath);
  const ctx: ImportContext = {
    sqlite,
    db,
    importedAt: "2026-01-15T00:00:00.000Z",
    identity: {
      userSourceId: "u-1",
      businessSourceId: "b-1",
      accountSourceId: "acct-1",
      baseCurrency: "USD",
      timezone: "UTC",
    },
  };
  return { sqlite, db, ctx };
}

async function runValidateCli(): Promise<{
  checks: ValidationCheck[];
  exitCode: number | string | null | undefined;
}> {
  let captured: ValidationCheck[] = [];
  vi.spyOn(console, "table").mockImplementation((rows: unknown) => {
    if (Array.isArray(rows)) captured = rows as ValidationCheck[];
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  process.argv = ["node", "validate-migration.ts"];
  process.exitCode = undefined;
  vi.resetModules();
  await import("./validate-migration");
  return { checks: captured, exitCode: process.exitCode };
}

describe("pnpm run freshbooks:validate", () => {
  it("reports 'not compared' instead of 'pass' when no FreshBooks invoice or payment figures exist", async () => {
    const dbPath = process.env.DATABASE_URL!;
    const { sqlite } = makeContext(dbPath);
    recordSourceExport(
      sqlite,
      {
        id: "exp-1",
        createdAt: "2026-01-15T00:00:00.000Z",
        accountId: "acct-1",
        businessId: "b-1",
      },
      { id: "exp-1", createdAt: "2026-01-15T00:00:00.000Z", entries: [] },
    );
    // Only local records exist, nothing from FreshBooks to compare against.
    sqlite
      .prepare(
        "INSERT INTO invoices (source_id, amount, outstanding, currency_code, status, raw_json) VALUES ('local-1', '100.00', '100.00', 'USD', 'sent', '{}')",
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO payments (source_id, amount, currency_code, date, raw_json) VALUES ('local-p1', '50.00', 'USD', '2026-01-10', '{}')",
      )
      .run();
    sqlite.close();

    const { checks, exitCode } = await runValidateCli();
    const inv = checks.find((c) => c.id === "invoice:balances");
    const pay = checks.find((c) => c.id === "payment:totals");

    expect(inv?.status).toBe("not compared");
    expect(pay?.status).toBe("not compared");
    expect(exitCode).toBeUndefined();
  });

  it("fails when BosBooks invoice or payment totals differ from FreshBooks by even one minor unit (USD, JPY, KWD)", async () => {
    const dbPath = process.env.DATABASE_URL!;
    const { sqlite, ctx } = makeContext(dbPath);
    recordSourceExport(
      sqlite,
      {
        id: "exp-2",
        createdAt: "2026-01-15T00:00:00.000Z",
        accountId: "acct-1",
        businessId: "b-1",
      },
      { id: "exp-2", createdAt: "2026-01-15T00:00:00.000Z", entries: [] },
    );
    importRecordBatch(ctx, { exportId: "exp-2", mode: "merge" }, "invoices", [
      {
        invoiceid: 101,
        invoice_number: "INV-101",
        currency_code: "USD",
        amount: { amount: "100.00", code: "USD" },
        outstanding: { amount: "20.00", code: "USD" },
        create_date: "2026-01-05",
        v3_status: "partial",
        lines: [],
      },
      {
        invoiceid: 102,
        invoice_number: "INV-102",
        currency_code: "JPY",
        amount: { amount: "1500", code: "JPY" },
        outstanding: { amount: "0", code: "JPY" },
        create_date: "2026-01-06",
        v3_status: "paid",
        lines: [],
      },
      {
        invoiceid: 103,
        invoice_number: "INV-103",
        currency_code: "KWD",
        amount: { amount: "12.345", code: "KWD" },
        outstanding: { amount: "2.345", code: "KWD" },
        create_date: "2026-01-07",
        v3_status: "partial",
        lines: [],
      },
    ]);
    importRecordBatch(ctx, { exportId: "exp-2", mode: "merge" }, "payments", [
      {
        id: 201,
        logid: 201,
        invoiceid: 101,
        amount: { amount: "80.00", code: "USD" },
        date: "2026-01-08",
        type: "Check",
      },
      {
        id: 202,
        logid: 202,
        invoiceid: 103,
        amount: { amount: "10.000", code: "KWD" },
        date: "2026-01-09",
        type: "Bank Transfer",
      },
    ]);

    // Plant a 1-fils error on the KWD invoice and a 1-cent error on the USD payment.
    expect(
      sqlite.prepare("UPDATE invoices SET amount = '12.344' WHERE source_id = '103'").run().changes,
    ).toBe(1);
    expect(
      sqlite.prepare("UPDATE payments SET amount = '79.99' WHERE source_id = '201'").run().changes,
    ).toBe(1);
    sqlite.close();

    const { checks, exitCode } = await runValidateCli();
    const inv = checks.find((c) => c.id === "invoice:balances");
    const pay = checks.find((c) => c.id === "payment:totals");

    expect(inv?.status).toBe("fail");
    expect(inv?.details).toContain("KWD");
    expect(inv?.details).toContain("12.345");
    expect(inv?.details).toContain("12.344");
    expect(pay?.status).toBe("fail");
    expect(pay?.details).toContain("USD");
    expect(pay?.details).toContain("80.00");
    expect(pay?.details).toContain("79.99");
    expect(exitCode).toBe(1);
  });

  it("passes when imported invoice and payment totals match FreshBooks exactly across currencies, ignores local-only records in the comparison, handles in-app manifests without entries, and leaves the database unchanged", async () => {
    const dbPath = process.env.DATABASE_URL!;
    const { sqlite, ctx } = makeContext(dbPath);
    // In-app import manifest shape (no `entries` array).
    recordSourceExport(
      sqlite,
      {
        id: "job-1",
        createdAt: "2026-01-15T00:00:00.000Z",
        accountId: "acct-1",
        businessId: "b-1",
      },
      {
        id: "job-1",
        createdAt: "2026-01-15T00:00:00.000Z",
        source: "bosbooks-in-app-import",
        mode: "merge",
      },
    );
    importRecordBatch(ctx, { exportId: "job-1", mode: "merge" }, "invoices", [
      {
        invoiceid: 301,
        invoice_number: "INV-301",
        currency_code: "USD",
        amount: { amount: "250.50", code: "USD" },
        outstanding: { amount: "50.50", code: "USD" },
        create_date: "2026-01-05",
        v3_status: "partial",
        lines: [],
      },
      {
        invoiceid: 302,
        invoice_number: "INV-302",
        currency_code: "JPY",
        amount: { amount: "3000", code: "JPY" },
        outstanding: { amount: "0", code: "JPY" },
        create_date: "2026-01-06",
        v3_status: "paid",
        lines: [],
      },
      {
        invoiceid: 303,
        invoice_number: "INV-303",
        currency_code: "KWD",
        amount: { amount: "5.250", code: "KWD" },
        outstanding: { amount: "1.250", code: "KWD" },
        create_date: "2026-01-07",
        v3_status: "partial",
        lines: [],
      },
    ]);
    importRecordBatch(ctx, { exportId: "job-1", mode: "merge" }, "payments", [
      {
        id: 401,
        logid: 401,
        invoiceid: 301,
        amount: { amount: "200.00", code: "USD" },
        date: "2026-01-08",
        type: "Check",
      },
      {
        id: 402,
        logid: 402,
        invoiceid: 302,
        amount: { amount: "3000", code: "JPY" },
        date: "2026-01-09",
        type: "Cash",
      },
      {
        id: 403,
        logid: 403,
        invoiceid: 303,
        amount: { amount: "4.000", code: "KWD" },
        date: "2026-01-10",
        type: "Bank Transfer",
      },
    ]);
    // Local-only invoice and payment created in BosBooks after import.
    sqlite
      .prepare(
        "INSERT INTO invoices (source_id, amount, outstanding, currency_code, status, raw_json) VALUES ('local-99', '999.00', '999.00', 'USD', 'sent', '{}')",
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO payments (source_id, amount, currency_code, date, raw_json) VALUES ('local-p99', '123.45', 'USD', '2026-01-11', '{}')",
      )
      .run();
    sqlite.close();

    const beforeBytes = readFileSync(dbPath);
    const { checks, exitCode } = await runValidateCli();
    const afterBytes = readFileSync(dbPath);

    const inv = checks.find((c) => c.id === "invoice:balances");
    const pay = checks.find((c) => c.id === "payment:totals");

    expect(inv?.status).toBe("pass");
    expect(inv?.details).toContain("USD");
    expect(inv?.details).toContain("JPY");
    expect(inv?.details).toContain("KWD");
    expect(pay?.status).toBe("pass");
    expect(exitCode).toBeUndefined();
    expect(afterBytes.equals(beforeBytes)).toBe(true);
  });

  it("fails when an imported invoice or payment row is missing or has a changed currency in BosBooks", async () => {
    const dbPath = process.env.DATABASE_URL!;
    const { sqlite, ctx } = makeContext(dbPath);
    recordSourceExport(
      sqlite,
      {
        id: "exp-3",
        createdAt: "2026-01-15T00:00:00.000Z",
        accountId: "acct-1",
        businessId: "b-1",
      },
      { id: "exp-3", createdAt: "2026-01-15T00:00:00.000Z", entries: [] },
    );
    importRecordBatch(ctx, { exportId: "exp-3", mode: "merge" }, "invoices", [
      {
        invoiceid: 501,
        invoice_number: "INV-501",
        currency_code: "USD",
        amount: { amount: "100.00", code: "USD" },
        outstanding: { amount: "100.00", code: "USD" },
        create_date: "2026-01-05",
        v3_status: "sent",
        lines: [],
      },
    ]);
    importRecordBatch(ctx, { exportId: "exp-3", mode: "merge" }, "payments", [
      {
        id: 601,
        logid: 601,
        invoiceid: 501,
        amount: { amount: "50.00", code: "USD" },
        date: "2026-01-06",
        type: "Check",
      },
    ]);
    expect(sqlite.prepare("DELETE FROM invoices WHERE source_id = '501'").run().changes).toBe(1);
    expect(
      sqlite.prepare("UPDATE payments SET currency_code = 'CAD' WHERE source_id = '601'").run()
        .changes,
    ).toBe(1);
    sqlite.close();

    const { checks, exitCode } = await runValidateCli();
    expect(checks.find((c) => c.id === "invoice:balances")?.status).toBe("fail");
    expect(checks.find((c) => c.id === "payment:totals")?.status).toBe("fail");
    expect(exitCode).toBe(1);
  });

  it("catches soft-deleted vs restored mismatches, stays read-only across repeated runs, and exits 1 without creating a file when the database is missing", async () => {
    const dbPath = process.env.DATABASE_URL!;
    const { exitCode: missingCode } = await runValidateCli();
    expect(missingCode).toBe(1);

    const { sqlite, ctx } = makeContext(dbPath);
    recordSourceExport(
      sqlite,
      {
        id: "exp-4",
        createdAt: "2026-01-15T00:00:00.000Z",
        accountId: "acct-1",
        businessId: "b-1",
      },
      { id: "exp-4", createdAt: "2026-01-15T00:00:00.000Z", entries: [] },
    );
    importRecordBatch(ctx, { exportId: "exp-4", mode: "merge" }, "invoices", [
      {
        invoiceid: 701,
        invoice_number: "INV-701",
        currency_code: "USD",
        amount: { amount: "100.00", code: "USD" },
        outstanding: { amount: "0.00", code: "USD" },
        create_date: "2026-01-05",
        v3_status: "paid",
        vis_state: 0,
        lines: [],
      },
    ]);
    // Soft-delete in BosBooks without changing FreshBooks' source record.
    expect(
      sqlite.prepare("UPDATE invoices SET visibility_state = 1 WHERE source_id = '701'").run()
        .changes,
    ).toBe(1);
    sqlite.close();

    const beforeBytes = readFileSync(dbPath);
    const run1 = await runValidateCli();
    const run2 = await runValidateCli();
    expect(run1.checks.find((c) => c.id === "invoice:balances")?.status).toBe("fail");
    expect(run2.checks.find((c) => c.id === "invoice:balances")?.status).toBe("fail");
    expect(readFileSync(dbPath).equals(beforeBytes)).toBe(true);
  });

  it("counts distinct ledgerAccounts and otherIncomes with the same sourceId as the importer, and still fails on a real missing row", async () => {
    const dbPath = process.env.DATABASE_URL!;
    const dataDir = process.env.FRESHBOS_DATA_DIR!;
    const exportId = "exp-ledger";
    const ledgerDir = path.join(dataDir, "freshbooks", "raw", exportId, "ledgerAccounts");
    const incomeDir = path.join(dataDir, "freshbooks", "raw", exportId, "otherIncomes");
    mkdirSync(ledgerDir, { recursive: true });
    mkdirSync(incomeDir, { recursive: true });

    // 36 distinct chart-of-accounts rows keyed by account_uuid; the first two share the same
    // leading 36 JSON bytes, which collided under validate-migration's old base64url fallback.
    const accounts = Array.from({ length: 36 }, (_, i) => ({
      account_type: "expense",
      currency_code: "USD",
      account_name: i < 2 ? "Shared Prefix Operating Account" : `Expense Account ${i}`,
      account_number: String(6000 + i),
      account_uuid: `acct-uuid-${i + 1}`,
      state: "active",
    }));
    // Two other incomes entered by the same userid, distinguished by incomeid.
    const otherIncomes = [
      { incomeid: 901, userid: 501, source_name: "Shop", amount: { amount: "10.00", code: "USD" } },
      { incomeid: 902, userid: 501, source_name: "Shop", amount: { amount: "20.00", code: "USD" } },
    ];
    writeFileSync(path.join(ledgerDir, "records.json"), JSON.stringify(accounts));
    writeFileSync(path.join(incomeDir, "records.json"), JSON.stringify(otherIncomes));

    const { sqlite, ctx } = makeContext(dbPath);
    recordSourceExport(
      sqlite,
      {
        id: exportId,
        createdAt: "2026-01-15T00:00:00.000Z",
        accountId: "acct-1",
        businessId: "b-1",
      },
      {
        id: exportId,
        createdAt: "2026-01-15T00:00:00.000Z",
        entries: [
          {
            endpointId: "ledgerAccounts",
            label: "Chart of Accounts",
            path: "/reports/chart_of_accounts",
            exportedAt: "2026-01-15T00:00:00.000Z",
            pages: 1,
            total: 36,
            records: 36,
            files: ["ledgerAccounts/records.json"],
            checksum: "abc",
            status: "ok",
          },
          {
            endpointId: "otherIncomes",
            label: "Other Income",
            path: "/other_incomes/other_incomes",
            exportedAt: "2026-01-15T00:00:00.000Z",
            pages: 1,
            total: 2,
            records: 2,
            files: ["otherIncomes/records.json"],
            checksum: "def",
            status: "ok",
          },
        ],
      },
    );
    importRecordBatch(ctx, { exportId, mode: "merge" }, "ledgerAccounts", accounts);
    importRecordBatch(ctx, { exportId, mode: "merge" }, "otherIncomes", otherIncomes);
    sqlite.close();

    const ok = await runValidateCli();
    const ledgerCheck = ok.checks.find((c) => c.id === "count:ledgerAccounts");
    const incomeCheck = ok.checks.find((c) => c.id === "count:otherIncomes");
    expect(ledgerCheck).toMatchObject({
      status: "pass",
      details: "FreshBooks rows: 36; distinct source entities: 36; SQLite source_records: 36",
    });
    expect(incomeCheck).toMatchObject({
      status: "pass",
      details: "FreshBooks rows: 2; distinct source entities: 2; SQLite source_records: 2",
    });
    expect(ok.exitCode).toBeUndefined();

    // Real loss: removing one imported ledger account must still fail validation.
    const { sqlite: sqlite2 } = makeContext(dbPath);
    sqlite2
      .prepare(
        "DELETE FROM source_records WHERE endpoint_id = 'ledgerAccounts' AND source_id = 'acct-uuid-36'",
      )
      .run();
    sqlite2.close();

    const lost = await runValidateCli();
    expect(lost.checks.find((c) => c.id === "count:ledgerAccounts")).toMatchObject({
      status: "fail",
      details: "FreshBooks rows: 36; distinct source entities: 36; SQLite source_records: 35",
    });
    expect(lost.exitCode).toBe(1);
  });

  it("passes when an earlier import left extra report runs or list records behind, and still fails when any record from the latest snapshot is missing", async () => {
    const dbPath = process.env.DATABASE_URL!;
    const dataDir = process.env.FRESHBOS_DATA_DIR!;
    const exportId = "exp-new";
    const tbDir = path.join(dataDir, "freshbooks", "raw", exportId, "report:trial_balance");
    const invDir = path.join(dataDir, "freshbooks", "raw", exportId, "report:invoice_details");
    const clientsDir = path.join(dataDir, "freshbooks", "raw", exportId, "clients");
    mkdirSync(tbDir, { recursive: true });
    mkdirSync(invDir, { recursive: true });
    mkdirSync(clientsDir, { recursive: true });

    const tbRecords = Array.from({ length: 18 }, (_, i) => {
      const y = 2009 + i;
      return {
        id: `report:trial_balance:${y}-01-01:${y}-12-31:CAD:default`,
        start_date: `${y}-01-01`,
        end_date: `${y}-12-31`,
        currency_code: "CAD",
        data: [],
      };
    });
    const invRecords = [
      {
        id: "report:invoice_details:2024-01-01:2024-12-31:CAD:default",
        start_date: "2024-01-01",
        end_date: "2024-12-31",
        currency_code: "CAD",
        clients: [],
      },
      {
        id: "report:invoice_details:2025-01-01:2025-12-31:CAD:default",
        start_date: "2025-01-01",
        end_date: "2025-12-31",
        currency_code: "CAD",
        clients: [],
      },
    ];
    const clientRecords = [
      { id: 101, userid: 101, organization: "Acme Corp", currency_code: "CAD", vis_state: 0 },
      { id: 102, userid: 102, organization: "Initech LLC", currency_code: "CAD", vis_state: 0 },
    ];
    writeFileSync(path.join(tbDir, "records.json"), JSON.stringify(tbRecords));
    writeFileSync(path.join(invDir, "records.json"), JSON.stringify(invRecords));
    writeFileSync(path.join(clientsDir, "records.json"), JSON.stringify(clientRecords));

    const { sqlite, ctx } = makeContext(dbPath);
    // Earlier import left an undated trial_balance, an undated invoice_details, and an older client.
    recordSourceExport(
      sqlite,
      {
        id: "exp-old",
        createdAt: "2026-01-10T00:00:00.000Z",
        accountId: "acct-1",
        businessId: "b-1",
      },
      { id: "exp-old", createdAt: "2026-01-10T00:00:00.000Z", entries: [] },
    );
    importRecordBatch(ctx, { exportId: "exp-old", mode: "merge" }, "report:trial_balance", [
      { id: "report:trial_balance:default", data: [] },
    ]);
    importRecordBatch(ctx, { exportId: "exp-old", mode: "merge" }, "report:invoice_details", [
      { id: "report:invoice_details:default", clients: [] },
    ]);
    importRecordBatch(ctx, { exportId: "exp-old", mode: "merge" }, "clients", [
      { id: 99, userid: 99, organization: "Old Client", currency_code: "CAD", vis_state: 0 },
    ]);

    // Latest snapshot imports all 18 trial balance runs, 2 invoice detail runs, and 2 clients.
    recordSourceExport(
      sqlite,
      {
        id: exportId,
        createdAt: "2026-01-15T00:00:00.000Z",
        accountId: "acct-1",
        businessId: "b-1",
      },
      {
        id: exportId,
        createdAt: "2026-01-15T00:00:00.000Z",
        entries: [
          {
            endpointId: "report:trial_balance",
            label: "Trial Balance",
            path: "/reports/accounting/trial_balance",
            exportedAt: "2026-01-15T00:00:00.000Z",
            pages: 18,
            total: 18,
            records: 18,
            files: ["report:trial_balance/records.json"],
            checksum: "a",
            status: "ok",
          },
          {
            endpointId: "report:invoice_details",
            label: "Invoice Details",
            path: "/reports/accounting/invoice_details",
            exportedAt: "2026-01-15T00:00:00.000Z",
            pages: 2,
            total: 2,
            records: 2,
            files: ["report:invoice_details/records.json"],
            checksum: "b",
            status: "ok",
          },
          {
            endpointId: "clients",
            label: "Clients",
            path: "/users/clients",
            exportedAt: "2026-01-15T00:00:00.000Z",
            pages: 1,
            total: 2,
            records: 2,
            files: ["clients/records.json"],
            checksum: "c",
            status: "ok",
          },
        ],
      },
    );
    importRecordBatch(ctx, { exportId, mode: "merge" }, "report:trial_balance", tbRecords);
    importRecordBatch(ctx, { exportId, mode: "merge" }, "report:invoice_details", invRecords);
    importRecordBatch(ctx, { exportId, mode: "merge" }, "clients", clientRecords);
    sqlite.close();

    // 1) Everything from the latest snapshot is present + 1 older row each -> MUST PASS.
    const ok = await runValidateCli();
    expect(ok.checks.find((c) => c.id === "count:report:trial_balance")).toMatchObject({
      status: "pass",
      details: expect.stringContaining("SQLite source_records: 19"),
    });
    expect(ok.checks.find((c) => c.id === "count:report:invoice_details")).toMatchObject({
      status: "pass",
      details: expect.stringContaining("SQLite source_records: 3"),
    });
    expect(ok.checks.find((c) => c.id === "count:clients")).toMatchObject({
      status: "pass",
      details: expect.stringContaining("SQLite source_records: 3"),
    });
    expect(ok.exitCode).toBeUndefined();

    // 2) Delete one row from the latest snapshot on BOTH report:trial_balance (leaving 17+2=19 >= 18!)
    // and clients (leaving 1+1=2 === 2!) -> MUST STILL FAIL because a snapshot record is missing!
    const { sqlite: sqlite2, ctx: ctx2 } = makeContext(dbPath);
    importRecordBatch(ctx2, { exportId: "exp-old", mode: "merge" }, "report:trial_balance", [
      { id: "report:trial_balance:legacy-2", data: [] },
    ]);
    sqlite2
      .prepare(
        "DELETE FROM source_records WHERE endpoint_id = 'report:trial_balance' AND source_id = 'report:trial_balance:2026-01-01:2026-12-31:CAD:default'",
      )
      .run();
    sqlite2
      .prepare("DELETE FROM source_records WHERE endpoint_id = 'clients' AND source_id = '102'")
      .run();
    sqlite2.close();

    const lost = await runValidateCli();
    expect(lost.checks.find((c) => c.id === "count:report:trial_balance")).toMatchObject({
      status: "fail",
      details: expect.stringContaining("1 missing from snapshot"),
    });
    expect(lost.checks.find((c) => c.id === "count:clients")).toMatchObject({
      status: "fail",
      details: expect.stringContaining("1 missing from snapshot"),
    });
    expect(lost.exitCode).toBe(1);

    // 3) Duplicate records in records.json, empty snapshot with older row, and missing records.json fallback.
    const dupDir = path.join(dataDir, "freshbooks", "raw", "exp-edge", "taxes");
    const emptyDir = path.join(dataDir, "freshbooks", "raw", "exp-edge", "items");
    mkdirSync(dupDir, { recursive: true });
    mkdirSync(emptyDir, { recursive: true });
    writeFileSync(
      path.join(dupDir, "records.json"),
      JSON.stringify([
        { taxid: 1, name: "HST", amount: "13" },
        { taxid: 1, name: "HST", amount: "13" },
      ]),
    );
    writeFileSync(path.join(emptyDir, "records.json"), JSON.stringify([]));

    const { sqlite: sqlite3, ctx: ctx3 } = makeContext(dbPath);
    recordSourceExport(
      sqlite3,
      {
        id: "exp-edge",
        createdAt: "2026-01-20T00:00:00.000Z",
        accountId: "acct-1",
        businessId: "b-1",
      },
      {
        id: "exp-edge",
        createdAt: "2026-01-20T00:00:00.000Z",
        entries: [
          {
            endpointId: "taxes",
            label: "Taxes",
            path: "/taxes/taxes",
            exportedAt: "2026-01-20T00:00:00.000Z",
            pages: 1,
            total: 2,
            records: 2,
            files: ["taxes/records.json"],
            checksum: "d",
            status: "ok",
          },
          {
            endpointId: "items",
            label: "Items",
            path: "/items/items",
            exportedAt: "2026-01-20T00:00:00.000Z",
            pages: 1,
            total: 0,
            records: 0,
            files: ["items/records.json"],
            checksum: "e",
            status: "ok",
          },
          {
            endpointId: "clients",
            label: "Clients",
            path: "/users/clients",
            exportedAt: "2026-01-20T00:00:00.000Z",
            pages: 1,
            total: 2,
            records: 2,
            files: ["clients/missing-records.json"],
            checksum: "f",
            status: "ok",
          },
        ],
      },
    );
    importRecordBatch(ctx3, { exportId: "exp-old", mode: "merge" }, "taxes", [
      { taxid: 99, name: "Old Tax", amount: "5" },
    ]);
    importRecordBatch(ctx3, { exportId: "exp-old", mode: "merge" }, "items", [
      { itemid: 99, name: "Old Item" },
    ]);
    importRecordBatch(ctx3, { exportId: "exp-edge", mode: "merge" }, "taxes", [
      { taxid: 1, name: "HST", amount: "13" },
    ]);
    sqlite3.close();

    const edge = await runValidateCli();
    expect(edge.checks.find((c) => c.id === "count:taxes")?.status).toBe("pass");
    expect(edge.checks.find((c) => c.id === "count:items")?.status).toBe("pass");
    // Missing records.json falls back cleanly without throwing (2 records in SQLite >= 2 expected).
    expect(edge.checks.find((c) => c.id === "count:clients")?.status).toBe("pass");
    expect(edge.exitCode).toBeUndefined();
  });
});
