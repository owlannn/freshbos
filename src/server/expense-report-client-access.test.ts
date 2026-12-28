/**
 * The Expense Report follows the member's Client Access for Reconcile expense refunds: those
 * deposits have no client, so a member limited to some clients doesn't see them, as with a report
 * limited to chosen clients. Owners and members with access to every client still do.
 */
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { createTeamMemberRecord } from "./services/auth-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let app: ReturnType<typeof createTestApp>;
let ownerCookie = "";
beforeEach(async () => {
  app = createTestApp();
  const res = await app.request("POST", "/api/setup", {
    business: TEST_BUSINESS,
    owner: TEST_OWNER,
  });
  expect(res.status).toBe(200);
  ownerCookie = app.getCookie();
});
afterEach(() => app.close());

async function add(kind: string, body: unknown) {
  const r = await app.request("POST", "/api/resources/" + kind, body);
  expect(r.status).toBeLessThan(300);
  return r.json.data ?? r.json;
}

async function books() {
  const supplies = await add("expenseCategories", { category: "Example Supplies" });
  const acme = await add("clients", { organization: "Acme Inc.", currencyCode: "USD" });
  const globex = await add("clients", { organization: "Globex", currencyCode: "USD" });
  for (const [client, amount] of [
    [acme, 100],
    [globex, 500],
  ] as const)
    await add("expenses", {
      vendor: "Example Paper Co.",
      currencyCode: "USD",
      date: "2026-02-10",
      amount,
      categorySourceId: supplies.sourceId,
      clientSourceId: client.sourceId,
    });
  // A deposit marked "Expense refund" in Reconcile.
  app.sqlite
    .prepare(
      "INSERT INTO bank_connections (source_id, institution_name, account_name, status, raw_json) VALUES ('bank-1', 'First Bank', 'Checking', 'manual', '{}')",
    )
    .run();
  app.sqlite
    .prepare(
      `INSERT INTO bank_transactions (source_id, bank_connection_source_id, date, amount, currency_code, description, merchant, status, raw_json)
       VALUES ('tx-1', 'bank-1', '2026-02-15', '-250.00', 'USD', 'Refund', 'Example Rebate Co.', 'matched', '{}')`,
    )
    .run();
  app.sqlite
    .prepare(
      "INSERT INTO bank_transaction_matches (bank_transaction_source_id, match_type, match_source_id, created_at) VALUES ('tx-1', 'expense_refund', ?, '2026-02-15')",
    )
    .run(supplies.sourceId);
  return { acme, globex };
}

const member = (clientAccess?: { mode: string; clientIds: string[] }) => {
  const m = createTeamMemberRecord(
    app.db,
    {
      email: `admin-${clientAccess ? "limited" : "full"}@example.com`,
      firstName: "Admin",
      role: "admin",
      ...(clientAccess ? { clientAccess } : {}),
    },
    { status: "Active" },
  );
  return app.sessionCookie(m.userSourceId);
};

async function report(cookie: string, view?: string) {
  app.setCookie(cookie);
  const q = new URLSearchParams({ start: "2026-02-01", end: "2026-02-28", currency: "USD" });
  if (view) q.set("view", view);
  const r = await app.request("GET", "/api/reports/expense-report?" + q);
  expect(r.status).toBe(200);
  const data = r.json.data ?? r.json;
  const rows: Array<{ label: string; cells: unknown[] }> = data.rows;
  const total = rows.find((x) => x.label.startsWith("Total Expenses"))?.cells.at(-1);
  return { total, text: JSON.stringify(rows) };
}

it("leaves expense refunds out for a member whose Client Access is limited", async () => {
  const { acme } = await books();
  const limited = member({ mode: "specific", clientIds: [acme.sourceId] });
  for (const view of [undefined, "details"]) {
    const r = await report(limited, view);
    expect(r.total).toBe(100);
    expect(r.text).not.toContain("Example Rebate Co.");
    expect(r.text).not.toContain("Expense Refunds");
  }
});

it("still counts expense refunds for the owner and a member with access to every client", async () => {
  await books();
  for (const cookie of [ownerCookie, member()]) {
    const r = await report(cookie);
    expect(r.total).toBe(350);
    expect(r.text).toContain("Expense Refunds");
    expect((await report(cookie, "details")).text).toContain("Example Rebate Co.");
  }
});
