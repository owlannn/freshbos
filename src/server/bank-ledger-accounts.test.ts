/**
 * Bank accounts and credit cards with a ledger account of their own (Accounting → Bank
 * Reconciliation → Posts To): each matched bank transaction moves from Cash to the account, so the
 * books show a balance per bank account and card.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { eq } from "drizzle-orm";
import {
  bankConnections,
  bankTransactions,
  expenses,
  journalEntryDetails,
  periodCloses,
} from "../db/schema";
import { runReport } from "./repositories/reports";
import { createTestApp, TEST_OWNER } from "./test-utils";

let app: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: {
      name: "Acme Inc.",
      country: "US",
      currency: "USD",
      timezone: "America/New_York",
      locale: "en-US",
    },
    owner: TEST_OWNER,
  });
});
afterEach(() => app.close());

async function api(method: string, path: string, body?: unknown) {
  const r = await app.request(method, `/api/${path}`, body);
  if (r.status < 200 || r.status >= 300)
    throw Object.assign(new Error(String(r.json.error)), { status: r.status });
  return r.json.data;
}
const add = (kind: string, body: unknown) => api("POST", `resources/${kind}`, body);
const lock = (date: string | null) =>
  api("PUT", "settings/accounting", { financialLockDate: date ?? "" });

const bankAccount = async (accountName: string, accountType = "checking", accountMask = "1111") =>
  (
    await add("bankConnections", {
      institutionName: "Example Bank",
      accountName,
      accountType,
      accountMask,
      // Posting to Cash, as one added before #832 does: the tests below give it its account.
      accountSourceId: null,
    })
  ).sourceId as string;
/** A bank line. Positive: money out (a withdrawal or card charge). Negative: money in. */
const line = async (bankConnectionSourceId: string, date: string, amount: number) =>
  (await add("bankTransactions", { bankConnectionSourceId, date, amount, merchant: "Line" }))
    .sourceId as string;
const match = (tx: string, type: string, sourceId?: string) =>
  api("POST", `banking/transactions/${tx}/match`, { type, sourceId });
const matchSeveral = (tx: string, records: Array<{ type: string; sourceId: string }>) =>
  api("POST", `banking/transactions/${tx}/match-several`, { records });
const ownAccount = (connection: string) =>
  api("POST", `banking/connections/${connection}/ledger-account`);
const expense = async (date: string, amount: number) =>
  (await add("expenses", { vendor: "Example Supplies", date, amount: String(amount) }))
    .sourceId as string;
const otherIncome = async (date: string, amount: number) =>
  (await add("otherIncome", { source: "Example", category: "Other", date, amount: String(amount) }))
    .sourceId as string;

const report = (kind: string, start = "2026-01-01", end = "2026-12-31") =>
  runReport(app.db, kind, { currency: "USD", start, end, asOf: end, method: "accrual" });

/** The trial balance as { account: debits less credits }, accounts at zero left out. */
function balances(asOf = "2026-12-31") {
  const out: Record<string, number> = {};
  for (const r of report("trial-balance", "2026-01-01", asOf).rows) {
    if (r.kind !== "line") continue;
    const amount = Number(r.cells[1]) - Number(r.cells[2]);
    if (amount !== 0) out[r.label] = Math.round(amount * 100) / 100;
  }
  return out;
}
/** [in, out, net] of the Cash Flow report. */
const cashFlow = (end?: string) =>
  report("cash-flow", "2026-01-01", end)
    .rows.find((r) => r.kind === "total")!
    .cells.slice(0, 3);
const statusOf = (p: Promise<unknown>) =>
  p.then(
    () => 200,
    (e: { status: number }) => e.status,
  );

const CHECKING = "Cash (1000) — Checking (1111) (1000-1)";
const CARD = "Cards Payable (2100) — Card (2222) (2100-1)";
const COST = "Operating Expenses (6000) — Uncategorized Expenses";

describe("balances per bank account and card", () => {
  it("posts each part of a payment on its bank date, once, and respects the first line's lock", async () => {
    const checking = await bankAccount("Checking");
    await ownAccount(checking);
    const client = await add("clients", { organization: "Tamarack Press" });
    const invoice = await add("invoices", {
      clientSourceId: client.sourceId,
      createDate: "2026-03-01",
      status: "sent",
      lines: [{ name: "Print", qty: 1, unitCost: 120 }],
    });
    const pay = await add("payments", {
      invoiceSourceId: invoice.sourceId,
      amount: "100.00",
      date: "2026-03-10",
    });
    const a = await line(checking, "2026-03-31", -99.99);
    const b = await line(checking, "2026-04-01", -0.01);
    const group = () =>
      api("POST", `banking/transactions/${b}/match-several`, {
        additionalTransactionIds: [a],
        records: [{ type: "payment", sourceId: pay.sourceId }],
      });
    await lock("2026-03-31");
    expect(await statusOf(group())).toBe(409);
    expect(balances()[CHECKING]).toBeUndefined();
    await lock(null);
    await group();
    expect(balances("2026-03-31")[CHECKING]).toBe(99.99);
    expect(balances()[CHECKING]).toBe(100);
    expect(balances()["Cash (1000)"]).toBeUndefined();
    expect(report("balance-sheet").rows.find((r) => r.label.includes("Checking"))?.cells[0]).toBe(
      100,
    );
    const gl = report("general-ledger").rows;
    const end = gl.findIndex((r) => r.kind === "subtotal" && r.label.includes("Checking"));
    expect(gl.slice(end - 2, end + 1).map((r) => r.cells.slice(1))).toEqual([
      [99.99, "", 99.99],
      [0.01, "", 100],
      [100, 0, 100],
    ]);
    await lock("2026-03-31");
    expect(await statusOf(api("POST", `banking/transactions/${b}/unmatch`))).toBe(409);
    await lock(null);
    const next = await add("clients", { organization: "Spruce Studio" });
    await api("PUT", `resources/invoices/${invoice.sourceId}`, { clientSourceId: next.sourceId });
    await api("POST", `clients/${client.sourceId}/merge`, { duplicateSourceId: next.sourceId });
    expect(await statusOf(api("DELETE", `resources/invoices/${invoice.sourceId}`))).toBe(409);
    expect(balances()[CHECKING]).toBe(100);
    const path = `resources/payments/${pay.sourceId}`;
    await api("PUT", path, { amount: "90.00" });
    expect(balances()[CHECKING]).toBeUndefined();
    await api("PUT", path, { amount: "100.00" });
    await group();
    await api("DELETE", path);
    expect(balances()[CHECKING]).toBeUndefined();
    await match(b, "transfer");
    await api("POST", path + "/actions/undelete", {});
    expect((await api("GET", `resources/bankTransactions/${a}`)).status).toBe("unmatched");
    expect(balances()[CHECKING]).toBe(0.01);
  });

  it("checks both balances when a bank account changes currency", async () => {
    const id = await bankAccount("Checking");
    const edit = (body: unknown) => api("PUT", `resources/bankConnections/${id}`, body);
    await edit({ balance: "75.50" });
    expect(await statusOf(edit({ currencyCode: "JPY" }))).toBe(400);
    await edit({ balance: "75.00", openingBalance: "2.50", openingBalanceDate: "2026-01-01" });
    expect(await statusOf(edit({ currencyCode: "JPY" }))).toBe(400);
    expect(await edit({ currencyCode: "JPY", openingBalance: "2" })).toMatchObject({
      balance: "75.00",
      currencyCode: "JPY",
    });
    expect(await edit({ currencyCode: "KWD" })).toMatchObject({
      balance: "75.000",
      currencyCode: "KWD",
    });
  });

  it("keeps an edited match for review instead of booking the same charge again on sync", async () => {
    const bank = await bankAccount("Checking");
    const tx = await line(bank, "2026-02-01", 50);
    const exp = await expense("2026-02-01", 50);
    await match(tx, "expense", exp);
    await api("PUT", `expenses/${exp}`, { amount: "30.00" });
    const second = await line(bank, "2026-02-02", 80);
    await match(second, "expense", await expense("2026-02-02", 80));
    await api("PUT", `resources/bankTransactions/${second}`, { amount: "95.00" });
    await api("POST", `banking/connections/${bank}/sync`);
    expect(app.db.select().from(expenses).all()).toHaveLength(2);
    for (const id of [tx, second])
      expect((await api("GET", `resources/bankTransactions/${id}`)).status).toBe("unmatched");
  });

  it("doesn't book retained expenses again after Unmatch", async () => {
    const bank = await bankAccount("Checking");
    await api("POST", "banking/import-statement", {
      bankConnectionSourceId: bank,
      filename: "statement.csv",
      content: "Date,Description,Amount\n2026-02-01,Juniper Paper,-50.00",
    });
    const [charge] = app.db.select().from(bankTransactions).all();
    expect(charge!.matchedExpenseSourceId).toBeTruthy();
    const split = await line(bank, "2026-02-02", 70);
    await matchSeveral(split, [
      { type: "expense", sourceId: await expense("2026-02-02", 30) },
      { type: "expense", sourceId: await expense("2026-02-02", 40) },
    ]);
    for (const id of [charge!.sourceId, split])
      await api("POST", `banking/transactions/${id}/unmatch`);
    const preview = await api("POST", "apps/expense-categorizer/run", { dryRun: true });
    expect.soft(preview.createdExpensesCount).toBe(0);
    await api("POST", `banking/connections/${bank}/sync`);
    expect(app.db.select().from(expenses).all()).toHaveLength(3);
    for (const tx of app.db.select().from(bankTransactions).all())
      expect(tx).toMatchObject({ status: "unmatched", matchedExpenseSourceId: null });
    await match(charge!.sourceId, "expense", charge!.matchedExpenseSourceId!);
  });

  it("keeps the match of an imported expense when its currency is only filled in", async () => {
    const tx = await line(await bankAccount("Checking"), "2026-02-01", 50);
    const exp = await expense("2026-02-01", 50);
    await match(tx, "expense", exp);
    app.db.update(expenses).set({ currencyCode: null }).run();
    const matched = async () =>
      (await api("GET", `resources/bankTransactions/${tx}`)).matchedExpenseSourceId;
    await api("PUT", `resources/expenses/${exp}`, { currencyCode: "USD", notes: "Paper" });
    expect(await matched()).toBe(exp);
    await api("PUT", `resources/expenses/${exp}`, { currencyCode: "EUR" });
    expect(await matched()).toBeNull();
  });

  it("posts as before until the bank account has an account of its own", async () => {
    const checking = await bankAccount("Checking");
    await match(await line(checking, "2026-03-04", 40), "expense", await expense("2026-03-02", 40));
    expect(balances()).toEqual({ "Cash (1000)": -40, [COST]: 40 });
    await ownAccount(checking);
    expect(balances()).toEqual({ [CHECKING]: -40, [COST]: 40 });
    await api("PUT", `resources/bankConnections/${checking}`, { accountSourceId: null });
    expect(balances()).toEqual({ "Cash (1000)": -40, [COST]: 40 });
  });

  it("moves the money on the bank's date, and leaves unmatched records in Cash", async () => {
    const checking = await bankAccount("Checking");
    await ownAccount(checking);
    const check = await otherIncome("2026-03-01", 100);
    await otherIncome("2026-03-02", 25);
    await match(await line(checking, "2026-03-09", -100), "other_income", check);
    // The check is in hand until the bank has it.
    expect(balances("2026-03-05")).toMatchObject({ "Cash (1000)": 125 });
    expect(balances("2026-03-09")).toMatchObject({ "Cash (1000)": 25, [CHECKING]: 100 });
    // Moving it to the bank account is not more cash in.
    expect(cashFlow()).toEqual([125, 0, 125]);
  });

  it("keeps card purchases out of cash until the card is paid", async () => {
    const checking = await bankAccount("Checking");
    const card = await bankAccount("Card", "credit card", "2222");
    await ownAccount(checking);
    await ownAccount(card);
    await match(await line(card, "2026-03-03", 60), "expense", await expense("2026-03-03", 60));
    expect(balances()).toEqual({ [CARD]: -60, [COST]: 60 });
    expect(cashFlow()).toEqual([0, 0, 0]);

    // Paid from checking; the card shows the payment two days later.
    const out = await line(checking, "2026-03-20", 50);
    const back = await line(card, "2026-03-22", -50);
    await api("POST", `banking/transactions/${out}/transfer`, { counterpartSourceId: back });
    expect(balances("2026-03-20")).toEqual({
      "Cash (1000)": 50,
      [CHECKING]: -50,
      [CARD]: -60,
      [COST]: 60,
    });
    expect(balances()).toEqual({ [CHECKING]: -50, [CARD]: -10, [COST]: 60 });
    expect(cashFlow()).toEqual([0, 50, -50]);
  });

  it("moves owner's equity lines too, and stops when a line is unmatched", async () => {
    const checking = await bankAccount("Checking");
    await ownAccount(checking);
    const tx = await line(checking, "2026-03-04", -500);
    await match(tx, "owner_equity");
    expect(balances()).toEqual({ [CHECKING]: 500, "Owner's Equity (3000)": -500 });
    expect(cashFlow()).toEqual([500, 0, 500]);
    await api("POST", `banking/transactions/${tx}/unmatch`);
    expect(balances()).toEqual({});
  });

  it("moves a balance between two cards without any cash", async () => {
    const card = await bankAccount("Card", "credit card", "2222");
    const other = await bankAccount("Other card", "credit card", "3333");
    await ownAccount(card);
    await ownAccount(other);
    const from = await line(other, "2026-03-30", 50);
    const to = await line(card, "2026-03-30", -50);
    await api("POST", `banking/transactions/${from}/transfer`, { counterpartSourceId: to });
    expect(balances()).toEqual({
      [CARD]: 50,
      "Cards Payable (2100) — Other card (3333) (2100-2)": -50,
    });
    expect(cashFlow()).toEqual([0, 0, 0]);
  });

  it("shows a balance on its way between two cards in Cash and in the Cash Flow report", async () => {
    const card = await bankAccount("Card", "credit card", "2222");
    const other = await bankAccount("Other card", "credit card", "3333");
    await ownAccount(card);
    await ownAccount(other);
    const from = await line(other, "2026-03-30", 50);
    const to = await line(card, "2026-04-02", -50);
    await api("POST", `banking/transactions/${from}/transfer`, { counterpartSourceId: to });
    expect(cashFlow().at(-1)).toBe(0);
    expect(balances()["Cash (1000)"] ?? 0).toBe(0);
    expect(cashFlow("2026-03-31").at(-1)).toBe(balances("2026-03-31")["Cash (1000)"]);
  });

  it("holds a card receipt in Cash until the card has it", async () => {
    const card = await bankAccount("Card", "credit card", "2222");
    await ownAccount(card);
    await match(await line(card, "2026-03-02", 60), "expense", await expense("2026-02-27", 60));
    expect(balances("2026-02-28")).toEqual({ "Cash (1000)": -60, [COST]: 60 });
    expect(balances()).toEqual({ [CARD]: -60, [COST]: 60 });
    expect(cashFlow()).toEqual([0, 0, 0]);
  });

  it("moves every kind of match, on a bank account and on a card", async () => {
    const billPayment = async () => {
      const vendor = (await add("billVendors", { name: "Example Landlord" })).sourceId;
      const bill = await add("bills", {
        vendorSourceId: vendor,
        issueDate: "2026-03-01",
        dueDate: "2026-03-31",
        lines: [{ description: "Rent", quantity: 1, unitCost: "30.00" }],
      });
      return (
        await add("billPayments", {
          billSourceId: bill.sourceId,
          amount: "30.00",
          date: "2026-03-02",
        })
      ).sourceId as string;
    };
    // A refund is a negative payment.
    const taxPayment = async (amount: string) => {
      const body = { taxName: "Sales Tax", date: "2026-03-02", amount };
      const r = await app.request("POST", "/api/tax-payments", body);
      expect(r.status, JSON.stringify(r.json)).toBe(201);
      return r.json.sourceId as string;
    };
    const cases: Array<[type: string, amount: number, record?: () => Promise<string>]> = [
      ["expense", 30, () => expense("2026-03-02", 30)],
      ["bill_payment", 30, billPayment],
      ["tax_payment", 30, () => taxPayment("30.00")],
      ["other_income", -30, () => otherIncome("2026-03-02", 30)],
      ["tax_payment", -30, () => taxPayment("-30.00")],
      ["owner_equity", 30],
      ["owner_equity", -30],
      ["loan", 30],
      ["loan", -30],
      ["expense_refund", -30],
    ];
    const checking = await bankAccount("Checking");
    const card = await bankAccount("Card", "credit card", "2222");
    await ownAccount(checking);
    await ownAccount(card);
    for (const [name, connection, label] of [
      ["bank", checking, CHECKING],
      ["card", card, CARD],
    ] as const) {
      for (const [type, amount, record] of cases) {
        const [cashIn, cashOut] = cashFlow() as number[];
        const before = balances();
        await match(await line(connection, "2026-03-04", amount), type, await record?.());
        const after = balances();
        const what = `${name} ${type} ${amount}`;
        // All of it is in the account, and nothing is left in Cash.
        expect((after[label] ?? 0) - (before[label] ?? 0), what).toBe(-amount);
        expect(after["Cash (1000)"] ?? 0, what).toBe(before["Cash (1000)"] ?? 0);
        const total = Object.values(after).reduce((sum, v) => sum + v, 0);
        expect(Math.round(total * 100), what).toBe(0);
        const [nowIn, nowOut] = cashFlow() as number[];
        expect([nowIn! - cashIn!, nowOut! - cashOut!], what).toEqual(
          name === "card" ? [0, 0] : amount > 0 ? [0, 30] : [30, 0],
        );
      }
    }
  });

  it("moves a deposit matched to several records once, for what the bank received", async () => {
    const checking = await bankAccount("Checking");
    await ownAccount(checking);
    const sale = await otherIncome("2026-03-01", 250);
    const fee = await expense("2026-03-01", 10);
    const payout = await line(checking, "2026-03-04", -240);
    await matchSeveral(payout, [
      { type: "other_income", sourceId: sale },
      { type: "expense", sourceId: fee },
    ]);
    expect(balances()).toEqual({
      [CHECKING]: 240,
      [COST]: 10,
      "Other Income (4900) — Other": -250,
    });
    expect(cashFlow()).toEqual([250, 10, 240]);

    // Deleting one of them unmatches the payout: the other is in Cash again.
    await api("DELETE", `resources/expenses/${fee}`);
    expect(balances()).toEqual({ "Cash (1000)": 250, "Other Income (4900) — Other": -250 });
  });

  it("leaves imported records of a match to several where their own entries put them", async () => {
    const checking = await bankAccount("Checking");
    await ownAccount(checking);
    const sale = await otherIncome("2026-03-01", 250);
    const imported = await expense("2026-03-01", 10);
    const entry = { entryId: "imported-1", userEnteredDate: "2026-03-01", currencyCode: "USD" };
    for (const [sourceId, accountName, accountType, debitAmount, creditAmount] of [
      ["imported-1-1", "Imported Fees", "expense", "10.00", null],
      ["imported-1-2", "Imported Bank", "asset", null, "10.00"],
    ] as const)
      app.db
        .insert(journalEntryDetails)
        .values({
          ...entry,
          sourceId,
          accountName,
          accountType,
          debitAmount,
          creditAmount,
          expenseSourceId: imported,
          rawJson: {},
        })
        .run();
    await matchSeveral(await line(checking, "2026-03-04", -240), [
      { type: "other_income", sourceId: sale },
      { type: "expense", sourceId: imported },
    ]);
    const after = balances();
    expect(after[CHECKING]).toBe(250);
    expect(after["Cash (1000)"] ?? 0).toBe(0);
    expect(Object.entries(after).find(([k]) => k.startsWith("Imported Bank"))?.[1]).toBe(-10);
  });

  it("takes the money back when a matched bill payment is deleted", async () => {
    const checking = await bankAccount("Checking");
    await ownAccount(checking);
    const vendor = (await add("billVendors", { name: "Example Landlord" })).sourceId;
    const bill = await add("bills", {
      vendorSourceId: vendor,
      issueDate: "2026-03-01",
      dueDate: "2026-03-31",
      lines: [{ description: "Rent", quantity: 1, unitCost: "70.00" }],
    });
    const payment = (
      await add("billPayments", {
        billSourceId: bill.sourceId,
        amount: "70.00",
        date: "2026-03-02",
      })
    ).sourceId;
    const unpaid = { ...balances(), "Cash (1000)": 0 };
    const tx = await line(checking, "2026-03-04", 70);
    await match(tx, "bill_payment", payment);
    expect(balances()[CHECKING]).toBe(-70);

    // With the bill, and back with it, matched as before.
    await api("DELETE", `resources/bills/${bill.sourceId}`);
    expect(balances()).toEqual({});
    // A sync doesn't book the withdrawal as an expense in the meantime.
    await api("POST", `banking/connections/${checking}/sync`);
    expect(app.db.select().from(expenses).all()).toEqual([]);
    await api("POST", `resources/bills/${bill.sourceId}/actions/undelete`, {});
    expect(balances()[CHECKING]).toBe(-70);

    await api("DELETE", `resources/billPayments/${payment}`);
    expect(balances()[CHECKING]).toBeUndefined();
    expect(balances()["Cash (1000)"] ?? 0).toBe(unpaid["Cash (1000)"]);
  });

  it("keeps the balance sheet in balance", async () => {
    const card = await bankAccount("Card", "credit card", "2222");
    await ownAccount(card);
    await match(await line(card, "2026-03-03", 60), "expense", await expense("2026-03-01", 60));
    const rows = report("balance-sheet").rows;
    const at = (label: string) => rows.find((r) => r.label.startsWith(label))?.cells[0];
    expect(at("Total Assets")).toBe(0);
    expect(at("Total Liabilities")).toBe(60);
    expect(at("Total Equity")).toBe(-60);
  });
});

describe("a card transaction matched to several records", () => {
  const several = (tx: string, records: Array<{ type: string; sourceId: string }>) =>
    api("POST", `banking/transactions/${tx}/match-several`, { records });

  it("posts the whole charge, refuses a locked line, and takes it back when a record is deleted", async () => {
    const card = await bankAccount("Card", "credit card", "2222");
    await ownAccount(card);
    const charge = await line(card, "2026-03-03", 50);
    const first = await expense("2026-03-03", 30);
    const second = await expense("2026-04-02", 20);
    await several(charge, [
      { type: "expense", sourceId: first },
      { type: "expense", sourceId: second },
    ]);
    expect(balances()).toEqual({ [CARD]: -50, [COST]: 50 });

    await lock("2026-03-31");
    const before = balances();
    // A locked line of a card with its own account can't be matched again.
    const other = await line(card, "2026-03-04", 20);
    const a = await expense("2026-04-03", 12);
    const b = await expense("2026-04-03", 8);
    expect(
      await statusOf(
        several(other, [
          { type: "expense", sourceId: a },
          { type: "expense", sourceId: b },
        ]),
      ),
    ).toBe(409);
    // The April expense is open, but deleting it would unmatch the locked line.
    expect(await statusOf(api("DELETE", `resources/expenses/${second}`))).toBe(409);
    expect(balances()).toEqual({
      ...before,
      "Cash (1000)": -20,
      [COST]: before[COST]! + 20,
    });

    await lock(null);
    await api("DELETE", `resources/expenses/${second}`);
    const tx = app.db
      .select()
      .from(bankTransactions)
      .where(eq(bankTransactions.sourceId, charge))
      .get();
    expect(tx?.status).toBe("unmatched");
    // The charge no longer moves; the expense left is paid from Cash until it is matched.
    expect(balances()).toEqual({ "Cash (1000)": -50, [COST]: 50 });
  });
});

describe("opening balances", () => {
  it("opens the balance in the account's own account, or the card's", async () => {
    const checking = await bankAccount("Checking");
    const card = await bankAccount("Card", "credit card", "2222");
    for (const [id, amount] of [
      [checking, "1000.00"],
      [card, "250.00"],
    ])
      await api("PUT", `resources/bankConnections/${id}`, {
        openingBalance: amount,
        openingBalanceDate: "2026-01-01",
      });
    const cashOnly = balances();
    expect(cashOnly["Cash (1000)"]).toBe(750);
    await ownAccount(checking);
    await ownAccount(card);
    const own = balances();
    expect(own["Cash (1000)"]).toBeUndefined();
    expect(own[CHECKING]).toBe(1000);
    expect(own[CARD]).toBe(-250);
  });
});

describe("a new bank account or card (#832)", () => {
  it("gets an account of its own: under Cash for a bank account, Cards Payable for a card", async () => {
    const created = (body: Record<string, unknown>) =>
      add("bankConnections", { institutionName: "Example Bank", ...body }) as Promise<{
        sourceId: string;
        accountSourceId: string | null;
      }>;
    const checking = await created({ accountName: "Checking", accountMask: "1111" });
    const card = await created({
      accountName: "Card",
      accountType: "credit card",
      accountMask: "2222",
    });
    expect(checking.accountSourceId).toMatch(/^sub:/);
    expect(card.accountSourceId).toMatch(/^sub:/);
    await match(
      await line(card.sourceId, "2026-03-04", 25),
      "expense",
      await expense("2026-03-02", 25),
    );
    await match(
      await line(checking.sourceId, "2026-03-05", 40),
      "expense",
      await expense("2026-03-03", 40),
    );
    expect(balances()).toEqual({ [CHECKING]: -40, [CARD]: -25, [COST]: 65 });
    // One chosen when it is added, or Cash (null), is kept.
    expect(
      (await created({ accountName: "Savings", accountSourceId: null })).accountSourceId,
    ).toBeNull();
    expect(
      (await created({ accountName: "Other", accountSourceId: checking.accountSourceId }))
        .accountSourceId,
    ).toBe(checking.accountSourceId);
  });

  it("swaps its account for one of the right kind when it turns out to be a card", async () => {
    const created = (await add("bankConnections", {
      institutionName: "Example Bank",
      accountName: "Card",
      accountMask: "2222",
    })) as { sourceId: string };
    const changed = (await api("PUT", `resources/bankConnections/${created.sourceId}`, {
      accountType: "credit card",
    })) as { accountSourceId: string };
    await match(
      await line(created.sourceId, "2026-03-04", 25),
      "expense",
      await expense("2026-03-02", 25),
    );
    expect(balances()).toEqual({ [CARD]: -25, [COST]: 25 });
    const [cash] = (await api("GET", "resources/journalEntryAccounts")) as Array<{
      subAccounts: unknown[];
    }>;
    expect(cash!.subAccounts).toEqual([]);
    expect(changed.accountSourceId).toMatch(/^sub:/);
  });

  it("gets one after another bank account's was removed, whose number is then free", async () => {
    const created = (accountName: string) =>
      add("bankConnections", { institutionName: "Example Bank", accountName }) as Promise<{
        sourceId: string;
        accountSourceId: string | null;
      }>;
    // Cash's sub-accounts 1 and 2; turning the first into a card removes sub-account 1.
    const first = await created("First");
    await created("Second");
    await api("PUT", `resources/bankConnections/${first.sourceId}`, { accountType: "credit card" });
    // There's one left under Cash (number 2): the next is number 3, not a taken 2.
    const third = await created("Third");
    expect(third.accountSourceId).toMatch(/^sub:/);
    const [cash] = (await api("GET", "resources/journalEntryAccounts")) as Array<{
      subAccounts: Array<{ name: string; subAccountNumber: string }>;
    }>;
    expect(cash!.subAccounts.map((a) => [a.name, a.subAccountNumber])).toEqual([
      ["Second", "2"],
      ["Third", "3"],
    ]);
  });

  it("gets one when it comes from an uploaded statement", async () => {
    const r = await app.request("POST", "/api/banking/import-statement", {
      content: "Date,Description,Amount\n2026-03-04,Coffee,-4.50\n",
      filename: "statement.csv",
      institutionName: "Example Bank",
      accountName: "Statement account",
    });
    expect(r.status).toBe(200);
    const conn = app.db.select().from(bankConnections).all()[0]!;
    expect(conn.accountSourceId).toMatch(/^sub:/);
  });
});

describe("choosing the account", () => {
  it("refuses to move a bank line without editing it or breaking its match", async () => {
    const checking = await bankAccount("Checking");
    const savings = await bankAccount("Savings", "savings", "2222");
    const tx = await line(checking, "2026-04-05", 40);
    const id = await expense("2026-04-05", 40);
    await match(tx, "expense", id);
    const path = `resources/bankTransactions/${tx}`;
    for (const change of [
      { bankConnectionSourceId: savings },
      { bankConnectionSourceId: "missing" },
      { bank_connection_source_id: savings },
    ]) {
      const res = await app.request("PUT", "/api/" + path, {
        ...change,
        merchant: "Other",
        amount: 50,
      });
      expect(res.status).toBe(400);
      expect(res.json.error).toContain("correct account");
    }
    expect(await api("GET", path)).toMatchObject({ merchant: "Line", matchedExpenseSourceId: id });
    const saved = await api("PUT", path, { bankConnectionSourceId: checking, merchant: "Paper" });
    expect(saved).toMatchObject({
      merchant: "Paper",
      matchedExpenseSourceId: id,
    });
  });

  it("adds one account per bank account, and one parent for cards", async () => {
    const card = await bankAccount("Card", "credit card", "2222");
    const second = await bankAccount("Other card", "credit card", "3333");
    await ownAccount(card);
    await ownAccount(second);
    expect(await statusOf(ownAccount(card))).toBe(409);
    expect(await statusOf(ownAccount("nope"))).toBe(404);
    const accounts = (await api("GET", "resources/journalEntryAccounts")) as Array<{
      accountName: string;
      defaultFor: string[];
      alsoFits: string[];
      subAccounts: Array<{ name: string }>;
    }>;
    const cards = accounts.filter((a) => a.accountName === "Cards Payable");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.subAccounts.map((s) => s.name)).toEqual(["Card (2222)", "Other card (3333)"]);
    // It never becomes the default account for something else.
    expect([...cards[0]!.defaultFor, ...cards[0]!.alsoFits]).toEqual([]);
  });

  it("takes a cash account for a bank account and a liability for a card", async () => {
    const checking = await bankAccount("Checking");
    const card = await bankAccount("Card", "credit card", "2222");
    await api("GET", "resources/journalEntryAccounts");
    const put = (connection: string, accountSourceId: string) =>
      statusOf(api("PUT", `resources/bankConnections/${connection}`, { accountSourceId }));
    expect(await put(checking, "default-1500")).toBe(400); // Equipment
    expect(await put(checking, "default-6000")).toBe(400); // Operating Expenses
    expect(await put(checking, "default-2000")).toBe(400); // Accounts Payable
    expect(await put(checking, "missing")).toBe(400);
    // The default Cash account is the same as none.
    expect(await put(checking, "default-1000")).toBe(200);
    expect(app.db.select().from(bankConnections).all()[0]!.accountSourceId).toBeNull();
    expect(await put(card, "default-1000")).toBe(400);
    expect(await put(card, "default-2000")).toBe(200);
    // A card that becomes a bank account needs an account of its new kind.
    const change = (body: Record<string, unknown>) =>
      statusOf(api("PUT", `resources/bankConnections/${card}`, body));
    expect(await change({ accountType: "checking" })).toBe(409);
    expect(await change({ accountType: "checking", accountSourceId: "default-2000" })).toBe(409);
    expect(await change({ accountType: "checking", accountSourceId: null })).toBe(200);
  });

  it("names two accounts called the same by their bank", async () => {
    await ownAccount(await bankAccount("Checking"));
    const second = await add("bankConnections", {
      institutionName: "Other Bank",
      accountName: "Checking",
      accountMask: "1111",
      accountSourceId: null,
    });
    await ownAccount(second.sourceId);
    await ownAccount(await bankAccount("Checking"));
    await ownAccount(await bankAccount("Checking"));
    const [cash] = (await api("GET", "resources/journalEntryAccounts")) as Array<{
      subAccounts: Array<{ name: string }>;
    }>;
    expect(cash!.subAccounts.map((s) => s.name)).toEqual([
      "Checking (1111)",
      "Other Bank Checking (1111)",
      "Example Bank Checking (1111)",
      "Example Bank Checking (1111) 2",
    ]);
  });

  it("puts a loan under Loans Payable", async () => {
    await ownAccount(await bankAccount("Mortgage", "mortgage", "5555"));
    const accounts = (await api("GET", "resources/journalEntryAccounts")) as Array<{
      accountName: string;
      subAccounts: Array<{ name: string }>;
    }>;
    const loans = accounts.find((a) => a.accountName === "Loans Payable");
    expect(loans!.subAccounts.map((s) => s.name)).toEqual(["Mortgage (5555)"]);

    // A card that says "student" is a card when Plaid says so.
    const student = await bankAccount("Student card", "student", "6666");
    app.db
      .update(bankConnections)
      .set({ rawJson: { plaidType: "credit" } })
      .where(eq(bankConnections.sourceId, student))
      .run();
    await ownAccount(student);
    const after = (await api("GET", "resources/journalEntryAccounts")) as typeof accounts;
    expect(
      after.find((a) => a.accountName === "Cards Payable")!.subAccounts.map((s) => s.name),
    ).toEqual(["Student card (6666)"]);
  });

  it("keeps an account in use from being archived", async () => {
    const checking = await bankAccount("Checking");
    await ownAccount(checking);
    const [conn] = app.db.select().from(bankConnections).all();
    const id = conn!.accountSourceId!.replace("sub:", "");
    await expect(
      api("PUT", `resources/journalEntrySubAccounts/${id}`, { archived: true }),
    ).rejects.toThrow(/bank account "Checking/);
  });
});

describe("the lock date", () => {
  it("keeps a closed period's numbers when the account changes later", async () => {
    const checking = await bankAccount("Checking");
    await match(await line(checking, "2026-03-04", 40), "expense", await expense("2026-03-02", 40));
    await lock("2026-03-31");
    await ownAccount(checking);
    await match(await line(checking, "2026-04-04", 10), "expense", await expense("2026-04-02", 10));
    expect(balances("2026-03-31")).toEqual({ "Cash (1000)": -40, [COST]: 40 });
    expect(balances()).toEqual({ "Cash (1000)": -40, [CHECKING]: -10, [COST]: 50 });

    // Locked with the account, then taken off it: April stays as it was locked.
    await lock("2026-04-30");
    await api("PUT", `resources/bankConnections/${checking}`, { accountSourceId: null });
    expect(balances()).toEqual({ "Cash (1000)": -40, [CHECKING]: -10, [COST]: 50 });

    // A line can't move into a month the account still posted in, though it no longer does.
    const may = await line(checking, "2026-05-04", 15);
    await match(may, "expense", await expense("2026-05-02", 15));
    expect(
      await statusOf(api("PUT", `resources/bankTransactions/${may}`, { date: "2026-04-10" })),
    ).toBe(409);
    expect(balances("2026-04-30")).toEqual({ "Cash (1000)": -40, [CHECKING]: -10, [COST]: 50 });
  });

  it("refuses to match or unmatch a locked line of an account with its own account", async () => {
    const checking = await bankAccount("Checking");
    const plain = await bankAccount("Savings", "savings", "4444");
    await ownAccount(checking);
    const matched = await line(checking, "2026-03-04", 40);
    const cost = await expense("2026-04-02", 40);
    await match(matched, "expense", cost);
    const free = await line(checking, "2026-03-05", 15);
    const deposit = await line(checking, "2026-03-05", -50);
    const plainLine = await line(plain, "2026-03-05", 15);
    const later = await expense("2026-04-03", 15);
    await lock("2026-03-31");
    const before = balances();

    expect(await statusOf(match(free, "expense", later))).toBe(409);
    expect(
      await statusOf(
        api("PUT", `resources/bankTransactions/${free}`, { matchedExpenseSourceId: later }),
      ),
    ).toBe(409);
    expect(await statusOf(api("POST", `banking/transactions/${matched}/unmatch`))).toBe(409);
    // The expense is open, but deleting it would unmatch the locked line.
    expect(await statusOf(api("DELETE", `resources/expenses/${cost}`))).toBe(409);
    expect(await statusOf(api("DELETE", `banking/connections/${checking}`))).toBe(409);
    expect(balances()).toEqual(before);

    // Nor be matched to several records.
    const parts = [await otherIncome("2026-04-05", 20), await otherIncome("2026-04-05", 30)];
    const open = balances();
    const records = parts.map((sourceId) => ({ type: "other_income", sourceId }));
    expect(await statusOf(matchSeveral(deposit, records))).toBe(409);
    expect(balances()).toEqual(open);

    // Nor can one be added already matched.
    expect(
      await statusOf(
        add("bankTransactions", {
          bankConnectionSourceId: checking,
          date: "2026-03-06",
          amount: 15,
          matchedExpenseSourceId: later,
        }),
      ),
    ).toBe(409);
    expect(balances()).toEqual(open);

    // A bank account that posts to Cash is as it was: matching its lines posts nothing.
    expect(await statusOf(match(plainLine, "expense", later))).toBe(200);
    expect(balances()).toEqual(open);

    // An unmatched line has posted nothing in March, so it can be matched as it moves to April.
    const april = await expense("2026-04-04", 15);
    expect(
      await statusOf(
        api("PUT", `resources/bankTransactions/${free}`, {
          date: "2026-04-05",
          matchedExpenseSourceId: april,
        }),
      ),
    ).toBe(200);
  });

  it("refuses to delete one of several records matched to a locked line", async () => {
    const checking = await bankAccount("Checking");
    await ownAccount(checking);
    const deposit = await line(checking, "2026-03-05", -50);
    const parts = [await otherIncome("2026-04-05", 20), await otherIncome("2026-04-05", 30)];
    await matchSeveral(
      deposit,
      parts.map((sourceId) => ({ type: "other_income", sourceId })),
    );
    await lock("2026-03-31");
    const before = balances();
    expect(await statusOf(api("DELETE", `resources/otherIncome/${parts[0]}`))).toBe(409);
    expect(await statusOf(api("POST", `banking/transactions/${deposit}/unmatch`))).toBe(409);
    expect(balances()).toEqual(before);
  });

  it("refuses to turn one of several records of a locked line into a bill payment", async () => {
    const checking = await bankAccount("Checking");
    await ownAccount(checking);
    const vendor = await add("billVendors", { name: "Example Supplies" });
    const bill = await add("bills", {
      vendorSourceId: vendor.sourceId,
      issueDate: "2026-04-01",
      dueDate: "2026-12-31",
      lines: [{ description: "Rent", quantity: 1, unitCost: "40.00" }],
    });
    const costs = [await expense("2026-04-02", 40), await expense("2026-04-02", 30)];
    await matchSeveral(
      await line(checking, "2026-03-30", 70),
      costs.map((sourceId) => ({ type: "expense", sourceId })),
    );
    const pay = () =>
      statusOf(
        api("POST", "expenses/mark-bill-payment", {
          sourceIds: [costs[0]],
          billSourceId: bill.sourceId,
        }),
      );
    await lock("2026-03-31");
    const before = balances();
    expect(await pay()).toBe(409);
    expect(balances()).toEqual(before);
    await lock(null);
    expect(await pay()).toBe(200);
  });

  it("leaves an imported line unmatched when its match would post in a locked period", async () => {
    const checking = await bankAccount("Checking");
    await ownAccount(checking);
    await expense("2026-03-02", 40);
    await expense("2026-04-02", 40);
    await lock("2026-03-31");
    const before = balances("2026-03-31");
    const res = await app.request("POST", "/api/banking/import-statement", {
      content:
        "Date,Description,Amount\n2026-03-02,Example Supplies,-40.00\n2026-04-02,Example Supplies,-40.00\n",
      filename: "statement.csv",
      bankConnectionSourceId: checking,
    });
    expect(res.status).toBe(200);
    expect(res.json.lockedPeriodCount).toBe(1);
    expect(balances("2026-03-31")).toEqual(before);
    expect(balances()[CHECKING]).toBe(-40);
  });

  it("refuses to bring back an expense whose bank line is locked", async () => {
    const checking = await bankAccount("Checking");
    await ownAccount(checking);
    const cost = await expense("2026-04-02", 40);
    await match(await line(checking, "2026-03-04", 40), "expense", cost);
    await api("DELETE", `resources/expenses/${cost}`);
    await lock("2026-03-31");
    expect(await statusOf(api("POST", `resources/expenses/${cost}/actions/undelete`, {}))).toBe(
      409,
    );
    expect(app.db.select().from(bankTransactions).all()[0]!.matchedExpenseSourceId).toBeNull();
    expect(balances()).toEqual({});
  });

  it("reads a period locked before bank accounts could have their own account", async () => {
    const checking = await bankAccount("Checking");
    await match(await line(checking, "2026-03-04", 40), "expense", await expense("2026-03-02", 40));
    await lock("2026-03-31");
    const [close] = app.db.select().from(periodCloses).all();
    const { bankAccounts: _, ...older } = close!.settingsJson as Record<string, unknown>;
    app.db
      .update(periodCloses)
      .set({ settingsJson: older })
      .where(eq(periodCloses.id, close!.id))
      .run();
    await ownAccount(checking);
    expect(balances()).toEqual({ "Cash (1000)": -40, [COST]: 40 });
  });

  it("checks the existing amount against the new currency before breaking a match", async () => {
    const tx = await line(await bankAccount("Checking"), "2026-04-05", 12.34);
    const id = await expense("2026-04-05", 12.34);
    await match(tx, "expense", id);
    const path = `resources/bankTransactions/${tx}`;
    expect(await statusOf(api("PUT", path, { currencyCode: "JPY" }))).toBe(400);
    expect(await api("GET", path)).toMatchObject({ matchedExpenseSourceId: id, amount: "12.34" });
    expect(await api("PUT", path, { currencyCode: "KWD", amount: "12.345" })).toMatchObject({
      status: "unmatched",
      amount: "12.345",
    });
    expect(await statusOf(api("PUT", path, { currencyCode: "USD" }))).toBe(400);
    expect((await api("PUT", path, { currencyCode: "JPY", amount: 12 })).amount).toBe("12.00");
  });

  it("unmatches a bank line when its amount, currency or date changes, keeps the match on a note edit, and refuses bad amounts", async () => {
    const checking = await bankAccount("Checking");
    await ownAccount(checking);

    // 1. Matched to an invoice payment: editing description keeps the match; changing amount unmatches
    // and removes the Checking/Cash transfer from the ledger.
    const client = await add("clients", { organization: "Northwind Co", currencyCode: "USD" });
    const inv = await add("invoices", {
      clientSourceId: client.sourceId,
      currencyCode: "USD",
      createDate: "2026-04-01",
      status: "sent",
      lines: [{ name: "Work", qty: 1, unitCost: 100 }],
    });
    const pay = await add("payments", {
      invoiceSourceId: inv.sourceId,
      clientSourceId: client.sourceId,
      currencyCode: "USD",
      amount: "100.00",
      date: "2026-04-02",
    });
    const deposit = await line(checking, "2026-04-02", -100);
    await match(deposit, "payment", pay.sourceId);
    expect(balances()[CHECKING]).toBe(100);
    expect(balances()["Cash (1000)"] ?? 0).toBe(0);

    // Non-money edit keeps the match.
    await api("PUT", `resources/bankTransactions/${deposit}`, { description: "Wire from client" });
    expect((await api("GET", `resources/bankTransactions/${deposit}`)).status).toBe("matched");
    expect(balances()[CHECKING]).toBe(100);

    // Non-numeric amount is refused with 400 instead of saved as 0.
    for (const bad of ["abc", "", null]) {
      expect(
        await statusOf(api("PUT", `resources/bankTransactions/${deposit}`, { amount: bad })),
        String(bad),
      ).toBe(400);
    }
    expect((await api("GET", `resources/bankTransactions/${deposit}`)).amount).toBe("-100.00");

    // Changing the amount breaks the match and leaves Checking at 0 and Cash at +100 (the payment).
    await api("PUT", `resources/bankTransactions/${deposit}`, { amount: -999 });
    expect((await api("GET", `resources/bankTransactions/${deposit}`)).status).toBe("unmatched");
    expect(balances()[CHECKING] ?? 0).toBe(0);
    expect(balances()["Cash (1000)"]).toBe(100);

    // 2. Matched to an expense: changing currency or date breaks the expense match too.
    const exp = await expense("2026-04-05", 40);
    const charge = await line(checking, "2026-04-05", 40);
    await match(charge, "expense", exp);
    await api("PUT", `resources/bankTransactions/${charge}`, { date: "2026-04-06" });
    const afterDate = await api("GET", `resources/bankTransactions/${charge}`);
    expect(afterDate.status).toBe("unmatched");
    expect(afterDate.matchedExpenseSourceId).toBeNull();

    // Re-match and change currency.
    await match(charge, "expense", exp);
    await api("PUT", `resources/bankTransactions/${charge}`, { currencyCode: "EUR" });
    const afterCurrency = await api("GET", `resources/bankTransactions/${charge}`);
    expect(afterCurrency.status).toBe("unmatched");
    expect(afterCurrency.matchedExpenseSourceId).toBeNull();

    // 3. Matched to multiple records: changing amount breaks the multi-match and frees the records.
    const inc1 = await otherIncome("2026-04-10", 20);
    const inc2 = await otherIncome("2026-04-10", 30);
    const multi = await line(checking, "2026-04-10", -50);
    await matchSeveral(multi, [
      { type: "other_income", sourceId: inc1 },
      { type: "other_income", sourceId: inc2 },
    ]);
    await api("PUT", `resources/bankTransactions/${multi}`, { amount: -55 });
    expect((await api("GET", `resources/bankTransactions/${multi}`)).status).toBe("unmatched");
    // The previously matched records can be matched again without 409.
    const fresh = await line(checking, "2026-04-10", -20);
    expect(await statusOf(match(fresh, "other_income", inc1))).toBe(200);

    // 4. Finished reconciliation and locked period still refuse edits (409).
    const lockedLine = await line(checking, "2026-03-10", 25);
    const lockedExp = await expense("2026-03-10", 25);
    await match(lockedLine, "expense", lockedExp);
    await lock("2026-03-31");
    expect(
      await statusOf(api("PUT", `resources/bankTransactions/${lockedLine}`, { amount: 30 })),
    ).toBe(409);
    await lock(null);

    const recRes = await app.request("POST", "/api/banking/reconciliations", {
      bankConnectionSourceId: checking,
      statementEndDate: "2026-03-31",
      openingBalance: "0.00",
      endingBalance: "-25.00",
    });
    expect(recRes.status, JSON.stringify(recRes.json)).toBe(201);
    const recId = recRes.json.reconciliation.sourceId as string;
    expect(
      (
        await app.request("POST", `/api/banking/reconciliations/${recId}/clear`, {
          transactionSourceIds: [lockedLine],
          cleared: true,
        })
      ).status,
    ).toBe(200);
    expect(
      (await app.request("POST", `/api/banking/reconciliations/${recId}/finish`, {})).status,
    ).toBe(200);
    expect(
      await statusOf(api("PUT", `resources/bankTransactions/${lockedLine}`, { amount: 30 })),
    ).toBe(409);
  });

  it("unmatches the bank line when a matched payment, expense, other income, bill payment or tax payment changes amount, currency or direction", async () => {
    const checking = await bankAccount("Checking");
    await ownAccount(checking);

    const client = await add("clients", { organization: "Southwind Co", currencyCode: "USD" });
    const inv = await add("invoices", {
      clientSourceId: client.sourceId,
      currencyCode: "USD",
      createDate: "2026-04-01",
      status: "sent",
      lines: [{ name: "Work", qty: 1, unitCost: 100 }],
    });
    const pay = await add("payments", {
      invoiceSourceId: inv.sourceId,
      clientSourceId: client.sourceId,
      currencyCode: "USD",
      amount: "100.00",
      date: "2026-04-02",
    });
    const exp = await expense("2026-04-03", 50);
    const inc = await otherIncome("2026-04-04", 40);
    const vendor = await add("billVendors", { name: "Paper Mill", currencyCode: "USD" });
    const bill = await add("bills", {
      vendorSourceId: vendor.sourceId,
      issueDate: "2026-04-01",
      dueDate: "2026-04-30",
      amount: "30.00",
      currencyCode: "USD",
      status: "unpaid",
    });
    const bpay = await add("billPayments", {
      billSourceId: bill.sourceId,
      vendorSourceId: vendor.sourceId,
      amount: "30.00",
      currencyCode: "USD",
      date: "2026-04-05",
      type: "Bank Transfer",
    });
    await add("taxes", { name: "GST", amount: "5" });
    const tpayRes = await app.request("POST", "/api/tax-payments", {
      taxName: "GST",
      date: "2026-04-06",
      amount: "20.00",
      currencyCode: "USD",
    });
    expect(tpayRes.status, JSON.stringify(tpayRes.json)).toBe(201);
    const tpay = tpayRes.json as { sourceId: string };

    const txPay = await line(checking, "2026-04-02", -100);
    const txExp = await line(checking, "2026-04-03", 50);
    const txInc = await line(checking, "2026-04-04", -40);
    const txBpay = await line(checking, "2026-04-05", 30);
    const txTpay = await line(checking, "2026-04-06", 20);
    await match(txPay, "payment", pay.sourceId);
    await match(txExp, "expense", exp);
    await match(txInc, "other_income", inc);
    await match(txBpay, "bill_payment", bpay.sourceId);
    await match(txTpay, "tax_payment", tpay.sourceId);

    // Everything matched into Checking (+100 - 50 + 40 - 30 - 20 = +40); Cash is 0.
    expect(balances()[CHECKING]).toBe(40);
    expect(balances()["Cash (1000)"] ?? 0).toBe(0);

    // Non-money edits keep every match (bill payments can't be edited at all).
    await api("PUT", `resources/payments/${pay.sourceId}`, { note: "Wire ref 1" });
    await api("PUT", `expenses/${exp}`, { notes: "Office paper" });
    await api("PUT", `resources/otherIncomes/${inc}`, { note: "Interest" });
    expect(
      await statusOf(api("PUT", `resources/billPayments/${bpay.sourceId}`, { amount: "25.00" })),
    ).toBe(400);
    expect(
      (await app.request("PATCH", `/api/tax-payments/${tpay.sourceId}`, { notes: "Q1" })).status,
    ).toBe(200);
    for (const id of [txPay, txInc, txBpay, txTpay]) {
      expect((await api("GET", `resources/bankTransactions/${id}`)).status, id).toBe("matched");
    }
    expect((await api("GET", `resources/bankTransactions/${txExp}`)).matchedExpenseSourceId).toBe(
      exp,
    );

    // Changing amount/direction unmatches each bank line and keeps Cash vs Checking accurate.
    await api("PUT", `resources/payments/${pay.sourceId}`, { amount: "60.00" });
    await api("PUT", `expenses/${exp}`, { amount: "10.00" });
    await api("PUT", `resources/otherIncomes/${inc}`, { amount: "15.00" });
    // Direction flip on tax payment: +20.00 remittance -> -20.00 refund.
    expect(
      (await app.request("PATCH", `/api/tax-payments/${tpay.sourceId}`, { amount: "-20.00" }))
        .status,
    ).toBe(200);

    for (const id of [txPay, txExp, txInc, txTpay]) {
      const tx = await api("GET", `resources/bankTransactions/${id}`);
      expect(tx.status, id).toBe("unmatched");
      expect(tx.matchedExpenseSourceId, id).toBeNull();
    }
    // Only the untouched $30 bill payment remains matched in Checking (-30); Cash = +60 - 10 + 15 + 20 = +85.
    expect(balances()[CHECKING]).toBe(-30);
    expect(balances()["Cash (1000)"]).toBe(85);

    // Changing currency on a matched expense unmatches its bank line too.
    const expCur = await expense("2026-04-08", 12);
    const txCur = await line(checking, "2026-04-08", 12);
    await match(txCur, "expense", expCur);
    await api("PUT", `expenses/${expCur}`, { currencyCode: "EUR" });
    expect((await api("GET", `resources/bankTransactions/${txCur}`)).status).toBe("unmatched");
    expect(
      (await api("GET", `resources/bankTransactions/${txCur}`)).matchedExpenseSourceId,
    ).toBeNull();

    // Multi-match: changing one record's amount unmatches the shared bank line.
    const incA = await otherIncome("2026-04-10", 20);
    const incB = await otherIncome("2026-04-10", 30);
    const txMulti = await line(checking, "2026-04-10", -50);
    await matchSeveral(txMulti, [
      { type: "other_income", sourceId: incA },
      { type: "other_income", sourceId: incB },
    ]);
    await api("PUT", `resources/otherIncomes/${incA}`, { amount: "25.00" });
    expect((await api("GET", `resources/bankTransactions/${txMulti}`)).status).toBe("unmatched");

    // A matched record whose bank line is in a locked period can't change amount (409).
    const openExp = await expense("2026-04-12", 18);
    const lockedTx = await line(checking, "2026-03-20", 18);
    await match(lockedTx, "expense", openExp);
    await lock("2026-03-31");
    expect(await statusOf(api("PUT", `expenses/${openExp}`, { amount: "19.00" }))).toBe(409);
    expect(
      (await api("GET", `resources/bankTransactions/${lockedTx}`)).matchedExpenseSourceId,
    ).toBe(openExp);
    expect((await api("GET", `resources/expenses/${openExp}`)).amount).toBe("18.00");
  });

  it("refuses restoring an auto-created bank expense while its bank line is matched elsewhere, then allows it after unmatching", async () => {
    const vendor = await add("billVendors", { name: "Rent Vendor" });
    const bill = await add("bills", {
      vendorSourceId: vendor.sourceId,
      issueDate: "2026-05-01",
      dueDate: "2026-05-30",
      currencyCode: "USD",
      lines: [{ description: "Rent", amount: 500 }],
    });
    const bp = await add("billPayments", {
      billSourceId: bill.sourceId,
      amount: 500,
      date: "2026-05-05",
      type: "Bank Transfer",
    });

    const imp = await app.request("POST", "/api/banking/import-statement", {
      content: "Date,Description,Amount\n2026-05-05,Rent Wire,-500.00\n",
      filename: "may.csv",
      institutionName: "Example Bank",
      accountName: "Checking",
      defaultCurrency: "USD",
      autoConvertExpenses: true,
      amountSign: "positive-in",
    });
    expect(imp.status).toBe(200);
    const tx = app.db.select().from(bankTransactions).all()[0]!;
    const autoExpId = tx.matchedExpenseSourceId!;
    expect(autoExpId).toMatch(/^local-bank-/);

    // Matching the bank line to the bill payment deletes the auto-created expense.
    await match(tx.sourceId, "bill_payment", bp.sourceId);

    // Filling a missing currency on an imported line must not free it for a second expense.
    app.db
      .update(bankTransactions)
      .set({ currencyCode: null })
      .where(eq(bankTransactions.sourceId, tx.sourceId))
      .run();
    const filled = await api("PUT", `resources/bankTransactions/${tx.sourceId}`, {
      currencyCode: "USD",
    });
    expect(filled.status).toBe("matched");

    // Every way of bringing that deleted expense back is refused while the line is matched.
    for (const [method, path, body] of [
      ["POST", `resources/expenses/${autoExpId}/actions/restore`, {}],
      ["POST", `resources/expenses/${autoExpId}/actions/undelete`, {}],
      ["POST", `resources/expenses/${autoExpId}/actions/archive`, {}],
      ["POST", `resources/expenses/${autoExpId}/actions/resolve_duplicate`, { archive: true }],
      ["PUT", `expenses/${autoExpId}`, { visibilityState: 0 }],
      ["PUT", `resources/expenses/${autoExpId}`, { visibilityState: 0 }],
      ["PUT", `resources/expenses/${autoExpId}`, { vis_state: 0 }],
      ["PUT", `resources/expenses/${autoExpId}`, { visibilityState: 2 }],
    ] as const) {
      const res = await app.request(method, `/api/${path}`, body);
      expect(res.status, `${method} ${path}`).toBe(409);
      expect(String(res.json.error), `${method} ${path}`).toMatch(/matched to something else/i);
    }

    const pl = report("profit-loss", "2026-05-01", "2026-05-31");
    const netProfit = Number(
      pl.rows.find((r) => String(r.label).startsWith("Net Profit"))?.cells?.[0],
    );
    expect(netProfit).toBe(-500);

    // Once the bank line is unmatched, restoring the expense works and matches it back.
    await api("POST", `banking/transactions/${tx.sourceId}/unmatch`, {});
    const expensePath = `resources/expenses/${autoExpId}`;
    for (const change of [{ amount: "490.00" }, { amount: "500.00", currencyCode: "EUR" }]) {
      await api("PUT", expensePath, { visibilityState: 0, ...change });
      await api("POST", `banking/connections/${tx.bankConnectionSourceId}/sync`, {});
      expect(
        (await api("GET", `resources/bankTransactions/${tx.sourceId}`)).matchedExpenseSourceId,
      ).toBeNull();
      await api("DELETE", expensePath);
    }
    for (const [method, path, body] of [
      ["PUT", expensePath, { visibilityState: 0, currencyCode: "USD" }],
      ["POST", `resources/expenses/${autoExpId}/actions/archive`, {}],
      ["POST", `resources/expenses/${autoExpId}/actions/resolve_duplicate`, { archive: true }],
    ] as const) {
      await api(method, path, body);
      expect(
        (await api("GET", `resources/bankTransactions/${tx.sourceId}`)).matchedExpenseSourceId,
      ).toBe(autoExpId);
      await api("DELETE", `resources/expenses/${autoExpId}`);
    }
    const restored = await app.request(
      "POST",
      `/api/resources/expenses/${autoExpId}/actions/restore`,
      {},
    );
    expect(restored.status).toBe(200);
    expect(
      app.db.select().from(bankTransactions).where(eq(bankTransactions.sourceId, tx.sourceId)).get()
        ?.matchedExpenseSourceId,
    ).toBe(autoExpId);
  });
});
