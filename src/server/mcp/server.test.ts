/**
 * End-to-end tests for Personal Access Tokens (/api/auth/tokens) and the MCP Streamable HTTP
 * endpoint (/api/mcp), through the real Start route handlers and DO ops against in-memory SQLite.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { INVOICE_ACTIONS, MCP_MAX_BATCH, MCP_PROTOCOL_VERSION } from "./server";
import { MCP_RATE_LIMIT } from "../ops/mcp";
import { MCP_UNAUTHENTICATED_LIMIT } from "../ops/execute";
import { ReportInput } from "../ops/domain-reporting";
import { KNOWN_REPORT_TYPES } from "../repositories/reports";
import { APP_VERSION } from "../../shared/version";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setupOwner() {
  t = createTestApp();
  const res = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(res.status).toBe(200);
  return t;
}

async function mcpPost(app: ReturnType<typeof createTestApp>, body: unknown, token?: string) {
  return app.request("POST", "/api/mcp", body, {
    Cookie: "",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  });
}

describe("personal access tokens (/api/auth/tokens)", () => {
  it("creates, lists, uses, and revokes a personal access token", async () => {
    const app = await setupOwner();

    const created = await app.request("POST", "/api/auth/tokens", {
      name: "Claude Desktop",
      readOnly: false,
    });
    expect(created.status).toBe(201);
    expect(created.json.ok).toBe(true);
    expect(created.json.token).toMatch(/^fbos_[A-Za-z0-9_-]+$/);
    expect(created.json.data).toMatchObject({
      name: "Claude Desktop",
      readOnly: false,
    });
    const rawToken: string = created.json.token;
    const tokenId: string = created.json.data.id;

    // Listing never returns the raw secret, only the prefix.
    const listed = await app.request("GET", "/api/auth/tokens");
    expect(listed.status).toBe(200);
    expect(listed.json.data).toHaveLength(1);
    expect(listed.json.data[0].id).toBe(tokenId);
    expect(JSON.stringify(listed.json)).not.toContain(rawToken);

    // Token authenticates REST API requests without a cookie.
    const profile = await app.request("GET", "/api/business-profile", undefined, {
      Cookie: "",
      Authorization: `Bearer ${rawToken}`,
    });
    expect(profile.status).toBe(200);
    expect(profile.json.name).toBe(TEST_BUSINESS.name);

    // An API token cannot mint or revoke other API tokens.
    const mintAttempt = await app.request(
      "POST",
      "/api/auth/tokens",
      { name: "Nested" },
      { Cookie: "", Authorization: `Bearer ${rawToken}` },
    );
    expect(mintAttempt.status).toBe(403);

    const revokeAttempt = await app.request("DELETE", `/api/auth/tokens/${tokenId}`, undefined, {
      Cookie: "",
      Authorization: `Bearer ${rawToken}`,
    });
    expect(revokeAttempt.status).toBe(403);

    // Revoking from the signed-in session immediately invalidates the token.
    const revoked = await app.request("DELETE", `/api/auth/tokens/${tokenId}`);
    expect(revoked.status).toBe(200);

    const afterRevoke = await app.request("GET", "/api/business-profile", undefined, {
      Cookie: "",
      Authorization: `Bearer ${rawToken}`,
    });
    expect(afterRevoke.status).toBe(401);
  });

  it("blocks mutating REST calls when using a read-only token", async () => {
    const app = await setupOwner();
    const created = await app.request("POST", "/api/auth/tokens", {
      name: "Read Only",
      readOnly: true,
    });
    expect(created.status).toBe(201);
    const token: string = created.json.token;

    const getRes = await app.request("GET", "/api/resources/clients", undefined, {
      Cookie: "",
      Authorization: `Bearer ${token}`,
    });
    expect(getRes.status).toBe(200);

    const postRes = await app.request(
      "POST",
      "/api/resources/clients",
      { organization: "Blocked Corp" },
      { Cookie: "", Authorization: `Bearer ${token}` },
    );
    expect(postRes.status).toBe(403);
    expect(postRes.json.error).toMatch(/read-only/i);
  });
});

describe("MCP server (/api/mcp)", () => {
  it("requires authentication and sets WWW-Authenticate on 401", async () => {
    const app = await setupOwner();
    const res = await mcpPost(app, { jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("Bearer");
  });

  it("handles initialize, notifications, ping, batch requests, and JSON-RPC errors", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "MCP Client" })).json;

    const init = await mcpPost(
      app,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", clientInfo: { name: "test" } },
      },
      token,
    );
    expect(init.status).toBe(200);
    expect(init.headers.get("mcp-protocol-version")).toBe(MCP_PROTOCOL_VERSION);
    expect(init.json).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "bosbooks", version: APP_VERSION },
      },
    });

    // Notification returns 202 Accepted with empty body.
    const notif = await mcpPost(
      app,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      token,
    );
    expect(notif.status).toBe(202);

    // Batch request with ping + unknown method.
    const batch = await mcpPost(
      app,
      [
        { jsonrpc: "2.0", id: 2, method: "ping" },
        { jsonrpc: "2.0", id: 3, method: "does/not/exist" },
      ],
      token,
    );
    expect(batch.status).toBe(200);
    expect(batch.json).toEqual([
      { jsonrpc: "2.0", id: 2, result: {} },
      {
        jsonrpc: "2.0",
        id: 3,
        error: { code: -32601, message: "Method not found: does/not/exist" },
      },
    ]);

    // GET /api/mcp returns 405 Method Not Allowed.
    const getRes = await app.request("GET", "/api/mcp", undefined, {
      Cookie: "",
      Authorization: `Bearer ${token}`,
    });
    expect(getRes.status).toBe(405);
  });

  it("refuses a JSON-RPC batch over the cap without running any of it", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "MCP Client" })).json;
    const ping = (id: number) => ({ jsonrpc: "2.0", id, method: "ping" });

    const atCap = await mcpPost(
      app,
      Array.from({ length: MCP_MAX_BATCH }, (_, i) => ping(i)),
      token,
    );
    expect(atCap.status).toBe(200);
    expect(atCap.json).toHaveLength(MCP_MAX_BATCH);

    const tooMany = await mcpPost(
      app,
      Array.from({ length: MCP_MAX_BATCH + 1 }, (_, i) => ({
        jsonrpc: "2.0",
        id: i,
        method: "tools/call",
        params: { name: "create_client", arguments: { organization: `Acme ${i}` } },
      })),
      token,
    );
    expect(tooMany.status).toBe(200);
    expect(tooMany.json).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32600 } });
    expect(tooMany.json.error.message).toContain(String(MCP_MAX_BATCH));
    const clients = await app.request("GET", "/api/clients");
    expect(JSON.stringify(clients.json)).not.toContain("Acme 0");
  });

  it("rate limits bad bearer tokens across /api and /api/mcp per IP while keeping token-less OAuth discovery open", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Mine" })).json;
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    const from = (ip: string, auth?: string) =>
      app.request("POST", "/api/mcp", ping, {
        Cookie: "",
        "cf-connecting-ip": ip,
        ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
      });
    const restFrom = (ip: string, auth: string) =>
      app.request("GET", "/api/resources/clients", undefined, {
        Cookie: "",
        "cf-connecting-ip": ip,
        Authorization: `Bearer ${auth}`,
      });

    // A member's own requests from the address don't use up the failed-token allowance.
    for (let i = 0; i < 5; i++) expect((await from("203.0.113.7", token)).status).toBe(200);

    // Split invalid bearer tokens across /api/resources/clients and /api/mcp from the same IP.
    const half = Math.floor(MCP_UNAUTHENTICATED_LIMIT / 2);
    for (let i = 0; i < half; i++) {
      expect((await restFrom("203.0.113.7", "fbos_not-a-real-token")).status).toBe(401);
    }
    for (let i = half; i < MCP_UNAUTHENTICATED_LIMIT; i++) {
      expect((await from("203.0.113.7", "fbos_not-a-real-token")).status).toBe(401);
    }

    // Both /api/mcp and /api/resources/clients return 429 + Retry-After once the shared bucket is full.
    const overMcp = await from("203.0.113.7", "fbos_not-a-real-token");
    expect(overMcp.status).toBe(429);
    expect(Number(overMcp.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(overMcp.headers.get("www-authenticate")).toContain("resource_metadata=");

    const overRest = await restFrom("203.0.113.7", "fbos_not-a-real-token");
    expect(overRest.status).toBe(429);
    expect(Number(overRest.headers.get("retry-after"))).toBeGreaterThan(0);

    // Token-less OAuth discovery probes on /api/mcp are not blocked and still get WWW-Authenticate.
    const discovery = await from("203.0.113.7");
    expect(discovery.status).toBe(401);
    expect(discovery.headers.get("www-authenticate")).toContain("resource_metadata=");
    expect(discovery.headers.get("www-authenticate")).not.toContain("invalid_token");

    // A valid token still works from that address, and other addresses aren't affected.
    expect((await from("203.0.113.7", token)).status).toBe(200);
    expect((await from("198.51.100.9", "fbos_not-a-real-token")).status).toBe(401);

    // Multiple IPv6 addresses in the same /64 share one bucket on /api/resources/clients.
    for (let i = 0; i < MCP_UNAUTHENTICATED_LIMIT; i++) {
      const res = await restFrom(`2001:db8:42:99::${(i + 1).toString(16)}`, "fbos_bad");
      expect(res.status).toBe(401);
    }
    const overV6 = await restFrom("2001:db8:42:99::ffff", "fbos_bad");
    expect(overV6.status).toBe(429);
  });

  it("rate limits each member's MCP messages, counting every message of a batch", async () => {
    const app = await setupOwner();
    const first = (await app.request("POST", "/api/auth/tokens", { name: "One" })).json.token;
    const second = (await app.request("POST", "/api/auth/tokens", { name: "Two" })).json.token;
    const ping = (id: number) => ({ jsonrpc: "2.0", id, method: "ping" });
    const batch = Array.from({ length: MCP_MAX_BATCH }, (_, i) => ping(i));

    // Fill the window with batches, one message short of the limit.
    let sent = 0;
    while (sent + MCP_MAX_BATCH < MCP_RATE_LIMIT) {
      expect((await mcpPost(app, batch, first)).status).toBe(200);
      sent += MCP_MAX_BATCH;
    }
    while (sent < MCP_RATE_LIMIT - 1) {
      expect((await mcpPost(app, ping(sent), first)).status).toBe(200);
      sent += 1;
    }
    // A batch of two goes over the limit (from another token of the same member).
    const over = await mcpPost(app, [ping(1), ping(2)], second);
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(over.json.error).toContain("Too many MCP requests");

    // Refused messages count too, so a client that keeps retrying stays limited.
    expect((await mcpPost(app, ping(1), second)).status).toBe(429);
  });

  it("finds, matches and releases a split deposit using banking permissions", async () => {
    const app = await setupOwner();
    const add = async (kind: string, body: unknown) =>
      (await app.request("POST", "/api/resources/" + kind, body)).json.data.sourceId;
    const bankConnectionSourceId = await add("bankConnections", {
      institutionName: "Example Bank",
      accountName: "Checking",
    });
    const date = "2026-03-01";
    const line = (amount: number) =>
      add("bankTransactions", { bankConnectionSourceId, date, amount });
    const transactionId = await line(-99.99);
    const other = await line(-0.01);
    const sourceId = await add("otherIncome", {
      source: "Example",
      category: "Other",
      date,
      amount: "100",
    });
    const token = async (readOnly: boolean) =>
      (await app.request("POST", "/api/auth/tokens", { name: "Banking", readOnly })).json.token;
    const write = await token(false);
    const read = await token(true);
    const call = async (name: string, args: unknown, auth = write) =>
      (
        await mcpPost(
          app,
          { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
          auth,
        )
      ).json.result.content[0].text;
    const choices = JSON.parse(await call("bank_match_candidates", { transactionId }, read));
    expect(choices.bankTransactions[0].sourceId).toBe(other);
    const args = {
      transactionId,
      additionalTransactionIds: [other],
      records: [{ type: "other_income", sourceId }],
    };
    expect(await call("match_bank_transactions", args, read)).toContain("read-only");
    expect(JSON.parse(await call("match_bank_transactions", args)).groupSize).toBe(2);
    expect(
      JSON.parse(await call("unmatch_bank_transaction", { transactionId: other })).transaction
        .match,
    ).toBeNull();
    expect(
      JSON.parse(await call("bank_match_candidates", { transactionId })).transaction.match,
    ).toBeNull();
  });

  it("executes business, client, invoice, expense, and report tools end-to-end", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Full Access" })).json;

    // tools/list includes both read and write tools for an owner with a read-write token.
    const listRes = await mcpPost(app, { jsonrpc: "2.0", id: 1, method: "tools/list" }, token);
    expect(listRes.status).toBe(200);
    const toolNames: string[] = listRes.json.result.tools.map(
      (tool: { name: string }) => tool.name,
    );
    expect(toolNames).toContain("get_business_profile");
    expect(toolNames).toContain("create_client");
    expect(toolNames).toContain("create_invoice");
    expect(toolNames).toContain("run_report");

    // Create a client via MCP.
    const createClient = await mcpPost(
      app,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "create_client",
          arguments: {
            data: {
              organization: "Acme Widgets",
              email: "billing@example.com",
              currencyCode: "USD",
            },
          },
        },
      },
      token,
    );
    expect(createClient.status).toBe(200);
    expect(createClient.json.result.isError).toBeUndefined();
    const clientPayload = JSON.parse(createClient.json.result.content[0].text);
    const clientId = clientPayload.data.sourceId;
    expect(clientId).toBeTruthy();

    // List clients via MCP.
    const listClients = await mcpPost(
      app,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "list_clients", arguments: { q: "Acme" } },
      },
      token,
    );
    const clientsPayload = JSON.parse(listClients.json.result.content[0].text);
    expect(clientsPayload.data).toHaveLength(1);
    expect(clientsPayload.data[0].organization).toBe("Acme Widgets");

    // Create an expense via MCP.
    const createExpense = await mcpPost(
      app,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "create_expense",
          arguments: {
            vendor: "Cloud Hosting",
            amount: 42.5,
            date: "2026-06-01",
            currencyCode: "USD",
            notes: "Monthly server",
          },
        },
      },
      token,
    );
    expect(createExpense.json.result.isError).toBeUndefined();
    const expenseId = JSON.parse(createExpense.json.result.content[0].text).data.sourceId;

    // Expense tools answer in camelCase like the others (sourceId, not source_id).
    const call = async (name: string, args: Record<string, unknown> = {}) =>
      JSON.parse(
        (
          await mcpPost(
            app,
            { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: args } },
            token,
          )
        ).json.result.content[0].text,
      );
    const listed = (await call("list_expenses", { vendor: "Cloud Hosting" })).data[0];
    expect(listed).toMatchObject({ sourceId: expenseId, vendor: "Cloud Hosting" });
    expect(Object.keys(listed).filter((k) => k.includes("_"))).toEqual([]);
    expect(typeof listed.rawJson).toBe("object");
    // List tools return a page (100 rows unless asked), not every row of large books.
    const insertMany = app.sqlite.transaction(() => {
      for (let i = 0; i < 120; i += 1)
        app.sqlite
          .prepare(
            "INSERT INTO expenses (source_id, vendor, amount, currency_code, date, raw_json) VALUES (?, 'Paper & Co.', '1.00', 'USD', '2026-05-01', '{}')",
          )
          .run(`bulk-exp-${i}`);
    });
    insertMany();
    expect((await call("list_expenses")).data).toHaveLength(100);
    expect((await call("list_expenses", { limit: 5, offset: 1 })).data).toHaveLength(5);
    expect((await call("list_expenses", { limit: 5000 })).data).toHaveLength(121);
    const single = (await call("get_expense", { sourceId: expenseId })).data;
    expect(single.expense).toMatchObject({ sourceId: expenseId, currencyCode: "USD" });
    expect(Array.isArray((await call("find_duplicate_expenses")).data ?? [])).toBe(true);

    // Run Profit & Loss report via MCP.
    const pnl = await mcpPost(
      app,
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "run_report",
          arguments: { type: "profit-loss", start: "2026-01-01", end: "2026-12-31" },
        },
      },
      token,
    );
    expect(pnl.json.result.isError).toBeUndefined();
    const reportData = JSON.parse(pnl.json.result.content[0].text);
    expect(reportData.type).toBe("profit-loss");

    // Blocked identity/settings tables cannot be accessed via list_resources.
    const blocked = await mcpPost(
      app,
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "list_resources", arguments: { resource: "users" } },
      },
      token,
    );
    expect(blocked.json.result.isError).toBe(true);
  });

  // Was a bug: run_report left out Tax Payments, Profitability Details and Recurring Revenue
  // Details, and the parameters GET /api/reports/:type takes besides dates, currency and method.
  it("run_report lists every report and parameter the REST route takes", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Full Access" })).json;
    const listRes = await mcpPost(app, { jsonrpc: "2.0", id: 1, method: "tools/list" }, token);
    const tool: { inputSchema: { properties: { type: { enum: string[] } } } } =
      listRes.json.result.tools.find((x: { name: string }) => x.name === "run_report");
    // The other names runReport accepts are true aliases for a listed report (same code and
    // output). account-balances and manual-journal-entry return different output, so both stay
    // listed.
    const aliases = new Set(["time-entry", "profitability-summary", "bank-reconciliation-summary"]);
    expect([...tool.inputSchema.properties.type.enum].sort()).toEqual(
      [...KNOWN_REPORT_TYPES].filter((t) => !aliases.has(t)).sort(),
    );
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(
      Object.keys(ReportInput.shape).sort(),
    );
    // manual-journal-entry returns its own filtered report, not the full journal-entry ledger.
    const manualRes = await mcpPost(
      app,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "run_report", arguments: { type: "manual-journal-entry" } },
      },
      token,
    );
    expect(manualRes.json.result.isError).toBeFalsy();
    expect(JSON.parse(manualRes.json.result.content[0].text).title).toBe("Manual Journal Entries");
  });

  it("lists only invoice actions that exist (#360)", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Full Access" })).json;
    const listRes = await mcpPost(app, { jsonrpc: "2.0", id: 1, method: "tools/list" }, token);
    const tool = listRes.json.result.tools.find(
      (x: { name: string }) => x.name === "invoice_action",
    );
    expect(tool.inputSchema.properties.action.enum).toEqual([...INVOICE_ACTIONS]);
    expect(tool.description).toContain("create_payment");
    expect(tool.description).not.toMatch(/mark-sent|record-payment/);
    const invoice = (
      await app.request("POST", "/api/resources/invoices", {
        status: "draft",
        lines: [{ name: "Consulting", qty: 1, unitCost: 100 }],
      })
    ).json.data;
    // Every listed action is one the server knows (no "Unknown action").
    for (const action of INVOICE_ACTIONS) {
      // These need email or credit setup.
      if (action === "send_by_email" || action === "apply_credit" || action === "send_reminder")
        continue;
      const res = await mcpPost(
        app,
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "invoice_action", arguments: { sourceId: invoice.sourceId, action } },
        },
        token,
      );
      expect(res.json.result.content[0].text, action).not.toContain("Unknown action");
    }
    // An action the tool doesn't list is refused, even one the server knows for other records.
    for (const action of ["stop_timer", "resolve_duplicate", "accept"]) {
      const res = await mcpPost(
        app,
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "invoice_action", arguments: { sourceId: invoice.sourceId, action } },
        },
        token,
      );
      expect(res.json.result.isError, action).toBe(true);
      expect(res.json.result.content[0].text, action).toContain("action must be one of");
    }
  });

  it("enforces read-only tokens and role-based permissions in MCP", async () => {
    const app = await setupOwner();

    // Read-only owner token hides write tools and rejects direct write calls.
    const { token: roToken } = (
      await app.request("POST", "/api/auth/tokens", { name: "RO", readOnly: true })
    ).json;
    const roList = await mcpPost(app, { jsonrpc: "2.0", id: 1, method: "tools/list" }, roToken);
    const roNames: string[] = roList.json.result.tools.map((tool: { name: string }) => tool.name);
    expect(roNames).toContain("list_clients");
    expect(roNames).not.toContain("create_client");
    expect(roNames).not.toContain("delete_resource");

    const roWrite = await mcpPost(
      app,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "create_client", arguments: { data: { organization: "Nope" } } },
      },
      roToken,
    );
    expect(roWrite.json.result.isError).toBe(true);
    expect(roWrite.json.result.content[0].text).toMatch(/read-only/i);

    // Invite a contractor, activate them, sign in as them, and mint a contractor token.
    const invited = await app.request("POST", "/api/team-members", {
      firstName: "Casey",
      lastName: "Dev",
      email: "casey@example.com",
      role: "contractor",
    });
    expect(invited.status).toBe(201);
    const inviteToken = new URL(invited.json.inviteUrl).searchParams.get("reset")!;

    app.setCookie("");
    const accepted = await app.request("POST", "/api/auth/reset-password", {
      token: inviteToken,
      password: "ContractorPassword123!",
    });
    expect(accepted.status).toBe(200);

    const contractorTokenRes = await app.request("POST", "/api/auth/tokens", {
      name: "Contractor MCP",
    });
    expect(contractorTokenRes.status).toBe(201);
    const contractorToken: string = contractorTokenRes.json.token;

    // Contractor can list time entries, but cannot run financial reports or list clients.
    const cList = await mcpPost(
      app,
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
      contractorToken,
    );
    const cNames: string[] = cList.json.result.tools.map((tool: { name: string }) => tool.name);
    expect(cNames).toContain("list_time_entries");
    expect(cNames).not.toContain("run_report");
    expect(cNames).not.toContain("create_invoice");

    const forbidden = await mcpPost(
      app,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "run_report", arguments: { type: "profit-loss" } },
      },
      contractorToken,
    );
    expect(forbidden.json.result.isError).toBe(true);
  });

  it("exposes MCP resources (business, dashboard, schema catalog)", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Resources" })).json;

    const listed = await mcpPost(app, { jsonrpc: "2.0", id: 1, method: "resources/list" }, token);
    expect(listed.status).toBe(200);
    const uris = listed.json.result.resources.map((r: { uri: string }) => r.uri);
    expect(uris).toEqual([
      "bosbooks://business",
      "bosbooks://dashboard",
      "bosbooks://schema/resources",
    ]);

    const schemaRead = await mcpPost(
      app,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "resources/read",
        params: { uri: "bosbooks://schema/resources" },
      },
      token,
    );
    expect(schemaRead.status).toBe(200);
    const parsed = JSON.parse(schemaRead.json.result.contents[0].text);
    expect(parsed.resources).toContain("invoices");
    expect(parsed.reports).toContain("profit-loss");

    // The URI from before the rename to BosBooks still reads the same resource.
    const legacyRead = await mcpPost(
      app,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "resources/read",
        params: { uri: "freshbos://schema/resources" },
      },
      token,
    );
    expect(legacyRead.status).toBe(200);
    expect(legacyRead.json.result.contents[0].uri).toBe("freshbos://schema/resources");
    expect(JSON.parse(legacyRead.json.result.contents[0].text)).toEqual(parsed);
  });

  it("accepts clientRequestId on money-creating tools so repeats count once and changed details fail", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Idem MCP" })).json;
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await mcpPost(
        app,
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
        token,
      );
      expect(res.status).toBe(200);
      return res.json.result as { isError?: boolean; content: Array<{ text: string }> };
    };

    // create_expense accepts clientRequestId, replays once, and refuses changed amount.
    const expArgs = {
      vendor: "MCP Coffee",
      amount: "12.50",
      date: "2026-02-10",
      clientRequestId: "mcp-exp-1",
    };
    const e1 = await call("create_expense", expArgs);
    expect(e1.isError).toBeUndefined();
    const e1Data = JSON.parse(e1.content[0].text);
    const e2 = await call("create_expense", expArgs);
    expect(e2.isError).toBeUndefined();
    const e2Data = JSON.parse(e2.content[0].text);
    expect(e2Data.replayed).toBe(true);
    expect(e2Data.data.sourceId).toBe(e1Data.data.sourceId);

    const eConflict = await call("create_expense", { ...expArgs, amount: "20.00" });
    expect(eConflict.isError).toBe(true);
    expect(eConflict.content[0].text).toMatch(/different details/i);

    // create_invoice + create_payment + create_resource(bills, billPayments) accept clientRequestId.
    const client = (
      await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data;
    const inv1 = JSON.parse(
      (
        await call("create_invoice", {
          data: {
            clientSourceId: client.sourceId,
            status: "sent",
            createDate: "2026-02-01",
            lines: [{ name: "Work", qty: 1, unitCost: 100 }],
          },
          clientRequestId: "mcp-inv-1",
        })
      ).content[0].text,
    );
    const inv2 = JSON.parse(
      (
        await call("create_invoice", {
          data: {
            clientSourceId: client.sourceId,
            status: "sent",
            createDate: "2026-02-01",
            lines: [{ name: "Work", qty: 1, unitCost: 100 }],
          },
          clientRequestId: "mcp-inv-1",
        })
      ).content[0].text,
    );
    expect(inv2.replayed).toBe(true);
    expect(inv2.data.sourceId).toBe(inv1.data.sourceId);

    const pay1 = JSON.parse(
      (
        await call("create_payment", {
          data: {
            invoiceSourceId: inv1.data.sourceId,
            amount: "40.00",
            date: "2026-02-10",
            type: "Check",
          },
          clientRequestId: "mcp-pay-1",
        })
      ).content[0].text,
    );
    const pay2 = JSON.parse(
      (
        await call("create_payment", {
          data: {
            invoiceSourceId: inv1.data.sourceId,
            amount: "40.00",
            date: "2026-02-10",
            type: "Check",
          },
          clientRequestId: "mcp-pay-1",
        })
      ).content[0].text,
    );
    expect(pay2.replayed).toBe(true);
    expect(pay2.data.sourceId).toBe(pay1.data.sourceId);

    const payDiff = await call("create_payment", {
      data: {
        invoiceSourceId: inv1.data.sourceId,
        amount: "60.00",
        date: "2026-02-10",
        type: "Check",
      },
      clientRequestId: "mcp-pay-1",
    });
    expect(payDiff.isError).toBe(true);
    expect(payDiff.content[0].text).toMatch(/different details/i);

    // tools/list advertises clientRequestId on money-creating tools.
    const listed = await mcpPost(app, { jsonrpc: "2.0", id: 2, method: "tools/list" }, token);
    const byName = new Map(
      (
        listed.json.result.tools as Array<{
          name: string;
          inputSchema: { properties?: Record<string, unknown> };
        }>
      ).map((tool) => [tool.name, tool]),
    );
    for (const toolName of [
      "create_invoice",
      "create_expense",
      "create_payment",
      "create_resource",
      "invoice_action",
    ]) {
      expect(byName.get(toolName)?.inputSchema.properties, toolName).toHaveProperty(
        "clientRequestId",
      );
    }
  });
});
