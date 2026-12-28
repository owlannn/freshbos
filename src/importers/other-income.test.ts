import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { migrateDatabase } from "../db/migrations";
import { importDomainRecord, otherIncomeCategoryLabel } from "./index";

let sqlite: Database.Database | undefined;
afterEach(() => {
  sqlite?.close();
  sqlite = undefined;
});

describe("importing other income", () => {
  it("normalizes records of the otherIncomes endpoint", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    const ctx = {
      sqlite,
      importedAt: "2026-01-01T00:00:00.000Z",
      identity: {
        userSourceId: "u-1",
        businessSourceId: "b-1",
        accountSourceId: "acct-1",
        baseCurrency: "EUR",
        timezone: "UTC",
      },
    };
    importDomainRecord(ctx, "otherIncomes", {
      incomeid: 1,
      id: 1,
      category_name: "Interest",
      amount: { amount: "3.50", code: "EUR" },
      date: "2026-01-02",
    });
    expect(
      sqlite
        .prepare("SELECT source_id, category_name, amount, currency_code FROM other_incomes")
        .all(),
    ).toEqual([
      { source_id: "1", category_name: "Interest", amount: "3.50", currency_code: "EUR" },
    ]);
  });

  it("shows FreshBooks' category keys as the labels its screens use (R5)", () => {
    expect(otherIncomeCategoryLabel("online_sales")).toBe("Online Sales");
    expect(otherIncomeCategoryLabel("in_person_sales")).toBe("In-Person Sales");
    expect(otherIncomeCategoryLabel("advertising")).toBe("Advertising & Affiliate Income");
    expect(otherIncomeCategoryLabel("rentals")).toBe("Rental Income");
    expect(otherIncomeCategoryLabel("gift_cards")).toBe("Gift Cards");
    expect(otherIncomeCategoryLabel("Interest")).toBe("Interest");
    expect(otherIncomeCategoryLabel("")).toBeNull();
  });

  it("fills compound flags from FreshBooks payload and string flags rather than current tax settings", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    const ctx = {
      sqlite,
      importedAt: "2026-02-10T00:00:00.000Z",
      identity: {
        userSourceId: "u-1",
        businessSourceId: "b-1",
        accountSourceId: "acct-1",
        baseCurrency: "CAD",
        timezone: "UTC",
      },
    };
    // Tax settings disagree on purpose (QST not compound, PST compound) to prove settings aren't used.
    importDomainRecord(ctx, "taxes", { id: 1, name: "GST", amount: "5", compound: false });
    importDomainRecord(ctx, "taxes", { id: 2, name: "QST", amount: "9.975", compound: false });
    importDomainRecord(ctx, "taxes", { id: 3, name: "PST", amount: "10", compound: true });

    // Money-object tax amounts whose math proves QST compounded on GST ($100 + $5 + $10.47 = $115.47).
    importDomainRecord(ctx, "otherIncome", {
      incomeid: 7001,
      source: "Marketplace",
      category_name: "other",
      date: "2026-01-15",
      amount: { amount: "115.47", code: "CAD" },
      taxes: [
        { name: "GST", percent: "5", amount: { amount: "5.00", code: "CAD" } },
        { name: "QST", percent: "9.975", amount: { amount: "10.47", code: "CAD" } },
      ],
    });
    // String "false" / "0" flags stay non-compound even when PST is marked compound in Settings.
    importDomainRecord(ctx, "otherIncome", {
      incomeid: 7002,
      source: "Direct",
      category_name: "other",
      date: "2026-01-16",
      amount: { amount: "115.00", code: "CAD" },
      taxes: [
        { name: "GST", percent: "5", amount: "5.00", compound: "false" },
        { name: "PST", percent: "10", amount: "10.00", compound: "0" },
      ],
    });
    // Parent compounded_tax: "false" on two taxes keeps both non-compound.
    importDomainRecord(ctx, "otherIncome", {
      incomeid: 7003,
      source: "Direct",
      category_name: "other",
      date: "2026-01-17",
      amount: { amount: "115.00", code: "CAD" },
      compounded_tax: "false",
      taxes: [
        { name: "GST", amount: "5.00" },
        { name: "PST", amount: "10.00" },
      ],
    });

    const flagsOf = (id: string) => {
      const row = sqlite!
        .prepare("SELECT taxes_json FROM other_incomes WHERE source_id = ?")
        .get(id) as { taxes_json: string };
      return (JSON.parse(row.taxes_json) as Array<{ compound?: boolean }>).map((t) => t.compound);
    };
    expect(flagsOf("7001")).toEqual([false, true]);
    expect(flagsOf("7002")).toEqual([false, false]);
    expect(flagsOf("7003")).toEqual([false, false]);

    importDomainRecord(ctx, "otherIncomes", {
      incomeid: 7004,
      date: "2026-01-18",
      amount: "0.231",
      currency_code: "KWD",
      taxes: [
        { name: "GST", percent: "5", amount: "0.010" },
        { name: "PST", percent: "10", amount: "0.021" },
      ],
    });
    expect(flagsOf("7004")).toEqual([false, true]);
    expect(
      sqlite.prepare("SELECT currency_code FROM other_incomes WHERE source_id = '7004'").get(),
    ).toEqual({ currency_code: "KWD" });
  });
});
