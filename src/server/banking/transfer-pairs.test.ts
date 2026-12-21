import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { bankTransactionMatches, bankTransactions } from "../../db/schema";
import { loadLedgerLines } from "../repositories/ledger";
import { runReport } from "../repositories/reports";
import {
  completeReconciliation,
  getReconciliation,
  matchBankTransaction,
  setCleared,
  startReconciliation,
} from "../services/reconciliation-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { planBankConnectionRemoval } from "./connection-removal";
import { recordTransfer, suggestTransfers } from "./transfers";
import { dropOneWayTransfer, transferCounterpart } from "../repositories/reconciliation-lock";

let app: ReturnType<typeof createTestApp>;
let checking: string;
let savings: string;
let expense: string;
async function api(method: string, path: string, body?: unknown) {
  const r = await app.request(method, "/api/" + path, body);
  expect([200, 201], JSON.stringify(r.json)).toContain(r.status);
  return r.json.data;
}
beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  const add = (kind: string, data: unknown) => api("POST", "resources/" + kind, data);
  for (const [id, name, amount, date] of [
    ["out", "Checking", 500, "2026-12-02"],
    ["in", "Savings", -500, "2026-12-01"],
  ] as const) {
    const account = await add("bankConnections", {
      institutionName: "Example Bank",
      accountName: name,
      currencyCode: "USD",
    });
    if (id === "in") savings = account.sourceId;
    else checking = account.sourceId;
    await add("bankTransactions", {
      sourceId: id,
      bankConnectionSourceId: account.sourceId,
      date,
      amount,
      currencyCode: "USD",
    });
  }
  expense = (
    await add("expenses", {
      amount: 500,
      currencyCode: "USD",
      date: "2026-12-02",
      vendor: "Supplies",
    })
  ).sourceId;
  recordTransfer(app.db, "out", "in");
});
afterEach(() => app.close());

const edit = (method: string) =>
  app.request(
    method,
    "/api/resources/bankTransactions/out",
    method === "PUT" ? { matchedExpenseSourceId: expense } : undefined,
  );
const page = async () =>
  (await api("GET", "banking/transactions/list?connection=" + savings)).rows[0];
const reconcile = () =>
  startReconciliation(
    app.db,
    {
      bankConnectionSourceId: savings,
      statementEndDate: "2026-12-31",
      openingBalance: "0.00",
      endingBalance: "500.00",
    },
    null,
  ).reconciliation.sourceId;

it.each(["PUT", "DELETE"])("%s on one side releases the other", async (method) => {
  expect((await edit(method)).status).toBe(200);
  expect(await page()).toMatchObject({ status: "unmatched", matchLabel: null });
  expect(app.db.select().from(bankTransactionMatches).all()).toHaveLength(0);
});

it("keeps a pair on a note edit but releases it when its amount changes", async () => {
  await api("PUT", "resources/bankTransactions/out", { description: "Savings" });
  expect((await page()).status).toBe("matched");
  await api("PUT", "resources/bankTransactions/out", { currencyCode: "usd" });
  expect((await page()).status).toBe("matched");
  await api("PUT", "resources/bankTransactions/out", { amount: 501 });
  expect((await page()).status).toBe("unmatched");
  expect(app.db.select().from(bankTransactionMatches).all()).toHaveLength(0);
});

it("keeps a pair when the same amount is sent written another way", async () => {
  // An imported line can hold "500.0"; sending 500 back with a note edit is not an amount change.
  app.db
    .update(bankTransactions)
    .set({ amount: "500.0" })
    .where(eq(bankTransactions.sourceId, "out"))
    .run();
  await api("PUT", "resources/bankTransactions/out", { amount: 500, description: "Savings" });
  expect((await page()).status).toBe("matched");
  expect(app.db.select().from(bankTransactionMatches).all()).toHaveLength(2);
});

it.each(["reconciled", "date"])("keeps both sides when the other is locked (%s)", async (lock) => {
  if (lock === "date")
    writeSettingsSection(app.db, "accounting", { financialLockDate: "2026-12-01" });
  else {
    const id = reconcile();
    setCleared(app.db, id, ["in"], true);
    completeReconciliation(app.db, id, null);
  }
  expect(planBankConnectionRemoval(app.db, checking).blockedReason).toMatch(/locked|completed/i);
  for (const method of ["PUT", "DELETE"]) expect((await edit(method)).status).toBe(409);
  expect(() => matchBankTransaction(app.db, "out", { type: "loan" })).toThrow(/locked|completed/i);
  expect(app.db.select().from(bankTransactionMatches).all()).toHaveLength(2);
  expect(await page()).toMatchObject({
    status: "matched",
    matchLabel: expect.stringContaining("Checking"),
  });
});

it("replacing a pair with a standalone transfer keeps only the independent mark", async () => {
  matchBankTransaction(app.db, "out", { type: "transfer" });
  expect(await page()).toMatchObject({ status: "unmatched", matchLabel: null });
  expect(await api("GET", "resources/bankTransactions/out")).toMatchObject({ status: "matched" });
  expect(app.db.select().from(bankTransactionMatches).all()).toMatchObject([
    { matchType: "transfer", matchSourceId: null },
  ]);
});

/** An old pair whose other side was matched elsewhere before pairs were released together. */
function oneWayFrom(id: "out" | "in") {
  const other = id === "out" ? "in" : "out";
  app.db
    .delete(bankTransactionMatches)
    .where(eq(bankTransactionMatches.bankTransactionSourceId, other))
    .run();
  app.db
    .update(bankTransactions)
    .set({ status: "unmatched" })
    .where(eq(bankTransactions.sourceId, other))
    .run();
}
const matchesOf = (id: string) =>
  app.db
    .select()
    .from(bankTransactionMatches)
    .where(eq(bankTransactionMatches.bankTransactionSourceId, id))
    .all();
const line = (id: string) =>
  app.db.select().from(bankTransactions).where(eq(bankTransactions.sourceId, id)).get();

it("an expense made from a line with an old one-way link drops it, and comes back to it when restored", async () => {
  oneWayFrom("out");
  const res = await app.request("POST", "/api/banking/transactions/out/create-expense", {});
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  const made = res.json;
  expect(matchesOf("out")).toEqual([]);
  await api("DELETE", `resources/expenses/${made.expenseSourceId}`);
  expect(line("out")?.matchedExpenseSourceId).toBeNull();
  await api("POST", `resources/expenses/${made.expenseSourceId}/actions/restore`, {});
  expect(line("out")?.matchedExpenseSourceId).toBe(made.expenseSourceId);
});

it("restoring a deleted record matches it back over an old one-way link", async () => {
  app.db.delete(bankTransactionMatches).run();
  const income = await api("POST", "resources/otherIncomes", {
    sourceName: "Example Shop",
    categoryName: "Online Sales",
    paymentType: "Bank Transfer",
    amount: "500.00",
    currencyCode: "USD",
    date: "2026-12-01",
  });
  await api("POST", "banking/transactions/in/match", {
    type: "other_income",
    sourceId: income.sourceId,
  });
  await api("DELETE", `resources/otherIncomes/${income.sourceId}`);
  app.db
    .insert(bankTransactionMatches)
    .values({
      bankTransactionSourceId: "in",
      matchType: "transfer",
      matchSourceId: "out",
      createdAt: "2026-12-01T00:00:00.000Z",
    })
    .run();
  expect((await page()).status).toBe("unmatched");
  await api("POST", `resources/otherIncomes/${income.sourceId}/actions/restore`, {});
  expect(matchesOf("in")).toMatchObject([
    { matchType: "other_income", matchSourceId: income.sourceId },
  ]);
  expect((await page()).status).toBe("matched");
});

it("treats an old one-way link as unmatched on every read", async () => {
  const { db } = app;
  const posts = () =>
    loadLedgerLines(db, { baseCurrency: "USD", invoices: [], invoiceLines: [], payments: [] }).some(
      (line) => line.entryId === "bankacct-in",
    );
  expect(posts()).toBe(true);
  db.delete(bankTransactionMatches)
    .where(eq(bankTransactionMatches.bankTransactionSourceId, "out"))
    .run();
  db.update(bankTransactions)
    .set({ status: "unmatched" })
    .where(eq(bankTransactions.sourceId, "out"))
    .run();
  expect(posts()).toBe(false);
  const id = reconcile();
  setCleared(db, id, ["in"], true);
  const rec = getReconciliation(db, id);
  expect(rec.transactions[0].match).toBeNull();
  expect(rec.summary.unmatchedClearedCount).toBe(1);
  const unmatched = { sourceId: "in", status: "unmatched", matchLabel: null };
  expect(await page()).toMatchObject(unmatched);
  expect(await api("GET", "resources/bankTransactions")).toContainEqual(
    expect.objectContaining(unmatched),
  );
  expect(await api("GET", "resources/bankTransactions/in")).toMatchObject({ status: "unmatched" });
  const report = runReport(db, "bank-reconciliation-summary", {
    currency: "USD",
    start: "2026-12-01",
    end: "2026-12-01",
  });
  expect(report.summaryCards).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ label: "Matched in Books", value: 0 }),
      expect.objectContaining({ label: "Unmatched Balance", value: 500 }),
    ]),
  );
  expect(suggestTransfers(db)).toHaveLength(2);
});

it.each(["reconciled", "date", "open"])(
  "an old one-way link in a closed period still posts (%s)",
  async (period) => {
    const { db } = app;
    const posts = () =>
      loadLedgerLines(db, {
        baseCurrency: "USD",
        invoices: [],
        invoiceLines: [],
        payments: [],
      }).some((l) => l.entryId === "bankacct-in");
    if (period === "reconciled") {
      const id = reconcile();
      setCleared(db, id, ["in"], true);
      completeReconciliation(db, id, null);
    }
    // Only "in" (dated 2026-12-01) is in the locked period; "out" is dated after it.
    if (period === "date")
      writeSettingsSection(db, "accounting", { financialLockDate: "2026-12-01" });
    oneWayFrom("in");
    const closed = period !== "open";
    expect(posts()).toBe(closed);
    expect((await page()).status).toBe(closed ? "matched" : "unmatched");
    // A kept one-way link is still not a pair: it never releases the other side's new match.
    expect(transferCounterpart(db, "in")).toBeNull();
    // ...and it isn't dropped as dead when the line is touched.
    dropOneWayTransfer(db, "in");
    expect(matchesOf("in")).toHaveLength(closed ? 1 : 0);
  },
);
