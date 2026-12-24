/**
 * One business's database answers one request at a time, so a record a member can store (a long
 * vendor, a document number, thousands of rows) must not make a page, report, PDF or alarm step
 * run for minutes. Each test stores or parses a crafted input that took seconds to hours before
 * (the steps grew with the square or cube of its size) and checks it now finishes at once, or is
 * refused when saved, while real-world sizes still pass. Limits: docs/limits.md.
 */
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { DatabaseClient } from "../db/client";
import { migrateDatabase } from "../db/migrations";
import * as schema from "../db/schema";
import { suggestTransfers } from "./banking/transfers";
import { safePart as portalFilePart } from "./ops/client-portal-download";
import { safePart as receiptFilePart } from "./ops/domain-expenses";
import { apportionMinor } from "./repositories/cash-allocation";
import type { ApportionPart } from "./repositories/cash-allocation";
import { splitDocumentNumber } from "./repositories/document-numbers";
import { runReport } from "./repositories/reports";
import { createTypedResource, getResource, stripCredentialKeys } from "./repositories/resources";
import { timeInvoiceLines } from "../shared/time-invoice-lines";
import {
  MAX_DOCUMENT_NUMBER_LENGTH,
  MAX_LINE_DESCRIPTION_LENGTH,
  MAX_LINE_NAME_LENGTH,
  MAX_LINES_ROW_BYTES,
  MAX_LONG_TEXT_LENGTH,
  MAX_RESOURCE_LINES,
  MAX_SHORT_TEXT_LENGTH,
  validateResourceBody,
} from "./repositories/validation";
import { MAX_CSV_COLUMNS, parseCsvStatement } from "./services/bank-statement-csv";
import {
  cleanMerchantDisplayName,
  normalizeMerchantKey,
  parseStatementRaw,
} from "./services/banking-service";
import { generateInvoicePdfBuffer, wrapPdfWords } from "./services/pdf-service";
import { readablePdf } from "./pdf-test-text";
import { keepParagraphDirection, spokenLine, splitThaiWords } from "./services/pdf-shaper";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";
import { payloadData } from "./webhooks/webhooks";
import { configureAiBinding } from "./ai/decider";
import { AI_RUN_RATE_LIMIT } from "./ops/domain-ai";
import { SCAN_RATE_LIMIT } from "./ops/domain-receipts";
import { writeSettingsSection } from "./settings-store";

/** Runs `fn` and fails when it takes longer than `ms` (the old code took far longer). */
function quick<T>(fn: () => T, ms = 1500): T {
  const start = performance.now();
  const out = fn();
  expect(performance.now() - start).toBeLessThan(ms);
  return out;
}

const invalid = (body: Record<string, unknown>) => {
  try {
    validateResourceBody(body);
    return null;
  } catch (err) {
    return (err as Error).message;
  }
};

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  configureAiBinding(null);
  for (const a of apps) a.close();
  apps = [];
  vi.restoreAllMocks();
});

async function setupApp() {
  const t = createTestApp();
  apps.push(t);
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  return t;
}

describe("length limits on the resource API", () => {
  it("refuses text and rows past the limits", () => {
    expect(invalid({ vendor: "x".repeat(MAX_SHORT_TEXT_LENGTH + 1) })).toMatch(/vendor/);
    expect(invalid({ organization: "x".repeat(MAX_SHORT_TEXT_LENGTH + 1) })).toMatch(
      /organization/,
    );
    expect(invalid({ notes: "x".repeat(MAX_LONG_TEXT_LENGTH + 1) })).toMatch(/notes/);
    expect(
      invalid({
        lines: [{ name: "Work", description: "x".repeat(MAX_LINE_DESCRIPTION_LENGTH + 1) }],
      }),
    ).toMatch(/lines\.0\.description/);
    expect(
      invalid({ lines: Array.from({ length: MAX_RESOURCE_LINES + 1 }, () => ({ qty: 1 })) }),
    ).toMatch(/lines/);
    expect(invalid({ invoiceNumber: "9".repeat(MAX_DOCUMENT_NUMBER_LENGTH + 1) })).toMatch(
      /invoiceNumber/,
    );
    expect(invalid({ creditNumber: "CN-1\n2" })).toMatch(/control/);
    expect(invalid({ totalOccurrences: 1_000_000_000_000 })).toMatch(/totalOccurrences/);
  });

  it("keeps real-world sizes", () => {
    // A long note, a grouped time line listing hundreds of entries, a big imported invoice.
    expect(invalid({ notes: "Thanks for your business. ".repeat(2_000) })).toBeNull();
    expect(
      invalid({
        invoiceNumber: "INV-2026-000123",
        lines: [
          ...Array.from({ length: 2_000 }, (_, i) => ({ name: `Item ${i}`, qty: 1, unitCost: 1 })),
          { name: "Design", description: "Jan 5 · 2 h · Wireframes\n".repeat(1_500) },
        ],
      }),
    ).toBeNull();
    expect(invalid({ totalOccurrences: 1_000, vendor: "Acme Inc." })).toBeNull();
  });

  it("measures a list or number the way the write stores it", () => {
    const long = "x".repeat(400_000);
    expect(invalid({ vendor: [long] })).toMatch(/vendor/);
    expect(invalid({ notes: [long] })).toMatch(/notes/);
    expect(invalid({ organization: [long] })).toMatch(/organization/);
    expect(invalid({ invoiceNumber: [long] })).toMatch(/invoiceNumber/);
    expect(invalid({ creditNumber: ["CN", long] })).toMatch(/creditNumber/);
    expect(invalid({ lines: [{ name: [long] }] })).toMatch(/lines\.0\.name/);
    expect(
      invalid({ lines: [{ description: ["x".repeat(MAX_LINE_DESCRIPTION_LENGTH + 1)] }] }),
    ).toMatch(/lines\.0\.description/);
    // The other names the writers accept.
    for (const key of ["vendor_name", "tname", "category_name", "sourceName", "sku"])
      expect(invalid({ [key]: long }), key).toMatch(new RegExp(key));
    // A short number is fine.
    expect(invalid({ invoiceNumber: 1001, name: 42 })).toBeNull();
  });

  it("checks lines sent under another name", () => {
    const many = Array.from({ length: MAX_RESOURCE_LINES + 1 }, () => ({
      name: "Hosting",
      qty: 1,
    }));
    expect(invalid({ linesJson: many })).toMatch(/lines/);
    expect(invalid({ linesJson: JSON.stringify(many) })).toMatch(/lines/);
    expect(invalid({ entries: many })).toMatch(/lines/);
    expect(invalid({ linesJson: [{ name: "x".repeat(MAX_LINE_NAME_LENGTH + 1) }] })).toMatch(
      /lines\.0\.name/,
    );
  });

  it("refuses oversized text by every route a write takes", async () => {
    const t = await setupApp();
    const long = "x".repeat(400_000);
    const post = (path: string, body: unknown) => t.request("POST", `/api/resources/${path}`, body);
    expect((await post("expenses", { vendor: [long], amount: "1.00" })).status).toBe(400);
    expect((await post("expenses", { expense: { vendor: [long], amount: "1.00" } })).status).toBe(
      400,
    );
    expect((await post("billVendors", { vendor_name: long })).status).toBe(400);
    const expense = (await post("expenses", { vendor: "Acme Inc.", amount: "1.00" })).json.data;
    expect(
      (await t.request("PUT", `/api/resources/expenses/${expense.sourceId}`, { notes: [long] }))
        .status,
    ).toBe(400);
    const client = (await post("clients", { organization: "Acme Inc." })).json.data;
    const lines = Array.from({ length: 9_000 }, () => ({ name: "Hosting", qty: 1, unitCost: 1 }));
    const template = await post("recurringProfiles", {
      clientSourceId: client.sourceId,
      frequency: "m",
      nextDate: "2099-01-01",
      linesJson: lines,
    });
    expect(template.status).toBe(400);
    expect(
      t.db
        .select()
        .from(schema.expenses)
        .all()
        .every((e) => String(e.vendor ?? "").length < 1000 && String(e.notes ?? "").length < 1000),
    ).toBe(true);
  });

  it("measures the lines row in bytes, not characters", () => {
    // 1,000,000 CJK characters is under the per-line character limit but 3 MB of UTF-8.
    expect(
      invalid({ lines: [{ name: "Work", description: "日".repeat(MAX_LINE_DESCRIPTION_LENGTH) }] }),
    ).toMatch(/lines: the lines are too large/);
    // Two lines under the per-line limit together pass the row budget.
    const big = "x".repeat(800_000);
    expect(invalid({ lines: [{ description: big }, { description: big }] })).toMatch(
      /lines: the lines are too large/,
    );
    // A single line at the character limit still fits.
    expect(
      invalid({ lines: [{ description: "x".repeat(MAX_LINE_DESCRIPTION_LENGTH) }] }),
    ).toBeNull();
  });

  it("refuses a multi-byte line description past the row budget", async () => {
    const t = await setupApp();
    const client = (
      await t.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data;
    expect(() =>
      createTypedResource(t.db, "invoices", {
        clientSourceId: client.sourceId,
        lines: [{ name: "Work", description: "日".repeat(MAX_LINE_DESCRIPTION_LENGTH) }],
      }),
    ).toThrow(/lines: the lines are too large/);
  });

  it("refuses a journal entry whose description would overflow every line", async () => {
    const t = await setupApp();
    const res = await t.request("POST", "/api/resources/manualJournalEntries", {
      name: "Owner contribution",
      userEnteredDate: "2026-03-05",
      currencyCode: "USD",
      description: "x".repeat(MAX_LONG_TEXT_LENGTH),
      lines: Array.from({ length: 20 }, () => ({
        accountSourceId: "default-1500",
        debit: "1.00",
        credit: 0,
      })),
    });
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/lines: the lines are too large/);
  });

  it("shortens a grouped time line with multi-byte notes before the row budget", () => {
    const entries = Array.from({ length: 12_000 }, (_, i) => ({
      sourceId: `te-${i}`,
      projectSourceId: "p1",
      projectTitle: "Website",
      groupKey: "svc",
      serviceName: "Design",
      rate: 100,
      rateSource: "project",
      hours: 0.5,
      date: "2026-01-05",
      note: "日".repeat(100),
    }));
    const [line] = timeInvoiceLines("grouped", entries, "USD");
    expect(line.description).toMatch(/…and \d+ more entries$/);
    expect(line.description.length).toBeLessThanOrEqual(MAX_LINE_DESCRIPTION_LENGTH);
    expect(new TextEncoder().encode(JSON.stringify(line)).length).toBeLessThanOrEqual(
      MAX_LINES_ROW_BYTES,
    );
    expect(invalid({ lines: [line] })).toBeNull();
    expect(line.qty).toBe(6_000);
  });

  it("lets a grouped time line list thousands of entries", () => {
    // About 1,200 entries with 100-character notes: past the 100,000 a note may hold.
    expect(
      invalid({ lines: [{ name: "Design", description: `${"x".repeat(99)}\n`.repeat(1_500) }] }),
    ).toBeNull();
    const entries = Array.from({ length: 12_000 }, (_, i) => ({
      sourceId: `te-${i}`,
      projectSourceId: "p1",
      projectTitle: "Website",
      groupKey: "svc",
      serviceName: "Design",
      rate: 100,
      rateSource: "project",
      hours: 0.5,
      date: "2026-01-05",
      note: "n".repeat(100),
    }));
    const [line] = timeInvoiceLines("grouped", entries, "USD");
    expect(line.description.length).toBeLessThanOrEqual(MAX_LINE_DESCRIPTION_LENGTH);
    expect(line.description).toMatch(/…and \d+ more entries$/);
    expect(line.qty).toBe(6_000);
    expect(invalid({ lines: [line] })).toBeNull();
  });

  it("refuses a recurring schedule that starts decades ago", async () => {
    const t = await setupApp();
    const client = (
      await t.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data;
    const retainer = await t.request("POST", "/api/resources/retainers", {
      clientSourceId: client.sourceId,
      amount: "100.00",
      startDate: "1900-01-01",
    });
    expect(retainer.status).toBe(400);
    expect(retainer.json.error).toMatch(/10 years/);
    const expense = await t.request("POST", "/api/expenses/recurring", {
      frequency: "m",
      nextDate: "1900-01-01",
      template: { vendor: "Acme Inc.", amount: "5" },
    });
    expect(expense.status).toBe(400);
    expect(expense.json.error).toMatch(/10 years/);
  });
});

describe("document numbers", () => {
  it("splits a number in linear time", () => {
    const parts = quick(() => splitDocumentNumber(`${"1".repeat(300_000)}\n1`));
    expect(parts?.digits).toBe("1");
    expect(splitDocumentNumber("INV-0099-A")).toEqual({
      prefix: "INV-",
      digits: "0099",
      suffix: "-A",
    });
    expect(splitDocumentNumber("Draft")).toBeNull();
  });

  it("numbers the next credit after one with a long prefix, without a long GLOB pattern", async () => {
    const t = await setupApp();
    const client = (
      await t.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data;
    const credit = (body: Record<string, unknown>) =>
      t.request("POST", "/api/resources/creditNotes", {
        clientSourceId: client.sourceId,
        lines: [{ name: "Refund", qty: 1, unitCost: 5 }],
        ...body,
      });
    const long = `${"A".repeat(60)}1`;
    expect((await credit({ creditNumber: long })).status).toBe(201);
    // Durable Object SQLite (and the test database, test-durable-object-storage.ts) refuses GLOB
    // patterns over 50 bytes: the prefix is compared with substr.
    const next = await credit({});
    expect(next.status, JSON.stringify(next.json)).toBe(201);
    expect(next.json.data.creditNumber).toBe(`${"A".repeat(60)}2`);
    // A prefix with GLOB's special characters is still matched literally.
    expect((await credit({ creditNumber: "CN[*?]-0009" })).status).toBe(201);
    expect((await credit({})).json.data.creditNumber).toBe("CN[*?]-0010");
  });
});

describe("merchant names and bank statements", () => {
  it("normalizes long merchant text in linear time", () => {
    const x = "x".repeat(500_000);
    quick(() => normalizeMerchantKey(x));
    quick(() => cleanMerchantDisplayName(`${"9".repeat(200_000)}.`));
    expect(normalizeMerchantKey("AMAZON MKTP XXXXXXXXXXXX1234 Inc")).toBe("amazon mktp");
    expect(cleanMerchantDisplayName("COFFEE SHOP 1234XXXXXXXX5678")).toBe("COFFEE SHOP");
    expect(normalizeMerchantKey("Hotel 120.50 EUR @ 1.0845")).toBe("hotel");
  });

  it("reads OFX header tags without scanning the file for each one", () => {
    const sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    const db = drizzle(sqlite, { schema }) as unknown as DatabaseClient;
    const trn = (i: number) =>
      `<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260105<TRNAMT>-1.00<FITID>f${i}<NAME>Acme Inc.</STMTTRN>`;
    const ofx = [
      "OFXHEADER:100",
      "<OFX><BANKMSGSRSV1><STMTRS><CURDEF>USD<BANKACCTFROM><BANKID>123<ACCTID>9876</BANKACCTFROM>",
      "<BANKTRANLIST>",
      ...Array.from({ length: 50 }, (_, i) => trn(i)),
      "</BANKTRANLIST><LEDGERBAL><BALAMT>250.00<DTASOF>20260131</LEDGERBAL></STMTRS></BANKMSGSRSV1></OFX>",
    ].join("\n");
    const parsed = parseStatementRaw(db, { content: ofx, format: "ofx" });
    expect(parsed).toMatchObject({ accountId: "9876", bankId: "123", ledgerBalance: 250 });
    expect(parsed.transactions).toHaveLength(50);
    // Many opening tags with no closing one, after the transactions.
    const hostile = `${ofx}${"<ACCTID><BANKID><CURDEF><BALAMT><ORG>".repeat(60_000)}`;
    quick(() => parseStatementRaw(db, { content: hostile, format: "ofx" }), 3000);
    sqlite.close();
  });

  it("reads a Turkish bank's OFX, whose letters change length when lowercased", () => {
    const sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    const db = drizzle(sqlite, { schema }) as unknown as DatabaseClient;
    const ofx = [
      "OFXHEADER:100",
      "<OFX><SIGNONMSGSRSV1><SONRS><FI><ORG>TÜRKİYE İŞ BANKASI</FI></SONRS></SIGNONMSGSRSV1>",
      "<BANKMSGSRSV1><STMTRS><CURDEF>TRY<BANKACCTFROM><ACCTID>987654321</BANKACCTFROM>",
      "<BANKTRANLIST><STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260105<TRNAMT>-10.00<FITID>t1<NAME>İSTANBUL ÇARŞI</STMTTRN>",
      "</BANKTRANLIST><LEDGERBAL><BALAMT>250.00</LEDGERBAL></STMTRS></BANKMSGSRSV1></OFX>",
    ].join("\n");
    const parsed = parseStatementRaw(db, { content: ofx, format: "ofx" });
    expect(parsed).toMatchObject({
      currencyCode: "TRY",
      accountId: "987654321",
      bankId: "TÜRKİYE İŞ BANKASI",
      ledgerBalance: 250,
    });
    expect(parsed.transactions[0].description).toBe("İSTANBUL ÇARŞI");
    sqlite.close();
  });

  it("takes an OFX's balance from the same account as its id", () => {
    const sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    const db = drizzle(sqlite, { schema }) as unknown as DatabaseClient;
    const account = (id: string, balance: string, fit: string) =>
      [
        `<STMTTRNRS><STMTRS><CURDEF>USD<BANKACCTFROM><BANKID>123<ACCTID>${id}</BANKACCTFROM>`,
        `<BANKTRANLIST><STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260105<TRNAMT>-1.00<FITID>${fit}<NAME>Acme Inc.</STMTTRN></BANKTRANLIST>`,
        `<LEDGERBAL><BALAMT>${balance}<DTASOF>20260131</LEDGERBAL></STMTRS></STMTTRNRS>`,
      ].join("\n");
    const ofx = `OFXHEADER:100\n<OFX><BANKMSGSRSV1>${account("1111", "250.00", "a")}${account("2222", "9999.00", "b")}</BANKMSGSRSV1></OFX>`;
    expect(parseStatementRaw(db, { content: ofx, format: "ofx" })).toMatchObject({
      accountId: "1111",
      ledgerBalance: 250,
    });
    sqlite.close();
  });

  it("refuses a CSV with more columns than a bank export has, and cuts long cells", () => {
    const wide = `Date,${Array.from({ length: MAX_CSV_COLUMNS + 1 }, () => "Amount").join(",")}\n2026-01-05,1`;
    expect(() => parseCsvStatement(wide)).toThrow(/too many columns/);
    const parsed = parseCsvStatement(
      `Date,Description,Amount\n2026-01-05,${"Acme ".repeat(1_000)},-5.00`,
    );
    expect(parsed.rows[0].merchant.length).toBeLessThanOrEqual(500);
    expect(parsed.rows[0].description.length).toBeLessThanOrEqual(2_000);
  });

  it("reads a date cell with many time-like pieces in linear time", () => {
    const sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    const db = drizzle(sqlite, { schema }) as unknown as DatabaseClient;
    // A lone carriage return (lines split on \r?\n only) after many time-like pieces.
    const cell = `2026-01-05${" 1:00".repeat(40_000)}\rx`;
    quick(() => {
      try {
        parseStatementRaw(db, { content: `Date,Description,Amount\n${cell},Acme,-5.00` });
      } catch {
        // An unreadable date is refused; what matters is how long reading it takes.
      }
    });
    sqlite.close();
  });
});

describe("transfer suggestions", () => {
  it("pairs thousands of same-amount rows without building every pair", () => {
    const sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    const db = drizzle(sqlite, { schema }) as unknown as DatabaseClient;
    db.insert(schema.businessSettings)
      .values({
        businessSourceId: "b1",
        companyName: "Acme Inc.",
        baseCurrency: "USD",
        rawJson: {},
      })
      .run();
    for (const id of ["chk", "sav"])
      db.insert(schema.bankConnections)
        .values({
          sourceId: id,
          institutionName: "Example Bank",
          accountName: id,
          currencyCode: "USD",
          status: "manual",
          rawJson: {},
        })
        .run();
    const insert = sqlite.prepare(
      "INSERT INTO bank_transactions (source_id, bank_connection_source_id, date, description, merchant, amount, currency_code, status, raw_json) VALUES (?, ?, '2026-01-05', 'Line', 'Line', ?, 'USD', 'unmatched', '{}')",
    );
    sqlite.transaction(() => {
      for (let i = 0; i < 6_000; i++) {
        insert.run(`out-${i}`, "chk", "1.00");
        insert.run(`in-${i}`, "sav", "-1.00");
      }
    })();
    const suggestions = quick(() => suggestTransfers(db), 5000);
    expect(suggestions.length).toBeGreaterThan(0);
    // Each transaction is in one suggestion at most, and each pair joins two accounts.
    const ids = suggestions.map((s) => s.transactionSourceId);
    expect(new Set(ids).size).toBe(ids.length);
    sqlite.close();
  });
});

describe("cash allocation", () => {
  /** The unit-at-a-time apportionment this replaces, to check the faster one gives the same. */
  function reference(parts: ApportionPart[], totalMinor: number): number[] {
    const sizes = parts.map((p) => BigInt(Math.max(0, Math.round(p.minor))));
    const total = BigInt(Math.abs(totalMinor));
    const sum = sizes.reduce((a, b) => a + b, 0n);
    const out = sizes.map(() => 0n);
    if (total === 0n || sum === 0n) return apportionMinor(parts, totalMinor);
    const capped = total <= sum;
    for (let i = 0; i < sizes.length; i++) {
      const q = (sizes[i] * total * 2n + sum) / (sum * 2n);
      out[i] = capped && q > sizes[i] ? sizes[i] : q;
    }
    const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    const before = (i: number, j: number, ai: bigint, aj: bigint) => {
      const l = sizes[i] * (2n * aj + 1n);
      const r = sizes[j] * (2n * ai + 1n);
      if (l !== r) return l > r;
      return cmp(parts[i].key, parts[j].key) < 0 || (parts[i].key === parts[j].key && i < j);
    };
    let have = out.reduce((a, b) => a + b, 0n);
    while (have < total) {
      let best = -1;
      for (let i = 0; i < sizes.length; i++) {
        if (sizes[i] === 0n || (capped && out[i] >= sizes[i])) continue;
        if (best < 0 || before(i, best, out[i], out[best])) best = i;
      }
      out[best] += 1n;
      have += 1n;
    }
    while (have > total) {
      let worst = -1;
      for (let i = 0; i < sizes.length; i++) {
        if (out[i] === 0n) continue;
        if (worst < 0 || before(worst, i, out[worst] - 1n, out[i] - 1n)) worst = i;
      }
      out[worst] -= 1n;
      have -= 1n;
    }
    return out.map((v) => Number(v) * (totalMinor < 0 ? -1 : 1));
  }

  it("gives the same split as handing out one unit at a time", () => {
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let round = 0; round < 300; round++) {
      const parts = Array.from({ length: 1 + rand(12) }, (_, i) => ({
        minor: rand(5) === 0 ? 0 : 1 + rand(round % 2 ? 9 : 5000),
        key: `k${rand(4)}-${i % 3}`,
      }));
      const sum = parts.reduce((a, p) => a + p.minor, 0);
      for (const total of [1, Math.floor(sum / 3), sum - 1, sum, sum + 7, -Math.floor(sum / 2)])
        expect(apportionMinor(parts, total), JSON.stringify({ parts, total })).toEqual(
          reference(parts, total),
        );
    }
  });

  it("splits a part payment over tens of thousands of one-cent lines at once", () => {
    const parts = Array.from({ length: 40_000 }, (_, i) => ({ minor: 1, key: `line-${i}` }));
    const out = quick(() => apportionMinor(parts, 20_000));
    expect(out.reduce((a, b) => a + b, 0)).toBe(20_000);
  });
});

describe("PDF layout of long text", () => {
  it("wraps a long line without measuring it again for each word", () => {
    // Zero-width characters keep a line from filling; a line wider than any text does the same here.
    const text = Array.from({ length: 40_000 }, () => "ab").join(" ");
    const lines = quick(() => wrapPdfWords(text, 1e9, 10, false));
    expect(Math.max(...lines.map((l) => l.length))).toBeLessThanOrEqual(500);
    expect(wrapPdfWords("Design work for the new website", 500, 10, false)).toEqual([
      "Design work for the new website",
    ]);
  });

  it("still prints the notes after hundreds of pages of line items", async () => {
    const t = await setupApp();
    t.db
      .insert(schema.clients)
      .values({ sourceId: "c1", organization: "Acme Inc.", currencyCode: "USD", rawJson: {} })
      .run();
    const lines = Array.from({ length: MAX_RESOURCE_LINES }, (_, i) => ({
      name: `Item ${i}`,
      qty: 1,
      unit_cost: "1.00",
      amount: "1.00",
    }));
    t.db
      .insert(schema.invoices)
      .values({
        sourceId: "i1",
        invoiceNumber: "0001",
        clientSourceId: "c1",
        currencyCode: "USD",
        amount: "5000.00",
        status: "sent",
        createDate: "2026-03-05",
        // Longer than a page, so it has to flow onto a new one.
        notes: `${"Thanks for your business.\n".repeat(80)}End of notes`,
        rawJson: { lines },
      })
      .run();
    const pdf = readablePdf(generateInvoicePdfBuffer(t.db, "i1")!);
    expect(pdf).toContain("Item 4999");
    expect(pdf).toContain("End of notes");
  });

  it("splits Thai and keeps right-to-left lines in linear time", () => {
    const thai = quick(() => splitThaiWords(`ก${"!".repeat(300_000)}`));
    expect(thai.join("")).toHaveLength(300_001);
    expect(splitThaiWords("สวัสดีครับ").length).toBeGreaterThan(1);
    const lines = Array.from({ length: 20_000 }, (_, i) => (i % 2 ? "שלום" : "abc"));
    expect(quick(() => keepParagraphDirection(lines))).toHaveLength(20_000);
    quick(() => spokenLine(`שלום ${"\u2068a".repeat(50_000)}`));
    expect(spokenLine("שלום")).toEqual({ text: "שלום", lang: "he" });
  });
});

describe("file names", () => {
  it("trims dots and dashes in linear time", () => {
    const dashes = `a${"-".repeat(200_000)}b`;
    expect(quick(() => portalFilePart(dashes))).toBe("a");
    expect(quick(() => receiptFilePart(dashes))).toBe("a");
    expect(portalFilePart("..INV 0001..")).toBe("INV-0001");
    expect(receiptFilePart("--Acme Inc.--")).toBe("Acme-Inc");
  });
});

describe("FreshBooks receipt tokens", () => {
  it("leave webhooks and expense reads once the file is stored", async () => {
    const t = await setupApp();
    const expense = (
      await t.request("POST", "/api/resources/expenses", { vendor: "Acme Inc.", amount: "5.00" })
    ).json.data;
    t.db
      .insert(schema.expenseAttachments)
      .values([
        {
          sourceId: "att-1",
          expenseSourceId: expense.sourceId,
          fileSourceId: "file-1",
          mediaType: "application/pdf",
          jwt: "eyJhbGciOiJIUzI1NiJ9.stored",
          rawJson: {},
        },
        {
          sourceId: "att-2",
          expenseSourceId: expense.sourceId,
          fileSourceId: null,
          mediaType: "application/pdf",
          jwt: "eyJhbGciOiJIUzI1NiJ9.pending",
          rawJson: {},
        },
      ])
      .run();
    const read = getResource(t.db, "expenses", expense.sourceId) as {
      attachments: Array<Record<string, unknown>>;
    };
    const stored = read.attachments.find((a) => a.sourceId === "att-1")!;
    expect(stored).not.toHaveProperty("jwt");
    // Webhooks never send it, downloaded or not.
    expect(JSON.stringify(payloadData(read))).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(stripCredentialKeys({ sourceJwt: "x", jwt: "y", vendor: "Acme Inc." })).toEqual({
      vendor: "Acme Inc.",
    });
  });
});

describe("receipt scanning", () => {
  const fakeAi = () =>
    configureAiBinding({
      async run(_model, inputs) {
        if (inputs.questions)
          return {
            answers: { category: { choice: "none", probabilities: { none: 1 }, confidence: 1 } },
          };
        return { response: { vendor: "Acme Inc.", date: "2026-11-10", total: 5, currency: "USD" } };
      },
    });
  async function withFile(byteLength: number) {
    const t = await setupApp();
    const bytes = new Uint8Array(Math.min(byteLength, 1024)).fill(255);
    await t.storage.put("uploads/receipt.jpg", bytes, "image/jpeg");
    t.db
      .insert(schema.files)
      .values({
        sourceId: "file-1",
        originalFilename: "receipt.jpg",
        localPath: "uploads/receipt.jpg",
        mediaType: "image/jpeg",
        byteLength,
        storageStatus: "stored",
        rawJson: {},
      })
      .run();
    const reads = vi.spyOn(t.storage, "get");
    const scan = () => t.request("POST", "/api/expenses/scan-receipt", { fileSourceId: "file-1" });
    return { t, reads, scan };
  }

  it("doesn't read the file when scanning is off or the file is too large", async () => {
    const off = await withFile(1024);
    const offRes = await off.scan();
    expect(offRes.json).toMatchObject({ scanned: false });
    expect(off.reads).not.toHaveBeenCalled();

    const big = await withFile(50 * 1024 * 1024);
    writeSettingsSection(big.t.db, "ai", { provider: "cloudflare", receiptScanning: true });
    fakeAi();
    const res = (await big.scan()).json;
    expect(res).toMatchObject({ scanned: false });
    expect(res.reason).toMatch(/too large/);
    expect(big.reads).not.toHaveBeenCalled();
  });

  it("limits how many scans a member starts in an hour", async () => {
    const { t, scan } = await withFile(1024);
    writeSettingsSection(t.db, "ai", { provider: "cloudflare", receiptScanning: true });
    fakeAi();
    for (let i = 0; i < SCAN_RATE_LIMIT; i++) expect((await scan()).status).toBe(200);
    expect((await scan()).status).toBe(429);
  });

  it("limits how often a member runs Categorize now", async () => {
    const t = await setupApp();
    const run = () => t.request("POST", "/api/expenses/ai/run", { dryRun: true, limit: 1 });
    for (let i = 0; i < AI_RUN_RATE_LIMIT; i++) expect((await run()).status).not.toBe(429);
    expect((await run()).status).toBe(429);
  });
});

describe("cash sales tax summary", () => {
  it("keys a part-paid bill with thousands of tax names once, not once per tax line", async () => {
    const t = await setupApp();
    const post = async (path: string, body: unknown) => {
      const r = await t.request("POST", `/api/${path}`, body);
      expect(r.status, JSON.stringify(r.json)).toBeLessThan(300);
      return r.json.data;
    };
    const vendor = await post("resources/billVendors", { name: "Acme Inc.", currencyCode: "USD" });
    // As many lines as a bill may have, each with two tax names of its own (10,000 in all).
    const lines = Array.from({ length: MAX_RESOURCE_LINES }, (_, i) => ({
      category: "Office Supplies",
      amount: "1.00",
      taxName1: `Tx${i}a`,
      taxPercent1: "1",
      taxAmount1: "0.01",
      taxName2: `Tx${i}b`,
      taxPercent2: "1",
      taxAmount2: "0.01",
    }));
    const bill = await post("resources/bills", {
      vendorSourceId: vendor.sourceId,
      billNumber: "B-1",
      issueDate: "2026-09-01",
      dueDate: "2026-11-30",
      currencyCode: "USD",
      status: "unpaid",
      lines,
    });
    await post("resources/billPayments", {
      date: "2026-09-10",
      amount: (Number(bill.amount) / 2).toFixed(2),
      vendorSourceId: vendor.sourceId,
      billSourceId: bill.sourceId,
      currencyCode: "USD",
      type: "Bank Transfer",
    });
    const range = { method: "cash", start: "2026-09-01", end: "2026-09-30", currency: "USD" };
    const report = quick(() => runReport(t.db, "tax-summary", range));
    expect(report.rows.length).toBeGreaterThan(MAX_RESOURCE_LINES);
  });
});
