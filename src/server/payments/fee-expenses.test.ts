import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  appEvents,
  bankConnections,
  bankTransactions,
  expenseCategories,
  expenses,
  onlinePaymentOrders,
} from "../../db/schema";
import { runReport } from "../repositories/reports";
import {
  matchBankTransaction,
  setCleared,
  startReconciliation,
} from "../services/reconciliation-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { FEE_EXPENSE_BATCH, recordFeeExpenses, runFeeExpensesStep } from "./fee-expenses";
import { applyStripeBalanceTransaction } from "./stripe-fees";

let t: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
});
afterEach(() => {
  t.close();
  vi.restoreAllMocks();
});

const save = async (section: string, body: unknown) => {
  const r = await t.request("PUT", `/api/settings/${section}`, body);
  expect(r.status).toBe(200);
};
const switchOn = (from: string) => save("payment-options", { feeExpensesFrom: from });

function order(
  sourceId: string,
  date: string,
  fee: string | null,
  over: { gateway?: string } = {},
) {
  t.db
    .insert(onlinePaymentOrders)
    .values({
      sourceId,
      paymentSourceId: `pay-${sourceId}`,
      gateway: over.gateway ?? "Stripe",
      chargeId: `pi_${sourceId}`,
      transactionDate: date,
      status: "paid",
      amount: "100.00",
      feeAmount: fee,
      currencyCode: TEST_BUSINESS.currency,
      rawJson: { payment_intent: `pi_${sourceId}` },
    })
    .run();
}
const fees = () =>
  t.db
    .select()
    .from(expenses)
    .orderBy(expenses.id)
    .all()
    .map((e) => [e.vendor, e.date?.slice(0, 10), e.amount]);

describe("processing fees as expenses", () => {
  it("is off until it is switched on, then records fees from that date once", async () => {
    order("stripe-1", "2026-03-01", "3.20");
    order("stripe-2", "2026-04-01", "2.10");
    order("paypal-3", "2026-04-02", "3.98", { gateway: "PayPal" });
    order("stripe-4", "2026-04-03", "0.00");
    order("stripe-5", "2026-04-04", null);
    order("12345", "2026-04-05", "9.99"); // imported from FreshBooks
    expect(recordFeeExpenses(t.db)).toBe(0);

    await switchOn("2026-04-01");
    const expected = [
      ["Stripe", "2026-04-01", "2.10"],
      ["PayPal", "2026-04-02", "3.98"],
    ];
    expect(fees()).toEqual(expected);
    expect(recordFeeExpenses(t.db)).toBe(0);
    expect(fees()).toEqual(expected);
    const pl = runReport(t.db, "profit-loss", {
      currency: TEST_BUSINESS.currency,
      start: "2026-01-01",
      end: "2026-12-31",
      asOf: "2026-12-31",
      method: "accrual",
    });
    expect(pl.rows.find((r) => r.label.startsWith("Bank Fees"))?.cells).toContain(6.08);
  });

  it("records the fee when Stripe reports it later", async () => {
    await switchOn("2026-04-01");
    order("stripe-1", "2026-04-04", null);
    expect(recordFeeExpenses(t.db)).toBe(0);
    applyStripeBalanceTransaction(t.db, "pi_stripe-1", {
      id: "txn_1",
      currency: TEST_BUSINESS.currency,
      amount: 10000,
      fee: 320,
      net: 9680,
      exchangeRate: null,
    });
    expect(recordFeeExpenses(t.db, t.services.recordEvent)).toBe(1);
    expect(fees()).toEqual([["Stripe", "2026-04-04", "3.20"]]);
    // In the audit log, like other automatic changes.
    expect(
      t.db
        .select()
        .from(appEvents)
        .all()
        .some((e) => e.type.endsWith("expenses.create")),
    ).toBe(true);
  });

  it("doesn't bring back an expense that was deleted", async () => {
    order("stripe-1", "2026-04-01", "3.20");
    await switchOn("2026-04-01");
    const [fee] = t.db.select().from(expenses).all();
    expect((await t.request("DELETE", `/api/expenses/${fee!.sourceId}`)).status).toBe(200);
    expect(recordFeeExpenses(t.db)).toBe(0);
  });

  it("uses the business's own category for fees", async () => {
    const r = await t.request("POST", "/api/resources/expenseCategories", {
      category: "Merchant Account Fees",
    });
    order("stripe-1", "2026-04-01", "3.20");
    await switchOn("2026-04-01");
    const [fee] = t.db.select().from(expenses).all();
    expect(fee!.categorySourceId).toBe(r.json.data.sourceId);
  });

  it("adds Bank Fees when the business has no category for them", async () => {
    t.db.delete(expenseCategories).where(eq(expenseCategories.category, "Bank Fees")).run();
    order("stripe-1", "2026-04-01", "3.20");
    await switchOn("2026-04-01");
    const [fee] = t.db.select().from(expenses).all();
    const [category] = t.db
      .select()
      .from(expenseCategories)
      .where(eq(expenseCategories.sourceId, fee!.categorySourceId!))
      .all();
    expect(category!.category).toBe("Bank Fees");
  });

  it("uses a hidden Bank Fees category rather than failing on its name", async () => {
    t.db
      .update(expenseCategories)
      .set({ visibilityState: 2 })
      .where(eq(expenseCategories.category, "Bank Fees"))
      .run();
    order("stripe-1", "2026-04-01", "3.20");
    await switchOn("2026-04-01");
    expect(fees()).toEqual([["Stripe", "2026-04-01", "3.20"]]);
  });

  it("records a long history in batches, the rest in the alarm", async () => {
    for (let i = 0; i < FEE_EXPENSE_BATCH + 5; i++) order(`stripe-${i}`, "2026-04-01", "1.00");
    const alarms: number[] = [];
    t.services.scheduleAlarm = async (at: number) => void alarms.push(at);
    await switchOn("2026-04-01");
    expect(fees()).toHaveLength(FEE_EXPENSE_BATCH);
    expect(alarms.length).toBeGreaterThan(0);
    expect(runFeeExpensesStep(t.db)).toBeNull();
    expect(fees()).toHaveLength(FEE_EXPENSE_BATCH + 5);
  });

  it("stops when it is switched off, and keeps what it recorded", async () => {
    order("stripe-1", "2026-04-01", "3.20");
    await switchOn("2026-04-01");
    await switchOn("");
    order("stripe-2", "2026-04-02", "2.10");
    expect(recordFeeExpenses(t.db)).toBe(0);
    expect(fees()).toHaveLength(1);
  });

  it("leaves the payment alone and tries again when an expense can't be recorded", async () => {
    await switchOn("2026-04-01");
    order("stripe-1", "2026-04-01", "3.20");
    t.sqlite.exec("ALTER TABLE expenses RENAME TO expenses_away");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(recordFeeExpenses(t.db)).toBe(0);
    expect(error).toHaveBeenCalled();
    t.sqlite.exec("ALTER TABLE expenses_away RENAME TO expenses");
    expect(recordFeeExpenses(t.db)).toBe(1);
  });

  it("records the others when one fee can't be recorded", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    order("stripe-1", "2026-04-31", "3.20"); // a date that doesn't exist
    order("stripe-2", "2026-04-02", "2.10");
    await switchOn("2026-04-01");
    expect(fees()).toEqual([["Stripe", "2026-04-02", "2.10"]]);
  });

  it("marks a fee that rounds to zero once, so it doesn't hold back the rest", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    for (let i = 0; i < FEE_EXPENSE_BATCH; i++) order(`stripe-z${i}`, "2026-04-01", "0.001");
    order("stripe-1", "2026-04-02", "2.10");
    const alarms: number[] = [];
    t.services.scheduleAlarm = async (at: number) => void alarms.push(at);
    await switchOn("2026-04-01");
    expect(fees()).toEqual([]);
    // A full batch of them: the alarm goes on to the next.
    expect(alarms.length).toBeGreaterThan(0);
    expect(runFeeExpensesStep(t.db)).toBeNull();
    expect(fees()).toEqual([["Stripe", "2026-04-02", "2.10"]]);
    expect(recordFeeExpenses(t.db)).toBe(0);
    const skipped = t.db
      .select()
      .from(onlinePaymentOrders)
      .all()
      .filter((o) => (o.rawJson as Record<string, unknown>).fee_expense_skipped);
    expect(skipped).toHaveLength(FEE_EXPENSE_BATCH);
    expect(error).not.toHaveBeenCalled();
  });

  it("splits the fee of one charge for two invoices, in the payment's currency", async () => {
    await switchOn("2026-04-01");
    order("stripe-1", "2026-04-04", null);
    order("stripe-2", "2026-04-04", null);
    t.db.update(onlinePaymentOrders).set({ chargeId: "pi_both", currencyCode: "EUR" }).run();
    // Settled in USD: $6.60 of fees at 1.1 is 6.00 EUR.
    applyStripeBalanceTransaction(t.db, "pi_both", {
      id: "txn_1",
      currency: "USD",
      amount: 22000,
      fee: 660,
      net: 21340,
      exchangeRate: 1.1,
    });
    expect(recordFeeExpenses(t.db)).toBe(2);
    expect(
      t.db
        .select()
        .from(expenses)
        .all()
        .map((e) => [e.amount, e.currencyCode]),
    ).toEqual([
      ["3.00", "EUR"],
      ["3.00", "EUR"],
    ]);
  });

  it("waits while the books are locked past today", async () => {
    await save("accounting", { financialLockDate: "2099-12-31" });
    order("stripe-1", "2026-04-29", "3.20");
    await switchOn("2026-04-01");
    expect(fees()).toEqual([]);
    await save("accounting", { financialLockDate: "" });
    expect(fees()).toEqual([["Stripe", "2026-04-29", "3.20"]]);
  });

  it("records a fee that arrives after its period was locked on the first open day", async () => {
    await save("accounting", { financialLockDate: "2026-04-30" });
    order("stripe-1", "2026-04-29", "3.20");
    await switchOn("2026-04-01");
    expect(fees()).toEqual([["Stripe", "2026-05-01", "3.20"]]);
  });

  it("refuses a date that doesn't exist", async () => {
    const r = await t.request("PUT", "/api/settings/payment-options", {
      feeExpensesFrom: "2026-02-30",
    });
    expect(r.status).toBe(400);
  });

  it("skips fractional fee splits in closed months or finished reconciliations and keeps recording newer fees", async () => {
    // A converted split passes through both fee repairs.
    const stripe_fee = {
      status: "converted",
      currency: "CAD",
      fee: 19,
      net: 881,
      exchange_rate: 0.9,
    };
    const closedExp = (
      await t.request("POST", "/api/expenses", {
        vendor: "Stripe",
        date: "2026-01-12",
        amount: "11",
        currencyCode: "JPY",
      })
    ).json.data as { sourceId: string };
    t.sqlite
      .prepare("UPDATE expenses SET amount = '10.40' WHERE source_id = ?")
      .run(closedExp.sourceId);
    t.db
      .insert(onlinePaymentOrders)
      .values([
        {
          sourceId: "stripe-pi_lck-1",
          gateway: "Stripe",
          chargeId: "pi_lck",
          transactionDate: "2026-01-12",
          status: "paid",
          amount: "600.00",
          feeAmount: "10.40",
          netAmount: "589.60",
          currencyCode: "JPY",
          rawJson: { fee_expense_source_id: closedExp.sourceId, stripe_fee },
        },
        {
          sourceId: "stripe-pi_lck-2",
          gateway: "Stripe",
          chargeId: "pi_lck",
          transactionDate: "2026-01-12",
          status: "paid",
          amount: "400.00",
          feeAmount: "10.60",
          netAmount: "389.40",
          currencyCode: "JPY",
          rawJson: { stripe_fee },
        },
      ])
      .run();

    await save("accounting", { financialLockDate: "2026-01-31" });
    const janBefore = runReport(t.db, "profit-loss", {
      start: "2026-01-01",
      end: "2026-01-31",
      currency: "JPY",
      method: "accrual",
    }).summaryCards?.find((c) => c.label === "Total Expenses")?.value;

    // Reconciled open-month fractional JPY fee split
    const recExp = (
      await t.request("POST", "/api/expenses", {
        vendor: "Stripe",
        date: "2026-02-05",
        amount: "11",
        currencyCode: "JPY",
      })
    ).json.data as { sourceId: string };
    t.sqlite
      .prepare("UPDATE expenses SET amount = '10.50' WHERE source_id = ?")
      .run(recExp.sourceId);
    t.db
      .insert(bankConnections)
      .values({
        sourceId: "conn-fee-1",
        institutionName: "Bank",
        accountName: "JPY Checking",
        accountType: "checking",
        currencyCode: "JPY",
        status: "connected",
        rawJson: {},
      })
      .run();
    t.db
      .insert(bankTransactions)
      .values({
        sourceId: "tx-fee-1",
        bankConnectionSourceId: "conn-fee-1",
        date: "2026-02-05",
        amount: "10.50",
        currencyCode: "JPY",
        description: "Stripe fee",
        status: "unmatched",
        rawJson: {},
      })
      .run();
    matchBankTransaction(t.db, "tx-fee-1", { type: "expense", sourceId: recExp.sourceId });
    const rec = startReconciliation(
      t.db,
      {
        bankConnectionSourceId: "conn-fee-1",
        statementStartDate: "2026-02-01",
        statementEndDate: "2026-02-28",
        openingBalance: "100",
        endingBalance: "90",
      },
      null,
    );
    setCleared(t.db, rec.reconciliation.sourceId, ["tx-fee-1"], true);
    t.sqlite
      .prepare(
        "UPDATE bank_reconciliations SET status = 'completed', completed_at = '2026-03-01T00:00:00Z' WHERE source_id = ?",
      )
      .run(rec.reconciliation.sourceId);

    // Unlocked open-month fractional JPY fee split (should still be repaired)
    const openExp = (
      await t.request("POST", "/api/expenses", {
        vendor: "Stripe",
        date: "2026-02-08",
        amount: "11",
        currencyCode: "JPY",
      })
    ).json.data as { sourceId: string };
    t.sqlite
      .prepare("UPDATE expenses SET amount = '10.40' WHERE source_id = ?")
      .run(openExp.sourceId);

    t.db
      .insert(onlinePaymentOrders)
      .values([
        {
          sourceId: "stripe-pi_rec-1",
          gateway: "Stripe",
          chargeId: "pi_rec",
          transactionDate: "2026-02-05",
          status: "paid",
          amount: "500.00",
          feeAmount: "10.50",
          netAmount: "489.50",
          currencyCode: "JPY",
          rawJson: { fee_expense_source_id: recExp.sourceId },
        },
        {
          sourceId: "stripe-pi_rec-2",
          gateway: "Stripe",
          chargeId: "pi_rec",
          transactionDate: "2026-02-05",
          status: "paid",
          amount: "500.00",
          feeAmount: "10.50",
          netAmount: "489.50",
          currencyCode: "JPY",
          rawJson: {},
        },
        {
          sourceId: "stripe-pi_open-1",
          gateway: "Stripe",
          chargeId: "pi_open",
          transactionDate: "2026-02-08",
          status: "paid",
          amount: "600.00",
          feeAmount: "10.40",
          netAmount: "589.60",
          currencyCode: "JPY",
          rawJson: { fee_expense_source_id: openExp.sourceId },
        },
        {
          sourceId: "stripe-pi_open-2",
          gateway: "Stripe",
          chargeId: "pi_open",
          transactionDate: "2026-02-08",
          status: "paid",
          amount: "400.00",
          feeAmount: "10.60",
          netAmount: "389.40",
          currencyCode: "JPY",
          rawJson: {},
        },
        {
          sourceId: "stripe-pi_feb_ok",
          gateway: "Stripe",
          chargeId: "pi_feb_ok",
          transactionDate: "2026-02-10",
          status: "paid",
          amount: "100.00",
          feeAmount: "3.20",
          netAmount: "96.80",
          currencyCode: "USD",
          rawJson: {},
        },
      ])
      .run();

    await switchOn("2026-01-01");

    // 1. Closed January stays untouched.
    const janAfter = runReport(t.db, "profit-loss", {
      start: "2026-01-01",
      end: "2026-01-31",
      currency: "JPY",
      method: "accrual",
    }).summaryCards?.find((c) => c.label === "Total Expenses")?.value;
    expect(janAfter).toBe(janBefore);
    expect(
      t.db
        .select()
        .from(onlinePaymentOrders)
        .where(eq(onlinePaymentOrders.sourceId, "stripe-pi_lck-1"))
        .get()?.feeAmount,
    ).toBe("10.40");

    // 2. Reconciled split stays in sync (order and expense both 10.50).
    expect(
      t.db
        .select()
        .from(onlinePaymentOrders)
        .where(eq(onlinePaymentOrders.sourceId, "stripe-pi_rec-1"))
        .get()?.feeAmount,
    ).toBe("10.50");
    expect(
      t.db.select().from(expenses).where(eq(expenses.sourceId, recExp.sourceId)).get()?.amount,
    ).toBe("10.50");

    // 3. Unlocked open-period split is still repaired (600/1000 of 21 -> 13 and 8).
    expect(
      t.db
        .select()
        .from(onlinePaymentOrders)
        .where(eq(onlinePaymentOrders.sourceId, "stripe-pi_open-1"))
        .get()?.feeAmount,
    ).toBe("13.00");
    expect(
      t.db.select().from(expenses).where(eq(expenses.sourceId, openExp.sourceId)).get()?.amount,
    ).toBe("13.00");

    // 4. Newer open-period fee expense is still recorded.
    const febOrder = t.db
      .select()
      .from(onlinePaymentOrders)
      .where(eq(onlinePaymentOrders.sourceId, "stripe-pi_feb_ok"))
      .get();
    expect((febOrder?.rawJson as Record<string, unknown>)?.fee_expense_source_id).toBeTruthy();
  });
});

describe("how many fee expenses saving adds (#785)", () => {
  const preview = (from: string) =>
    t.request("GET", `/api/settings/payment-options/fee-expenses-preview?from=${from}`);

  it("counts the payments switching it on would record, and records that many", async () => {
    order("stripe-1", "2026-03-01", "3.20");
    order("stripe-2", "2026-04-01", "2.10");
    order("paypal-3", "2026-04-02", "3.98", { gateway: "PayPal" });
    order("stripe-4", "2026-04-03", "0.00");
    order("stripe-5", "2026-04-04", null);
    order("stripe-6", "2026-04-05", "0.001"); // rounds to zero
    order("12345", "2026-04-05", "9.99"); // imported from FreshBooks
    const r = await preview("2026-04-01");
    expect(r.status).toBe(200);
    expect(r.json.data).toEqual({ from: "2026-04-01", count: 2 });
    expect((await preview("2026-03-01")).json.data.count).toBe(3);
    await switchOn("2026-04-01");
    expect(fees()).toHaveLength(2);
    // Those now have their expense.
    expect((await preview("2026-03-01")).json.data.count).toBe(1);
  });

  it("refuses a date that isn't one", async () => {
    expect((await preview("2026-02-30")).status).toBe(400);
    expect((await preview("")).status).toBe(400);
  });

  it("is for owners and admins", async () => {
    const { checkApiEndpointPermission } = await import("../../shared/api-permissions");
    const { resolveMemberPermissions } = await import("../services/auth-service");
    const path = "/api/settings/payment-options/fee-expenses-preview";
    const allowed = (role: "owner" | "admin" | "manager" | "employee" | "contractor") =>
      checkApiEndpointPermission("GET", path, {
        ...resolveMemberPermissions(role, undefined),
        role,
      }).allowed;
    expect(allowed("owner")).toBe(true);
    expect(allowed("admin")).toBe(true);
    for (const role of ["manager", "employee", "contractor"] as const)
      expect(allowed(role), role).toBe(false);
  });
});
