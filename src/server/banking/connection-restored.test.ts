/**
 * #976 follow-up (review on #984): a broken bank feed that works again is recorded in the Audit Log
 * (`banking.connection_restored`) however it comes back: a sync of a SimpleFIN account (which
 * rewrites the account's raw_json), a new Plaid Link, or connecting SimpleFIN again.
 */
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { simplefinConnectionId } from "../../shared/simplefin-ids";
import { configureBankingEnv } from "../services/banking-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { syncAndTrackHealth } from "./bank-refresh";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureBankingEnv({});
  vi.unstubAllGlobals();
});

const VARS = {
  SETTINGS_ENCRYPTION_KEY: "test-key",
  PLAID_CLIENT_ID: "client",
  PLAID_SECRET: "secret",
};
const ACCESS_URL = "https://user:pass@bridge.simplefin.org/simplefin";

/** Plaid and a SimpleFIN bridge, each with one account and no transactions. */
function fakeBanks() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const u = new URL(url);
      if (u.hostname === "bridge.simplefin.org")
        return Response.json({
          accounts: [
            {
              id: "ACT-1",
              name: "Business Checking",
              currency: "USD",
              balance: "100",
              org: { name: "Second Example Bank" },
              transactions: [],
            },
          ],
        });
      if (u.pathname === "/item/public_token/exchange")
        return Response.json({ access_token: "access-sandbox-1", item_id: "item1" });
      if (u.pathname === "/accounts/get")
        return Response.json({
          accounts: [
            {
              account_id: "acc1",
              name: "Checking",
              type: "depository",
              subtype: "checking",
              balances: { current: 100, iso_currency_code: "USD" },
            },
          ],
        });
      if (u.pathname === "/transactions/sync")
        return Response.json({ added: [], removed: [], next_cursor: "c1", has_more: false });
      return Response.json({ error_code: "NOT_FOUND" }, { status: 404 });
    }),
  );
}

async function setup() {
  fakeBanks();
  const t = createTestApp({ vars: VARS });
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  configureBankingEnv(VARS);
  const conn = (sourceId: string) =>
    t.db
      .select()
      .from(schema.bankConnections)
      .where(eq(schema.bankConnections.sourceId, sourceId))
      .get()!;
  /** Marks a connection broken, as a failed sync does (markConnectionBroken). */
  const breakIt = (sourceId: string, status = "disconnected") => {
    const raw = conn(sourceId).rawJson as Record<string, unknown>;
    t.db
      .update(schema.bankConnections)
      .set({
        status,
        rawJson: {
          ...raw,
          connection_error: { message: "Sign in again", at: "2026-12-01T00:00:00.000Z" },
        },
      })
      .where(eq(schema.bankConnections.sourceId, sourceId))
      .run();
  };
  const restored = () =>
    (
      t.sqlite
        .prepare(
          "SELECT source, payload_json AS p FROM app_events WHERE type = 'banking.connection_restored' ORDER BY id",
        )
        .all() as Array<{ source: string; p: string }>
    ).map((r) => ({ source: r.source, ...JSON.parse(r.p) }));
  return { t, conn, breakIt, restored };
}

describe("banking.connection_restored", () => {
  it("is recorded when a broken SimpleFIN account works again on a sync", async () => {
    const s = await setup();
    expect(
      (await s.t.request("POST", "/api/banking/simplefin/connect", { accessUrl: ACCESS_URL }))
        .status,
    ).toBe(200);
    const id = simplefinConnectionId("ACT-1");
    s.breakIt(id);

    await syncAndTrackHealth({ db: s.t.db, recordEvent: s.t.services.recordEvent }, id, "test");
    expect(s.conn(id).status).toBe("connected");
    expect(s.restored()).toEqual([
      expect.objectContaining({ connectionSourceId: id, institutionName: "Second Example Bank" }),
    ]);
    // A later sync is not a restore.
    await syncAndTrackHealth({ db: s.t.db, recordEvent: s.t.services.recordEvent }, id, "test");
    expect(s.restored()).toHaveLength(1);
  });

  it("is recorded when SimpleFIN is connected again for a broken account", async () => {
    const s = await setup();
    expect(
      (await s.t.request("POST", "/api/banking/simplefin/connect", { accessUrl: ACCESS_URL }))
        .status,
    ).toBe(200);
    const id = simplefinConnectionId("ACT-1");
    s.breakIt(id);

    const res = await s.t.request("POST", "/api/banking/simplefin/connect", {
      accessUrl: ACCESS_URL,
    });
    expect(res.status).toBe(200);
    expect(s.conn(id).status).toBe("connected");
    expect(s.restored()).toEqual([expect.objectContaining({ connectionSourceId: id })]);
  });

  it("is recorded when a broken Plaid account is connected through a new Plaid Link", async () => {
    const s = await setup();
    expect(
      (await s.t.request("POST", "/api/banking/plaid/exchange", { publicToken: "public-1" }))
        .status,
    ).toBe(200);
    s.breakIt("plaid-acc1");

    const res = await s.t.request("POST", "/api/banking/plaid/exchange", {
      publicToken: "public-2",
    });
    expect(res.status).toBe(200);
    expect(s.conn("plaid-acc1").status).toBe("connected");
    expect(s.restored()).toEqual([expect.objectContaining({ connectionSourceId: "plaid-acc1" })]);
    // Connecting a login that wasn't broken records nothing more.
    await s.t.request("POST", "/api/banking/plaid/exchange", { publicToken: "public-3" });
    expect(s.restored()).toHaveLength(1);
  });

  it("is recorded once when a disconnected Plaid account is reconnected and synced", async () => {
    const s = await setup();
    expect(
      (await s.t.request("POST", "/api/banking/plaid/exchange", { publicToken: "public-1" }))
        .status,
    ).toBe(200);
    s.breakIt("plaid-acc1", "unlinked");

    const res = await s.t.request("POST", "/api/banking/connections/plaid-acc1/sync", {
      reconnect: true,
    });
    expect(res.status).toBe(200);
    expect(s.conn("plaid-acc1").status).toBe("connected");
    expect(s.restored()).toEqual([expect.objectContaining({ connectionSourceId: "plaid-acc1" })]);
  });
});
