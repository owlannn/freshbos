import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { migrateDatabase } from "../db/migrations";
import type { ImportContext } from "./context";
import { importExpense } from "./expenses";
import { resolveStoredFilePath } from "../scripts/lib/stored-files";

let sqlite: Database.Database | undefined;

afterEach(() => {
  sqlite?.close();
  sqlite = undefined;
});

describe("importExpense", () => {
  it("decomposes an expense with taxes, attachment, file metadata, and file link", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);

    importExpense(makeContext(sqlite), {
      expenseid: 123,
      accounting_systemid: "abc",
      accountid: 456,
      account_name: "Bank",
      clientid: 789,
      projectid: 10,
      categoryid: 11,
      vendor: "Test Vendor",
      notes: "Receipt attached",
      amount: { amount: "12.34", code: "EUR" },
      date: "2026-06-05",
      status: 0,
      billable: true,
      bill_matches: [{ billid: 1 }],
      potential_bill_payment: false,
      version: 2,
      taxName1: "VAT",
      taxPercent1: "20",
      taxAmount1: { amount: "2.06", code: "EUR" },
      has_receipt: true,
      include_receipt: true,
      vis_state: 0,
      attachment: {
        id: 999,
        media_type: "image/jpeg",
        jwt: makeJwt({
          bucket: "freshbooks",
          key: "receipts/123.jpg",
          filename: "123.jpg",
          original_filename: "receipt.jpg",
          media_type: "image/jpeg",
          length: 42,
        }),
      },
    });

    expect(
      sqlite.prepare("SELECT vendor, amount, billable, version FROM expenses").get(),
    ).toMatchObject({
      vendor: "Test Vendor",
      amount: "12.34",
      billable: 1,
      version: 2,
    });
    expect(sqlite.prepare("SELECT tax_name, tax_amount FROM expense_taxes").get()).toMatchObject({
      tax_name: "VAT",
      tax_amount: "2.06",
    });
    expect(
      sqlite.prepare("SELECT original_filename, storage_status FROM files").get(),
    ).toMatchObject({
      original_filename: "receipt.jpg",
      storage_status: "metadata_only",
    });
    expect(sqlite.prepare("SELECT relation FROM file_links").get()).toMatchObject({
      relation: "receipt",
    });
  });

  it("maps is_personal (or personal) from FreshBooks expense payloads (#1008)", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    const ctx = makeContext(sqlite);
    importExpense(ctx, {
      expenseid: 1,
      vendor: "Example Grocery",
      amount: { amount: "45.00", code: "USD" },
      is_personal: true,
    });
    importExpense(ctx, {
      expenseid: 2,
      vendor: "Example Cafe",
      amount: { amount: "12.00", code: "USD" },
      personal: true,
    });
    importExpense(ctx, {
      expenseid: 3,
      vendor: "Example Office",
      amount: { amount: "20.00", code: "USD" },
    });
    expect(
      sqlite.prepare("SELECT source_id, is_personal FROM expenses ORDER BY source_id").all(),
    ).toEqual([
      { source_id: "1", is_personal: 1 },
      { source_id: "2", is_personal: 1 },
      { source_id: "3", is_personal: null },
    ]);
  });
  it("links a downloaded receipt by its storage key when the file exists", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    const dataDir = mkdtempSync(path.join(tmpdir(), "freshbos-import-"));
    try {
      mkdirSync(path.join(dataDir, "files", "blobs"), { recursive: true });
      writeFileSync(
        path.join(dataDir, "files", "blobs", "expense-attachment-77.pdf"),
        "%PDF-1.4\n",
      );
      const ctx: ImportContext = {
        ...makeContext(sqlite),
        // What the CLI passes: the key must resolve to a file under <importDir>/files.
        hasStoredFile: (entry) => existsSync(resolveStoredFilePath(dataDir, entry.localPath)),
        downloadedFiles: {
          "expense-attachment:77": {
            fileSourceId: "expense-attachment:77",
            localPath: "blobs/expense-attachment-77.pdf",
            sha256: "abc",
            byteLength: 9,
            mediaType: "application/pdf",
            downloadedAt: "2026-01-01T00:00:00.000Z",
          },
        },
      };
      // Only `attachmentid` (no `id`): must still match the downloader's file.
      importExpense(ctx, {
        expenseid: 5,
        amount: { amount: "1.00", code: "EUR" },
        attachment: {
          attachmentid: 77,
          media_type: "application/pdf",
          jwt: makeJwt({ media_type: "application/pdf" }),
        },
      });
      expect(
        sqlite.prepare("SELECT source_id, local_path, storage_status FROM files").get(),
      ).toEqual({
        source_id: "expense-attachment:77",
        local_path: "blobs/expense-attachment-77.pdf",
        storage_status: "downloaded",
      });
      // A manifest entry whose file is gone stays metadata-only.
      importExpense(
        {
          ...ctx,
          downloadedFiles: {
            "expense-attachment:78": {
              ...ctx.downloadedFiles!["expense-attachment:77"]!,
              fileSourceId: "expense-attachment:78",
              localPath: "blobs/missing.pdf",
            },
          },
        },
        {
          expenseid: 6,
          amount: { amount: "1.00", code: "EUR" },
          attachment: { id: 78, jwt: makeJwt({}) },
        },
      );
      expect(
        sqlite
          .prepare("SELECT storage_status FROM files WHERE source_id = ?")
          .get("expense-attachment:78"),
      ).toEqual({
        storage_status: "metadata_only",
      });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("computes rate-only expense taxes using slot-based compounding and string compounded_tax flags", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    const ctx = makeContext(sqlite);

    // Compound with rate-only unnamed slot 2: $100 + 5% ($5.00) + 10% on $105 ($10.50) = $115.50.
    importExpense(ctx, {
      expenseid: 901,
      vendor: "North Shop",
      amount: { amount: "115.50", code: "CAD" },
      date: "2026-02-10",
      compounded_tax: true,
      taxName1: "GST",
      taxPercent1: "5",
      taxAmount1: null,
      taxName2: null,
      taxPercent2: "10",
      taxAmount2: null,
    });
    // Compound when both slots share the same tax name.
    importExpense(ctx, {
      expenseid: 902,
      vendor: "Same Tax Shop",
      amount: { amount: "115.50", code: "CAD" },
      date: "2026-02-10",
      compounded_tax: "1",
      taxName1: "VAT",
      taxPercent1: "5",
      taxAmount1: null,
      taxName2: "VAT",
      taxPercent2: "10",
      taxAmount2: null,
    });
    // String "false" and "0" are non-compound: $100 + 5% ($5.00) + 10% ($10.00) = $115.00.
    importExpense(ctx, {
      expenseid: 903,
      vendor: "Non-Compound False",
      amount: { amount: "115.00", code: "CAD" },
      date: "2026-02-10",
      compounded_tax: "false",
      taxName1: "GST",
      taxPercent1: "5",
      taxAmount1: null,
      taxName2: "PST",
      taxPercent2: "10",
      taxAmount2: null,
    });
    importExpense(ctx, {
      expenseid: 904,
      vendor: "Non-Compound Zero",
      amount: { amount: "115.00", code: "CAD" },
      date: "2026-02-10",
      compounded_tax: "0",
      taxName1: "GST",
      taxPercent1: "5",
      taxAmount1: null,
      taxName2: "PST",
      taxPercent2: "10",
      taxAmount2: null,
    });

    const taxesOf = (id: string) =>
      sqlite!
        .prepare(
          "SELECT slot, tax_amount FROM expense_taxes WHERE expense_source_id = ? ORDER BY slot",
        )
        .all(id);
    expect(taxesOf("901")).toEqual([
      { slot: 1, tax_amount: "5.00" },
      { slot: 2, tax_amount: "10.50" },
    ]);
    expect(taxesOf("902")).toEqual([
      { slot: 1, tax_amount: "5.00" },
      { slot: 2, tax_amount: "10.50" },
    ]);
    expect(taxesOf("903")).toEqual([
      { slot: 1, tax_amount: "5.00" },
      { slot: 2, tax_amount: "10.00" },
    ]);
    expect(taxesOf("904")).toEqual([
      { slot: 1, tax_amount: "5.00" },
      { slot: 2, tax_amount: "10.00" },
    ]);
    expect(
      sqlite!
        .prepare(
          "SELECT source_id, compounded_tax FROM expenses WHERE source_id IN ('901','902','903','904') ORDER BY source_id",
        )
        .all(),
    ).toEqual([
      { source_id: "901", compounded_tax: 1 },
      { source_id: "902", compounded_tax: 1 },
      { source_id: "903", compounded_tax: 0 },
      { source_id: "904", compounded_tax: 0 },
    ]);
  });
});

function makeContext(db: Database.Database): ImportContext {
  return {
    sqlite: db,
    importedAt: new Date().toISOString(),
    identity: {
      userSourceId: "u-1",
      businessSourceId: "b-1",
      accountSourceId: "acct-1",
      baseCurrency: "EUR",
      timezone: "UTC",
    },
  };
}

describe("importExpense at scale", () => {
  it("imports 300 expenses with categories, taxes and bank transactions (Durable Object SQLite's 100-parameter limit)", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    const ctx = makeContext(sqlite);
    for (let i = 1; i <= 300; i++)
      importExpense(ctx, {
        expenseid: i,
        vendor: `Vendor ${i}`,
        amount: { amount: `${i}.00`, code: "EUR" },
        date: "2026-06-05",
        categoryid: (i % 5) + 1,
        category: { categoryid: (i % 5) + 1, category: `Category ${i % 5}`, parentid: 0 },
        taxName1: "VAT",
        taxPercent1: "20",
        taxAmount1: { amount: "1.00", code: "EUR" },
        bank_name: "First Bank",
        account_name: "Card",
        transactionid: 10_000 + i,
      });
    const count = (table: string) =>
      (sqlite!.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    expect(count("expenses")).toBe(300);
    expect(count("expense_taxes")).toBeGreaterThanOrEqual(300);
  });
});

describe("importExpense bank transactions", () => {
  it("links the expense again over a one-way transfer link left from before pairs were released together", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    const ctx = makeContext(sqlite);
    const expense = {
      expenseid: 1,
      vendor: "Shop",
      amount: { amount: "5.00" },
      bank_name: "First Bank",
      account_name: "Card",
      transactionid: 501,
    };
    importExpense(ctx, expense);
    sqlite
      .prepare(
        "UPDATE bank_transactions SET matched_expense_source_id = NULL, status = 'unmatched' WHERE source_id = '501'",
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO bank_transaction_matches (bank_transaction_source_id, match_type, match_source_id, created_at) VALUES ('501', 'transfer', 'gone', '2026-01-01')",
      )
      .run();
    importExpense(ctx, expense);
    expect(
      sqlite
        .prepare(
          "SELECT status, matched_expense_source_id FROM bank_transactions WHERE source_id = '501'",
        )
        .get(),
    ).toEqual({ status: "imported", matched_expense_source_id: "1" });
    expect(sqlite.prepare("SELECT * FROM bank_transaction_matches").all()).toEqual([]);
  });

  it("attaches bank transactions to a connection derived from the expense's own bank account", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    const ctx = makeContext(sqlite);
    importExpense(ctx, {
      expenseid: 1,
      vendor: "Shop",
      amount: { amount: "5.00" },
      bank_name: "First Bank",
      account_name: "Card",
    });
    importExpense(ctx, {
      expenseid: 2,
      vendor: "Cafe",
      amount: { amount: "3.00" },
      bank_name: "First Bank",
      account_name: "Card",
    });
    importExpense(ctx, {
      expenseid: 3,
      vendor: "Air",
      amount: { amount: "9.00", code: "USD" },
      bank_name: "Other Bank",
      account_name: "Chequing",
    });

    expect(
      sqlite
        .prepare("SELECT source_id, status, currency_code FROM bank_connections ORDER BY source_id")
        .all(),
    ).toEqual([
      { source_id: "freshbooks-import:first-bank:card", status: "imported", currency_code: "EUR" },
      {
        source_id: "freshbooks-import:other-bank:chequing",
        status: "imported",
        currency_code: "USD",
      },
    ]);
    expect(
      sqlite
        .prepare(
          "SELECT bank_connection_source_id, currency_code FROM bank_transactions ORDER BY id",
        )
        .all(),
    ).toEqual([
      { bank_connection_source_id: "freshbooks-import:first-bank:card", currency_code: "EUR" },
      { bank_connection_source_id: "freshbooks-import:first-bank:card", currency_code: "EUR" },
      { bank_connection_source_id: "freshbooks-import:other-bank:chequing", currency_code: "USD" },
    ]);
  });
});

function makeJwt(payload: Record<string, unknown>) {
  return `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
}
