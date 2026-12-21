import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { migrateDatabase } from "../db/migrations";
import { recurringExpenses } from "../db/schema";
import { runRecurringExpense } from "../server/recurring/recurring-expenses";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../server/test-utils";
import { freshBooksEndpoints } from "../shared/freshbooks-endpoints";
import type { ImportContext } from "./context";
import { importDomainRecord } from "./index";
import { importRecordBatch, recordSourceExport } from "./records";
import type { ImportMode } from "./records";

let sqlite: Database.Database | undefined;
afterEach(() => {
  sqlite?.close();
  sqlite = undefined;
});

function makeContext(db: ImportContext["sqlite"]): ImportContext {
  return {
    sqlite: db,
    importedAt: new Date().toISOString(),
    identity: {
      userSourceId: "u-1",
      businessSourceId: "b-1",
      accountSourceId: "acct-1",
      baseCurrency: "USD",
      timezone: "UTC",
    },
  };
}

const row = (db: Database.Database, id: string) =>
  db.prepare("SELECT * FROM recurring_expenses WHERE source_id = ?").get(id) as Record<string, any>;

/** A FreshBooks expense profile, in the shape of its expense_profile API object. */
const profile = {
  profileid: 3101,
  frequency: "m",
  start_date: "2025-01-13",
  next_issue_date: "2027-02-13",
  end_date: null,
  staffid: 1,
  vendor: "Recurring Expenses Inc.",
  categoryid: "4723650",
  clientid: 0,
  amount: { amount: "113.00", code: "CAD" },
  taxName1: "HST",
  taxPercent1: 13,
  taxAmount1: { amount: "13.00", code: "CAD" },
  notes: "Office internet",
};

describe("recurring expenses from FreshBooks", () => {
  it("are fetched from expense_profiles", () => {
    expect(freshBooksEndpoints.find((e) => e.id === "expenseProfiles")).toMatchObject({
      exportable: true,
      base: "accounting",
      path: "/expense_profiles/expense_profiles",
      collectionKey: "expense_profiles",
    });
    // Expenses also bring their profile along.
    expect(freshBooksEndpoints.find((e) => e.id === "expenses")?.includes).toContain(
      "expense_profile",
    );
  });

  it("import Paused, with FreshBooks' schedule and the expense to create", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    importDomainRecord(makeContext(sqlite), "expenseProfiles", profile);
    const r = row(sqlite, "3101");
    expect(r).toMatchObject({
      status: "paused",
      frequency: "m",
      next_date: "2027-02-13",
      start_date: "2025-01-13",
      staff_source_id: "1",
      vendor: "Recurring Expenses Inc.",
      category_source_id: "4723650",
      amount: "113.00",
      currency_code: "CAD",
      imported: 1,
    });
    expect(JSON.parse(r.template_json)).toMatchObject({
      amount: "113.00",
      taxInclusive: true,
      taxName1: "HST",
      taxAmount1: "13.00",
      clientSourceId: null,
      billable: false,
    });
  });

  it("never use the start date as the next date: an old profile would repeat FreshBooks' expenses", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    importDomainRecord(makeContext(sqlite), "expenseProfiles", {
      ...profile,
      next_issue_date: undefined,
    });
    expect(row(sqlite, "3101").next_date).toBeNull();
  });

  it("a re-import keeps the schedule of a template the owner set running", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    const ctx = makeContext(sqlite);
    importDomainRecord(ctx, "expenseProfiles", profile);
    sqlite
      .prepare(
        "UPDATE recurring_expenses SET status = 'active', next_date = '2027-03-13', occurrences = 2 WHERE source_id = '3101'",
      )
      .run();
    importDomainRecord(ctx, "expenseProfiles", { ...profile, vendor: "Renamed Inc." });
    expect(row(sqlite, "3101")).toMatchObject({
      status: "active",
      next_date: "2027-03-13",
      occurrences: 2,
      vendor: "Renamed Inc.",
    });
  });

  it("links expenses to their profile, and imports the profile they carry", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    importDomainRecord(makeContext(sqlite), "expenses", {
      expenseid: 9001,
      profileid: 3101,
      vendor: "Recurring Expenses Inc.",
      date: "2027-01-13",
      amount: { amount: "113.00", code: "CAD" },
      expense_profile: { ...profile, profileid: undefined },
    });
    const expense = sqlite
      .prepare("SELECT profile_source_id FROM expenses WHERE source_id = '9001'")
      .get() as { profile_source_id: string };
    expect(expense.profile_source_id).toBe("3101");
    expect(row(sqlite, "3101")).toMatchObject({ status: "paused", frequency: "m" });
  });
});

describe("a new expense from a recurring expense that was imported before", () => {
  /** The first import, then the owner's own changes, then an import with one more expense. */
  function reimport(
    mode: ImportMode,
    here: { status: string; nextDate: string },
    freshBooks: Record<string, unknown> = {},
  ) {
    const db = new Database(":memory:");
    sqlite = db;
    migrateDatabase(db);
    const ctx = makeContext(db);
    const run = (exportId: string, runMode: ImportMode, id: number, extra: object = {}) => {
      recordSourceExport(db, { id: exportId, createdAt: ctx.importedAt });
      const now = { ...profile, occurrences_to_date: 2, ...extra };
      const expense = {
        expenseid: id,
        profileid: 3101,
        vendor: now.vendor,
        date: "2027-01-13",
        amount: now.amount,
        expense_profile: now,
      };
      const options = { exportId, mode: runMode };
      expect(importRecordBatch(ctx, options, "expenses", [expense]).imported).toBe(1);
      importRecordBatch(ctx, options, "expenseProfiles", [now]);
    };
    run("run-1", "merge", 9001);
    db.prepare(
      `UPDATE recurring_expenses SET status = ?, next_date = ?, frequency = '3m', end_date = '2028-12-31',
        total_occurrences = 9, vendor = 'Edited Here', amount = '75.00', category_source_id = '7',
        template_json = '{"vendor":"Edited Here","amount":"75.00"}'`,
    ).run(here.status, here.nextDate);
    run("run-2", mode, 9002, {
      occurrences_to_date: 3,
      next_issue_date: "2027-03-13",
      ...freshBooks,
    });
    return row(db, "3101");
  }

  const edited = {
    frequency: "3m",
    end_date: "2028-12-31",
    total_occurrences: 9,
    vendor: "Edited Here",
    amount: "75.00",
    category_source_id: "7",
    template_json: '{"vendor":"Edited Here","amount":"75.00"}',
  };

  it("keeps what the owner changed, and moves a paused one past what FreshBooks made", () => {
    expect(reimport("merge", { status: "paused", nextDate: "2027-02-13" })).toMatchObject({
      ...edited,
      status: "paused",
      next_date: "2027-03-13",
      occurrences: 3,
    });
  });

  it("never moves a paused one back", () => {
    expect(reimport("merge", { status: "paused", nextDate: "2027-06-01" })).toMatchObject({
      ...edited,
      next_date: "2027-06-01",
    });
  });

  it("leaves one that runs here, or was stopped in FreshBooks, on its own schedule", () => {
    const own = { ...edited, next_date: "2027-02-13", occurrences: 2 };
    expect(reimport("merge", { status: "active", nextDate: "2027-02-13" })).toMatchObject(own);
    expect(
      reimport("merge", { status: "paused", nextDate: "2027-02-13" }, { vis_state: 1 }),
    ).toMatchObject(own);
  });

  it("counts the last one FreshBooks made, though there is no next date then", async () => {
    const t = createTestApp();
    try {
      await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
      const importExpense = (run: string, id: number, extra: object) => {
        recordSourceExport(t.sqlite, { id: run, createdAt: "2025-12-01T00:00:00.000Z" });
        const expense = {
          expenseid: id,
          vendor: profile.vendor,
          date: "2025-10-13",
          amount: profile.amount,
          expense_profile: { ...profile, categoryid: null, number_recurring: 3, ...extra },
        };
        const ctx = makeContext(t.sqlite);
        importRecordBatch(ctx, { exportId: run, mode: "merge" }, "expenses", [expense]);
      };
      importExpense("run-1", 9001, { occurrences_to_date: 2, next_issue_date: "2025-11-13" });
      importExpense("run-2", 9002, { occurrences_to_date: 3, next_issue_date: null });
      const template = () => t.db.select().from(recurringExpenses).get()!;
      expect(template()).toMatchObject({ occurrences: 3, nextDate: "2025-11-13" });

      // Turned on long after: all 3 are made, so nothing is created on its next date.
      const on = await t.request("PUT", "/api/expenses/recurring/3101", { status: "active" });
      expect(on.status, JSON.stringify(on.json)).toBe(200);
      const today = template().nextDate!;
      expect(runRecurringExpense({ db: t.db, sqlite: t.sqlite }, template(), { today })).toEqual(
        [],
      );
    } finally {
      t.close();
    }
  });

  it("is replaced by FreshBooks' copy with overwrite", () => {
    expect(reimport("refresh", { status: "paused", nextDate: "2027-06-01" })).toMatchObject({
      frequency: "m",
      end_date: null,
      total_occurrences: 0,
      next_date: "2027-03-13",
      occurrences: 3,
      vendor: "Recurring Expenses Inc.",
      amount: "113.00",
      category_source_id: "4723650",
    });
  });
});
