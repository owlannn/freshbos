import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { DatabaseClient } from "../../db/client";
import { migrateDatabase } from "../../db/migrations";
import * as schema from "../../db/schema";
import {
  configureBankingEnv,
  exchangePlaidPublicToken,
  parseAndImportBankStatement,
  syncBankConnection,
} from "../services/banking-service";
import { bankRefreshPendingAt } from "./bank-refresh";
import {
  disconnectBankConnection,
  planBankConnectionRemoval,
  removeBankConnection,
} from "./connection-removal";
import { createBankLedgerAccount, giveNewBankAccountLedgerAccount } from "./ledger-account";
import { ensureDefaultChartOfAccounts } from "../repositories/chart-of-accounts";
import {
  loadChart,
  resolveRoleAccounts,
  SUB_ACCOUNT_PREFIX,
} from "../repositories/account-mapping";

let sqlite: Database.Database;
let db: DatabaseClient;

beforeEach(() => {
  sqlite = new Database(":memory:");
  migrateDatabase(sqlite);
  db = drizzle(sqlite, { schema }) as unknown as DatabaseClient;
  sqlite
    .prepare(
      "INSERT INTO business_settings (business_source_id, company_name, base_currency, country, raw_json) VALUES ('b1', 'Acme Inc.', 'USD', 'US', '{}')",
    )
    .run();
});

afterEach(() => {
  sqlite.close();
  vi.unstubAllGlobals();
  configureBankingEnv({});
});

const all = (sql: string) => sqlite.prepare(sql).all() as Array<Record<string, unknown>>;
const count = (sql: string) => (sqlite.prepare(sql).get() as { n: number }).n;

const CSV = [
  "Date,Description,Amount",
  "2026-12-02,Office Supplies Co,-42.50",
  "2026-12-03,Coffee Roasters,-8.75",
  "2026-12-04,Paper Store,-19.00",
  "2026-12-05,Client Deposit,1200.00",
].join("\n");

function importStatement() {
  sqlite
    .prepare(
      `INSERT INTO bank_connections (source_id, institution_name, account_name, status, raw_json) VALUES ('bank-1', 'First Bank', 'Checking', 'manual', '{"provider":"manual"}')`,
    )
    .run();
  parseAndImportBankStatement(db, {
    content: CSV,
    filename: "statement.csv",
    bankConnectionSourceId: "bank-1",
    autoConvertExpenses: true,
  });
  const txs = all(
    "SELECT source_id, merchant, matched_expense_source_id FROM bank_transactions ORDER BY date",
  );
  expect(txs).toHaveLength(4);
  return txs;
}

describe("removing a bank account", () => {
  it("deletes its transactions and the untouched expenses made from them, and keeps edited ones", () => {
    const txs = importStatement();
    const [supplies, coffee, paper, deposit] = txs;
    // The user edited one expense, and matched the deposit to other income.
    sqlite
      .prepare("UPDATE expenses SET vendor = 'Office Supplies (edited)' WHERE source_id = ?")
      .run(supplies.matched_expense_source_id);
    sqlite
      .prepare("UPDATE expenses SET has_receipt = 1 WHERE source_id = ?")
      .run(paper.matched_expense_source_id);
    sqlite
      .prepare(
        "INSERT INTO bank_transaction_matches (bank_transaction_source_id, match_type, match_source_id, created_at) VALUES (?, 'other_income', 'inc-1', '2026-12-05')",
      )
      .run(deposit.source_id);

    expect(planBankConnectionRemoval(db, "bank-1")).toMatchObject({
      transactions: 4,
      expensesDeleted: 1,
      expensesKept: 2,
      matchesRemoved: 1,
      blockedReason: null,
      feed: false,
    });

    return removeBankConnection(db, "bank-1").then((result) => {
      expect(result.expensesDeleted).toBe(1);
      expect(count("SELECT COUNT(*) AS n FROM bank_transactions")).toBe(0);
      expect(count("SELECT COUNT(*) AS n FROM bank_connections")).toBe(0);
      expect(count("SELECT COUNT(*) AS n FROM bank_transaction_matches")).toBe(0);
      const expenses = all(
        "SELECT source_id, visibility_state, transaction_source_id FROM expenses",
      );
      const byId = new Map(expenses.map((e) => [e.source_id, e]));
      expect(byId.get(coffee.matched_expense_source_id)?.visibility_state).toBe(1);
      for (const kept of [supplies, paper]) {
        expect(byId.get(kept.matched_expense_source_id)).toMatchObject({
          visibility_state: 0,
          transaction_source_id: null,
        });
      }
    });
  });

  it("refuses an account with a completed reconciliation, and changes nothing", async () => {
    const [tx] = importStatement();
    sqlite
      .prepare(
        "INSERT INTO bank_reconciliations (source_id, bank_connection_source_id, statement_end_date, opening_balance_minor, ending_balance_minor, currency_code, status, created_at, updated_at) VALUES ('rec-1', 'bank-1', '2026-12-31', 0, 0, 'USD', 'completed', 'now', 'now')",
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO bank_reconciliation_items (reconciliation_source_id, bank_transaction_source_id, amount_minor) VALUES ('rec-1', ?, 4250)",
      )
      .run(tx.source_id);
    expect(planBankConnectionRemoval(db, "bank-1").blockedReason).toMatch(
      /completed reconciliation/,
    );
    await expect(removeBankConnection(db, "bank-1")).rejects.toMatchObject({ status: 409 });
    expect(count("SELECT COUNT(*) AS n FROM bank_transactions")).toBe(4);
    expect(count("SELECT COUNT(*) AS n FROM expenses WHERE visibility_state = 0")).toBe(3);
  });

  it("removes an unused Chart of Accounts sub-account when its bank account is removed (#1077)", async () => {
    sqlite
      .prepare(
        `INSERT INTO bank_connections (source_id, institution_name, account_name, account_type, currency_code, status, raw_json) VALUES ('bank-unused', 'Acme Bank', 'Operating', 'checking', 'USD', 'manual', '{"provider":"manual"}')`,
      )
      .run();
    giveNewBankAccountLedgerAccount(db, "bank-unused");

    const conn = sqlite
      .prepare("SELECT account_source_id FROM bank_connections WHERE source_id = 'bank-unused'")
      .get() as { account_source_id: string | null };
    expect(conn.account_source_id).toMatch(/^sub:/);
    const subId = conn.account_source_id!.slice(SUB_ACCOUNT_PREFIX.length);
    expect(
      count(`SELECT COUNT(*) AS n FROM journal_entry_sub_accounts WHERE source_id = '${subId}'`),
    ).toBe(1);

    expect(planBankConnectionRemoval(db, "bank-unused")).toMatchObject({
      ledgerAccountRemoved: true,
      ledgerAccountKept: false,
      ledgerAccountName: "Operating",
      blockedReason: null,
    });

    const result = await removeBankConnection(db, "bank-unused");
    expect(result).toMatchObject({
      ledgerAccountRemoved: true,
      ledgerAccountKept: false,
      ledgerAccountName: "Operating",
    });
    expect(
      count(`SELECT COUNT(*) AS n FROM journal_entry_sub_accounts WHERE source_id = '${subId}'`),
    ).toBe(0);
    expect(
      count("SELECT COUNT(*) AS n FROM bank_connections WHERE source_id = 'bank-unused'"),
    ).toBe(0);
  });

  it("keeps the Chart of Accounts sub-account when it has posted journal lines (#1077)", async () => {
    sqlite
      .prepare(
        `INSERT INTO bank_connections (source_id, institution_name, account_name, account_type, currency_code, status, raw_json) VALUES ('bank-posted', 'Acme Bank', 'Payroll', 'checking', 'USD', 'manual', '{"provider":"manual"}')`,
      )
      .run();
    createBankLedgerAccount(db, "bank-posted");

    const conn = sqlite
      .prepare("SELECT account_source_id FROM bank_connections WHERE source_id = 'bank-posted'")
      .get() as { account_source_id: string };
    const subId = conn.account_source_id.slice(SUB_ACCOUNT_PREFIX.length);
    const sub = sqlite
      .prepare(
        "SELECT parent_account_source_id FROM journal_entry_sub_accounts WHERE source_id = ?",
      )
      .get(subId) as { parent_account_source_id: string };

    // Post a journal line directly to this sub-account.
    sqlite
      .prepare(
        `INSERT INTO journal_entry_details (source_id, account_source_id, sub_account_source_id, description, user_entered_date, debit_amount, credit_amount, currency_code, raw_json) VALUES ('jed-1', ?, ?, 'Manual adjustment', '2026-12-01', '100.00', '0.00', 'USD', '{}')`,
      )
      .run(sub.parent_account_source_id, subId);

    expect(planBankConnectionRemoval(db, "bank-posted")).toMatchObject({
      ledgerAccountRemoved: false,
      ledgerAccountKept: true,
      ledgerAccountName: "Payroll",
    });

    const result = await removeBankConnection(db, "bank-posted");
    expect(result).toMatchObject({
      ledgerAccountRemoved: false,
      ledgerAccountKept: true,
      ledgerAccountName: "Payroll",
    });
    expect(
      count(`SELECT COUNT(*) AS n FROM journal_entry_sub_accounts WHERE source_id = '${subId}'`),
    ).toBe(1);
    expect(
      count("SELECT COUNT(*) AS n FROM bank_connections WHERE source_id = 'bank-posted'"),
    ).toBe(0);
  });

  it("never deletes a sub-account shared by another bank account or a core system account (#1077)", async () => {
    // 1. Sub-account shared by two bank connections.
    sqlite
      .prepare(
        `INSERT INTO bank_connections (source_id, institution_name, account_name, account_type, currency_code, status, raw_json) VALUES ('bank-a', 'Acme Bank', 'Shared Checking', 'checking', 'USD', 'manual', '{"provider":"manual"}')`,
      )
      .run();
    createBankLedgerAccount(db, "bank-a");
    const shared = sqlite
      .prepare("SELECT account_source_id FROM bank_connections WHERE source_id = 'bank-a'")
      .get() as { account_source_id: string };
    const sharedSubId = shared.account_source_id.slice(SUB_ACCOUNT_PREFIX.length);
    sqlite
      .prepare(
        `INSERT INTO bank_connections (source_id, institution_name, account_name, account_type, currency_code, status, account_source_id, raw_json) VALUES ('bank-b', 'Acme Bank', 'Shared Checking 2', 'checking', 'USD', 'manual', ?, '{"provider":"manual"}')`,
      )
      .run(shared.account_source_id);

    expect(planBankConnectionRemoval(db, "bank-a")).toMatchObject({
      ledgerAccountRemoved: false,
      ledgerAccountKept: true,
    });
    await removeBankConnection(db, "bank-a");
    expect(
      count(
        `SELECT COUNT(*) AS n FROM journal_entry_sub_accounts WHERE source_id = '${sharedSubId}'`,
      ),
    ).toBe(1);

    // 2. Bank connection pointing directly to the core Cash system account.
    ensureDefaultChartOfAccounts(db, "USD");
    const cashId = resolveRoleAccounts(loadChart(db)).cash.accountSourceId!;
    sqlite
      .prepare(
        `INSERT INTO bank_connections (source_id, institution_name, account_name, account_type, currency_code, status, account_source_id, raw_json) VALUES ('bank-cash', 'Acme Bank', 'Direct Cash', 'checking', 'USD', 'manual', ?, '{"provider":"manual"}')`,
      )
      .run(cashId);

    expect(planBankConnectionRemoval(db, "bank-cash")).toMatchObject({
      ledgerAccountRemoved: false,
      ledgerAccountKept: true,
    });
    await removeBankConnection(db, "bank-cash");
    expect(
      count(`SELECT COUNT(*) AS n FROM journal_entry_accounts WHERE source_id = '${cashId}'`),
    ).toBe(1);
  });
});

describe("Plaid: disconnect and remove", () => {
  function fakePlaid() {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const path = new URL(url).pathname;
        calls.push(path);
        if (path === "/item/public_token/exchange")
          return Response.json({ access_token: "access-sandbox-1", item_id: "item1" });
        if (path === "/accounts/get")
          return Response.json({
            accounts: ["acc1", "acc2"].map((id) => ({
              account_id: id,
              name: `Account ${id}`,
              mask: id === "acc1" ? "1111" : "2222",
              type: "depository",
              subtype: "checking",
              balances: { current: 100, iso_currency_code: "USD" },
            })),
          });
        if (path === "/transactions/sync")
          return Response.json({
            added: [
              {
                transaction_id: "t1",
                account_id: "acc1",
                date: "2026-12-01",
                name: "Shop one",
                amount: 10,
                iso_currency_code: "USD",
                pending: false,
              },
              {
                transaction_id: "t2",
                account_id: "acc2",
                date: "2026-12-01",
                name: "Shop two",
                amount: 20,
                iso_currency_code: "USD",
                pending: false,
              },
            ],
            removed: [],
            modified: [],
            next_cursor: calls.filter((c) => c === "/transactions/sync").length > 1 ? "2" : "1",
            has_more: false,
          });
        if (path === "/item/remove") return Response.json({ request_id: "r" });
        return Response.json({ error_code: "NOT_FOUND" }, { status: 404 });
      }),
    );
    return calls;
  }

  beforeEach(() => {
    configureBankingEnv({
      SETTINGS_ENCRYPTION_KEY: "test-key",
      PLAID_CLIENT_ID: "client",
      PLAID_SECRET: "secret",
    });
  });

  it("disconnect keeps the history, deletes the token, and revokes the login with the last account", async () => {
    const calls = fakePlaid();
    await exchangePlaidPublicToken(db, { publicToken: "public-sandbox-1" });
    expect(count("SELECT COUNT(*) AS n FROM bank_transactions")).toBe(2);
    expect(count("SELECT COUNT(*) AS n FROM bank_connection_credentials")).toBe(2);

    // The first account: its token goes, but the login stays for the second one.
    const first = await disconnectBankConnection(db, "plaid-acc1");
    expect(first.connection.status).toBe("unlinked");
    expect(first.revocation).toMatchObject({ credentialsDeleted: true, providerRevoked: false });
    expect(calls).not.toContain("/item/remove");
    await expect(syncBankConnection(db, "plaid-acc1")).rejects.toThrow(/disconnected/);

    // The last one: Plaid's /item/remove is called.
    const last = await disconnectBankConnection(db, "plaid-acc2");
    expect(last.revocation.providerRevoked).toBe(true);
    expect(calls.filter((c) => c === "/item/remove")).toHaveLength(1);
    expect(count("SELECT COUNT(*) AS n FROM bank_connection_credentials")).toBe(0);
    // Transactions and expenses stay; nothing is refreshed any more.
    expect(count("SELECT COUNT(*) AS n FROM bank_transactions")).toBe(2);
    expect(count("SELECT COUNT(*) AS n FROM expenses WHERE visibility_state = 0")).toBe(2);
    expect(bankRefreshPendingAt(db)).toBeNull();
  });

  it("a removed account's transactions don't come back through another account's sync", async () => {
    const calls = fakePlaid();
    await exchangePlaidPublicToken(db, { publicToken: "public-sandbox-1" });
    const removed = await removeBankConnection(db, "plaid-acc2");
    expect(removed).toMatchObject({ transactions: 1, expensesDeleted: 1 });
    expect(removed.revocation?.providerRevoked).toBe(false); // acc1 still uses the login
    expect(calls).not.toContain("/item/remove");

    await syncBankConnection(db, "plaid-acc1");
    expect(all("SELECT source_id, bank_connection_source_id FROM bank_transactions")).toEqual([
      { source_id: "plaid-tx-t1", bank_connection_source_id: "plaid-acc1" },
    ]);
    expect(count("SELECT COUNT(*) AS n FROM bank_connections")).toBe(1);
  });
});
