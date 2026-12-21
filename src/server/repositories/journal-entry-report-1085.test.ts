/**
 * Journal Entry report (#1085):
 * - Defaults to manual journal entries only (excluding automatic invoice, payment, bill, and
 *   expense ledger postings), matching its description and Accounting → Journal Entries.
 * - Optional `includeAutomatic=1` filter includes all ledger postings across `runReport`,
 *   REST `GET /api/reports/journal-entry`, and MCP `run_report`.
 * - Legacy `manual-journal-entry` alias always returns manual entries only under its title.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "../test-utils";
import { runReport } from "./reports";
import { ensureDefaultChartOfAccounts } from "./chart-of-accounts";

let app: ReturnType<typeof createTestApp>;

async function api(method: string, path: string, body?: unknown) {
  const r = await app.request(method, "/api/" + path, body);
  if (r.status < 200 || r.status >= 300) {
    throw Error(`${method} ${path} ${r.status} ${JSON.stringify(r.json)}`);
  }
  return r.json.data;
}

async function mcpPost(body: unknown, token: string) {
  return app.request("POST", "/api/mcp", body, {
    Authorization: `Bearer ${token}`,
  });
}

beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: { name: "Acme Inc.", country: "US", currency: "USD", timezone: "UTC" },
    owner: TEST_OWNER,
  });
  ensureDefaultChartOfAccounts(app.db, "USD");
});

afterEach(() => app.close());

const YEAR = { start: "2026-01-01", end: "2026-12-31", currency: "USD" };

describe("Journal Entry report (#1085)", () => {
  it("excludes automatic invoice, payment, and bill postings by default and includes them when includeAutomatic=1", async () => {
    const client = await api("POST", "resources/clients", {
      organization: "Acme Inc.",
      email: "jane@example.com",
    });
    const inv = await api("POST", "resources/invoices", {
      clientSourceId: client.sourceId,
      status: "sent",
      createDate: "2026-03-10",
      dueDate: "2026-03-25",
      lines: [{ name: "Consulting", qty: 1, unitCost: 250 }],
    });
    await api("POST", "resources/payments", {
      invoiceSourceId: inv.sourceId,
      amount: 250,
      date: "2026-03-12",
      type: "Bank Transfer",
    });
    const vendor = await api("POST", "resources/billVendors", { name: "Example Supply" });
    await api("POST", "resources/bills", {
      vendorSourceId: vendor.sourceId,
      billNumber: "B-1085",
      issueDate: "2026-03-15",
      dueDate: "2026-03-30",
      lines: [{ description: "Supplies", amount: 75 }],
    });

    // No manual journal entries yet: default journal-entry shows 0 lines and $0 totals.
    const emptyDefault = runReport(app.db, "journal-entry", YEAR);
    expect(emptyDefault.title).toBe("Journal Entry");
    expect(emptyDefault.rows.filter((r) => r.kind !== "total")).toEqual([]);
    expect(emptyDefault.rows.at(-1)?.cells.slice(3)).toEqual([0, 0]);

    // With includeAutomatic=1, invoice, payment, and bill postings appear.
    const allBeforeManual = runReport(app.db, "journal-entry", {
      ...YEAR,
      includeAutomatic: "1",
    });
    const autoLines = allBeforeManual.rows.filter((r) => r.kind === "line");
    expect(autoLines.length).toBeGreaterThanOrEqual(6);
    const autoTotal = allBeforeManual.rows.at(-1)!.cells;
    expect(Number(autoTotal[3])).toBeGreaterThan(0);
    expect(autoTotal[3]).toBe(autoTotal[4]);

    // Now add one manual journal entry ($500 owner contribution).
    await api("POST", "resources/manualJournalEntries", {
      name: "Owner Contribution",
      description: "Initial capital",
      userEnteredDate: "2026-04-01",
      currencyCode: "USD",
      lines: [
        { accountSourceId: "default-1000", debit: 500, description: "Cash deposit" },
        { accountSourceId: "default-3000", credit: 500, description: "Owner equity" },
      ],
    });

    const manualOnly = runReport(app.db, "journal-entry", YEAR);
    expect(manualOnly.rows.filter((r) => r.kind === "section")).toHaveLength(1);
    expect(manualOnly.rows.filter((r) => r.kind === "line")).toHaveLength(2);
    expect(manualOnly.rows.at(-1)?.cells.slice(3)).toEqual([500, 500]);

    // Legacy alias manual-journal-entry always stays manual-only.
    const legacyManual = runReport(app.db, "manual-journal-entry", {
      ...YEAR,
      includeAutomatic: "1",
    });
    expect(legacyManual.title).toBe("Manual Journal Entries");
    expect(legacyManual.rows.filter((r) => r.kind === "line")).toHaveLength(2);
    expect(legacyManual.rows.at(-1)?.cells.slice(3)).toEqual([500, 500]);

    // Opting in includes both manual and automatic postings.
    const withAuto = runReport(app.db, "journal-entry", { ...YEAR, includeAutomatic: "1" });
    expect(withAuto.rows.filter((r) => r.kind === "line").length).toBe(autoLines.length + 2);
    expect(Number(withAuto.rows.at(-1)?.cells[3])).toBe(Number(autoTotal[3]) + 500);

    // Verify REST route GET /api/reports/journal-entry (default vs includeAutomatic=1).
    const restDefault = await app.request(
      "GET",
      "/api/reports/journal-entry?start=2026-01-01&end=2026-12-31&currency=USD",
    );
    expect(restDefault.status).toBe(200);
    expect(restDefault.json.rows.filter((r: { kind?: string }) => r.kind === "line")).toHaveLength(
      2,
    );

    const restAll = await app.request(
      "GET",
      "/api/reports/journal-entry?start=2026-01-01&end=2026-12-31&currency=USD&includeAutomatic=1",
    );
    expect(restAll.status).toBe(200);
    expect(restAll.json.rows.filter((r: { kind?: string }) => r.kind === "line").length).toBe(
      autoLines.length + 2,
    );

    // Verify MCP run_report supports default and includeAutomatic=1.
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Report Token" }))
      .json;
    const mcpDefault = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "run_report",
          arguments: { type: "journal-entry", start: "2026-01-01", end: "2026-12-31" },
        },
      },
      token,
    );
    expect(mcpDefault.json.result.isError).toBeFalsy();
    const mcpDefaultData = JSON.parse(mcpDefault.json.result.content[0].text);
    expect(mcpDefaultData.rows.filter((r: { kind?: string }) => r.kind === "line")).toHaveLength(2);

    const mcpAll = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "run_report",
          arguments: {
            type: "journal-entry",
            start: "2026-01-01",
            end: "2026-12-31",
            includeAutomatic: "1",
          },
        },
      },
      token,
    );
    expect(mcpAll.json.result.isError).toBeFalsy();
    const mcpAllData = JSON.parse(mcpAll.json.result.content[0].text);
    expect(mcpAllData.rows.filter((r: { kind?: string }) => r.kind === "line").length).toBe(
      autoLines.length + 2,
    );
  });
});
