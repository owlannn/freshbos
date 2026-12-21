/**
 * Creating expenses (#315, reported by tommyent): the same input gives the same expense on every
 * path, and the reports group it the same way.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { expenseTaxesOnSubtotal, splitExpenseTotal } from "../../shared/expense-tax";
import { getBusinessProfile, writeSettingsSection } from "../settings-store";
import { createTestApp } from "../test-utils";
import { runReport } from "./reports";
import { createTypedResource, updateTypedResource } from "./resources";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

function setup() {
  t = createTestApp();
  t.db
    .insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "CAD", rawJson: {} })
    .run();
  return t.db;
}
const any = (v: unknown) => v as Record<string, any>;

describe("expense creation (#315)", () => {
  it("rounds pre-tax expense rates as the form does on create and edit", () => {
    const db = setup();
    const fields = { taxInclusive: false, taxName1: "Sales Tax", taxPercent1: "1.005" };
    const created = any(
      createTypedResource(db, "expenses", { ...fields, vendor: "Paper Co", amount: "100.00" }),
    );
    const edited = any(
      updateTypedResource(db, "expenses", created.sourceId, { ...fields, amount: "300.00" }),
    );
    for (const [expense, subtotal, tax, total] of [
      [created, "100.00", "1.01", "101.01"],
      [edited, "300.00", "3.02", "303.02"],
    ] as const) {
      const form = expenseTaxesOnSubtotal(subtotal, [
        { name: fields.taxName1, percent: fields.taxPercent1 },
      ]);
      expect(form[0].amount).toBe(tax);
      expect(expense.taxes[0].taxAmount ?? expense.taxes[0].amount).toBe(form[0].amount);
      expect(expense.amount).toBe(total);
    }
  });

  it("splits a tax-included compound total the same in the form and the API", () => {
    const db = setup();
    createTypedResource(db, "taxes", { name: "GST", amount: "5" });
    createTypedResource(db, "taxes", { name: "QST", amount: "9.975", compound: true });
    const category = any(createTypedResource(db, "expenseCategories", { category: "Supplies" }));
    const api = any(
      createTypedResource(db, "expenses", {
        vendor: "Paper Co",
        categorySourceId: category.sourceId,
        amount: "115.49",
        taxInclusive: true,
        taxName1: "GST",
        taxPercent1: "5",
        taxName2: "QST",
        taxPercent2: "9.975",
      }),
    );
    const form = splitExpenseTotal(
      "115.49",
      [
        { name: "GST", percent: 5 },
        { name: "QST", percent: 9.975 },
      ],
      (n) => n === "QST",
    );
    expect(api.subtotalAmount).toBe(form.subtotal);
    expect(api.taxes.map((x: any) => Number(x.taxAmount ?? x.amount).toFixed(2))).toEqual(
      form.taxes.map((x) => x.amount),
    );
  });

  it("shows a blank category and one named Uncategorized Expenses as one P&L row", () => {
    const db = setup();
    const named = any(
      createTypedResource(db, "expenseCategories", { category: "Uncategorized Expenses" }),
    );
    createTypedResource(db, "expenses", {
      vendor: "Paper Co",
      categorySourceId: named.sourceId,
      amount: "100.00",
      date: "2026-11-05",
    });
    // A quick expense with no category.
    db.insert(schema.expenses)
      .values({
        sourceId: "exp-blank",
        vendor: "Coffee Co",
        categorySourceId: null,
        amount: "21.00",
        currencyCode: "CAD",
        date: "2026-11-06",
        rawJson: {},
      })
      .run();
    const report = runReport(db, "profit-loss", {
      currency: "CAD",
      start: "2026-11-01",
      end: "2026-11-30",
    });
    const rows = report.rows.filter((r) => /^Uncategori[sz]ed Expenses$/i.test(r.label));
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].cells.at(-1))).toBe(121);
  });

  it("gives both expense forms the business's tax entry default", () => {
    const db = setup();
    expect(getBusinessProfile(db).expenseAmountsIncludeTax).toBe(true);
    writeSettingsSection(db, "finance", { expenseAmountsIncludeTax: false });
    expect(getBusinessProfile(db).expenseAmountsIncludeTax).toBe(false);
  });
});
