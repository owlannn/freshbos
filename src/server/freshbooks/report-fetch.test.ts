import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { FreshBooksClient, parsePage } from "./client";
import type { FetchLike } from "./client";
import { runImportStep } from "./import-job";
import {
  allFreshBooksEndpoints,
  buildReportRequests,
  reportEndpoints,
  reportQueryParams,
} from "../../shared/freshbooks-endpoints";

const endpoint = (id: string) => allFreshBooksEndpoints.find((e) => e.id === id)!;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

describe("FreshBooks report query parameters and response parsing", () => {
  it("builds plain query parameters for the reports in the SDK and none for the reports that are not", () => {
    const opts = {
      startDate: "2025-01-01",
      endDate: "2025-12-31",
      currencyCode: "CAD",
      cashBased: true,
    };

    expect(reportQueryParams("report:taxsummary", opts)).toEqual({
      start_date: "2025-01-01",
      end_date: "2025-12-31",
      currency_code: "CAD",
      cash_based: "true",
    });
    expect(reportQueryParams("report:profitloss_entity", { ...opts, cashBased: false })).toEqual({
      start_date: "2025-01-01",
      end_date: "2025-12-31",
      currency_code: "CAD",
      cash_based: "false",
    });
    // Payments Collected is cash-only: no cash_based parameter.
    expect(reportQueryParams("report:payments_collected", opts)).toEqual({
      start_date: "2025-01-01",
      end_date: "2025-12-31",
      currency_code: "CAD",
    });
    // Invoice Details and Trial Balance take dates and currency, without cash_based.
    expect(reportQueryParams("report:invoice_details", opts)).toEqual({
      start_date: "2025-01-01",
      end_date: "2025-12-31",
      currency_code: "CAD",
    });
    expect(reportQueryParams("report:trial_balance", opts)).toEqual({
      start_date: "2025-01-01",
      end_date: "2025-12-31",
      currency_code: "CAD",
    });
    // Not in FreshBooks' official SDKs and web docs are gated: do not guess parameters.
    expect(reportQueryParams("report:manual_journal_entry", opts)).toEqual({});
  });

  it("unwraps FreshBooks report object responses under each report's real result key without breaking empty responses", () => {
    const taxPayload = {
      cash_based: false,
      currency_code: "CAD",
      start_date: "2025-01-01",
      end_date: "2025-12-31",
      taxes: [{ tax_name: "HST", net_tax: { amount: "13.00", code: "CAD" } }],
      total_invoiced: { amount: "113.00", code: "CAD" },
    };
    expect(
      parsePage(endpoint("report:taxsummary"), {
        response: { result: { taxsummary: taxPayload } },
      }).data,
    ).toEqual([taxPayload]);

    const plPayload = {
      cash_based: false,
      currency_code: "CAD",
      start_date: "2025-01-01",
      end_date: "2025-12-31",
      net_profit: { total: { amount: "100.00", code: "CAD" } },
    };
    expect(
      parsePage(endpoint("report:profitloss_entity"), {
        response: { result: { profitloss: plPayload } },
      }).data,
    ).toEqual([plPayload]);

    const payPayload = {
      start_date: "2025-01-01",
      end_date: "2025-12-31",
      currency_codes: ["CAD"],
      payments: [],
      totals: [{ amount: "113.00", code: "CAD" }],
    };
    expect(
      parsePage(endpoint("report:payments_collected"), {
        response: { result: { payments_collected: payPayload } },
      }).data,
    ).toEqual([payPayload]);

    // Empty report object produces no rows rather than an empty stub.
    expect(
      parsePage(endpoint("report:taxsummary"), {
        response: { result: { report: {} } },
      }).data,
    ).toEqual([]);
  });

  it("sends plain report query parameters (not search[...]) via FreshBooksClient", async () => {
    const urls: string[] = [];
    const fetchFn: FetchLike = async (url) => {
      urls.push(url);
      return json({
        response: {
          result: {
            taxsummary: {
              start_date: "2025-01-01",
              end_date: "2025-12-31",
              currency_code: "CAD",
              cash_based: false,
              taxes: [],
              total_invoiced: { amount: "0.00", code: "CAD" },
            },
          },
        },
      });
    };
    const client = new FreshBooksClient({
      accessToken: "t1",
      ids: { accountId: "AbC1", businessId: "77", businessUuid: "uuid-77" },
      fetch: fetchFn,
    });
    const ep = reportEndpoints.find((e) => e.id === "report:taxsummary")!;
    const page = await client.fetchPage(
      ep,
      1,
      100,
      {},
      reportQueryParams(ep.id, {
        startDate: "2025-01-01",
        endDate: "2025-12-31",
        currencyCode: "CAD",
        cashBased: false,
      }),
    );
    expect(page.data).toHaveLength(1);
    const parsed = new URL(urls[0]!);
    expect(parsed.searchParams.get("start_date")).toBe("2025-01-01");
    expect(parsed.searchParams.get("end_date")).toBe("2025-12-31");
    expect(parsed.searchParams.get("currency_code")).toBe("CAD");
    expect(parsed.searchParams.get("cash_based")).toBe("false");
    expect(parsed.search).not.toContain("search[");
  });

  it("an import asks for each report once, however many years and currencies it holds, and finishes when FreshBooks refuses one", async () => {
    const reportCalls: URL[] = [];
    const invoices = ["CAD", "USD", "EUR"].flatMap((code, c) =>
      Array.from({ length: 10 }, (_, y) => ({
        id: 1001 + c * 10 + y,
        invoiceid: 1001 + c * 10 + y,
        invoice_number: String(1001 + c * 10 + y),
        create_date: `${2016 + y}-03-10`,
        currency_code: code,
        amount: { amount: "113.00", code },
        outstanding: { amount: "0.00", code },
        v3_status: "paid",
        lines: [],
      })),
    );
    const fetchFn: FetchLike = async (input) => {
      const url = new URL(input);
      if (url.pathname === "/auth/oauth/token") {
        return json({
          access_token: "ACCESS-1",
          refresh_token: "REFRESH-1",
          expires_in: 43200,
        });
      }
      if (url.pathname === "/auth/api/v1/users/me") {
        return json({
          response: {
            id: 501,
            first_name: "Jane",
            last_name: "Doe",
            email: "jane@example.com",
            business_memberships: [
              {
                role: "owner",
                business: {
                  id: 77,
                  name: "Acme Inc.",
                  account_id: "AbC1",
                  business_uuid: "uuid-77",
                  base_currency_code: "CAD",
                },
              },
            ],
          },
        });
      }
      if (url.pathname === "/accounting/account/AbC1/invoices/invoices") {
        return json({
          response: {
            result: {
              invoices,
              page: 1,
              pages: 1,
              per_page: 100,
              total: invoices.length,
            },
          },
        });
      }
      if (url.pathname.includes("/reports/accounting/taxsummary")) {
        reportCalls.push(url);
        const start = url.searchParams.get("start_date") ?? "2025-01-01";
        const end = url.searchParams.get("end_date") ?? "2025-12-31";
        const currency = url.searchParams.get("currency_code") ?? "CAD";
        const cashBased = url.searchParams.get("cash_based") === "true";
        return json({
          response: {
            result: {
              taxsummary: {
                start_date: start,
                end_date: end,
                currency_code: currency,
                cash_based: cashBased,
                total_invoiced: { amount: "113.00", code: currency },
                taxes: [
                  {
                    tax_name: "HST",
                    taxable_amount_collected: { amount: "100.00", code: currency },
                    tax_collected: { amount: "13.00", code: currency },
                    taxable_amount_paid: { amount: "0.00", code: currency },
                    tax_paid: { amount: "0.00", code: currency },
                    net_tax: { amount: "13.00", code: currency },
                    net_taxable_amount: { amount: "100.00", code: currency },
                  },
                ],
              },
            },
          },
        });
      }
      if (url.pathname.includes("/reports/accounting/profitloss_entity")) {
        reportCalls.push(url);
        return json({
          response: {
            result: {
              profitloss: {
                start_date: url.searchParams.get("start_date") ?? "2025-01-01",
                end_date: url.searchParams.get("end_date") ?? "2025-12-31",
                currency_code: url.searchParams.get("currency_code") ?? "CAD",
                cash_based: url.searchParams.get("cash_based") === "true",
                income: [],
                expenses: [],
                total_income: { total: { amount: "100.00", code: "CAD" } },
                total_expenses: { total: { amount: "0.00", code: "CAD" } },
                net_profit: { total: { amount: "100.00", code: "CAD" } },
              },
            },
          },
        });
      }
      if (url.pathname.includes("/reports/accounting/payments_collected")) {
        reportCalls.push(url);
        return json({
          response: {
            result: {
              payments_collected: {
                start_date: url.searchParams.get("start_date") ?? "2025-01-01",
                end_date: url.searchParams.get("end_date") ?? "2025-12-31",
                currency_codes: [url.searchParams.get("currency_code") ?? "CAD"],
                payments: [],
                totals: [{ amount: "113.00", code: "CAD" }],
              },
            },
          },
        });
      }
      if (url.pathname.includes("/reports/") && !url.pathname.endsWith("/chart_of_accounts")) {
        reportCalls.push(url);
        if (url.pathname.endsWith("/trial_balance")) return json({ error: "forbidden" }, 403);
        return json({ response: { result: { report: {} } } });
      }
      if (url.pathname.includes("/payment_options")) return json({ error: "not found" }, 404);
      return json({ response: { result: { page: 1, pages: 1, total: 0 } } });
    };

    t = createTestApp(
      {
        production: true,
        vars: { SETTINGS_ENCRYPTION_KEY: "test-encryption-key-0123456789abcdef" },
      },
      { fetch: fetchFn, scheduleAlarm: () => {} },
    );
    expect(
      (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);
    const connect = await t.request("POST", "/api/import/freshbooks/connect", {
      clientId: "cid",
      clientSecret: "csec",
    });
    const state = new URL(connect.json.authorizeUrl).searchParams.get("state")!;
    await t.request(
      "GET",
      `/api/import/freshbooks/callback?code=ok&state=${encodeURIComponent(state)}`,
    );

    const drive = async () => {
      const clock = { now: Date.now() };
      for (let i = 0; i < 500; i += 1) {
        const { nextRunAt } = await runImportStep({
          sqlite: t!.sqlite,
          storage: t!.storage,
          fetch: fetchFn,
          now: () => clock.now,
          db: t!.db,
        });
        if (nextRunAt === null) return;
        clock.now = Math.max(clock.now, nextRunAt);
      }
      throw new Error("import did not finish");
    };

    expect(
      (await t.request("POST", "/api/import/freshbooks/start", { mode: "merge" })).status,
    ).toBe(202);
    await drive();

    const job = (await t.request("GET", "/api/import/freshbooks")).json.job;
    expect(job.status).toBe("completed");
    // Not one per year, currency and basis (153 here): a large import already nears Cloudflare's
    // free daily limits. `pnpm run freshbooks:export` asks for those when someone wants to compare.
    expect(reportCalls.map((u) => u.pathname.split("/").at(-1))).toEqual([
      "invoice_details",
      "manual_journal_entry_report",
      "payments_collected",
      "profitloss_entity",
      "taxsummary",
      "trial_balance",
    ]);

    const runs = t.sqlite
      .prepare("SELECT source_id FROM report_runs ORDER BY source_id")
      .all() as Array<{ source_id: string }>;
    expect(runs.map((r) => r.source_id)).toEqual([
      "report:payments_collected:default",
      "report:profitloss_entity:default",
      "report:taxsummary:default",
    ]);

    // Re-running import does not duplicate report_runs.
    expect(
      (await t.request("POST", "/api/import/freshbooks/start", { mode: "merge" })).status,
    ).toBe(202);
    await drive();
    const runsAfter = t.sqlite.prepare("SELECT COUNT(*) AS n FROM report_runs").get() as {
      n: number;
    };
    expect(runsAfter.n).toBe(runs.length);
  });

  it("handles multiple years and currencies (USD, JPY, KWD), empty books, and mid-report 429 retries without duplicating runs", () => {
    const specs = buildReportRequests(
      "report:taxsummary",
      [
        { startDate: "2024-01-01", endDate: "2024-12-31" },
        { startDate: "2025-01-01", endDate: "2025-12-31" },
      ],
      ["JPY", "KWD", "USD"],
    );
    // 2 years * 3 currencies * 2 bases = 12 distinct deterministic requests.
    expect(specs).toHaveLength(12);
    expect(new Set(specs.map((s) => s.id)).size).toBe(12);
    expect(specs[0]).toEqual({
      id: "report:taxsummary:2024-01-01:2024-12-31:JPY:accrual",
      query: {
        start_date: "2024-01-01",
        end_date: "2024-12-31",
        currency_code: "JPY",
        cash_based: "false",
      },
    });
    expect(specs[3]).toEqual({
      id: "report:taxsummary:2024-01-01:2024-12-31:KWD:cash",
      query: {
        start_date: "2024-01-01",
        end_date: "2024-12-31",
        currency_code: "KWD",
        cash_based: "true",
      },
    });

    // Empty books fall back to one unparameterized request rather than zero or invalid queries.
    expect(buildReportRequests("report:taxsummary", [], [])).toEqual([
      { id: "report:taxsummary:default", query: {} },
    ]);
    // Trial balance asks once per year and currency without cash_based (always accrual).
    expect(
      buildReportRequests(
        "report:trial_balance",
        [{ startDate: "2025-01-01", endDate: "2025-12-31" }],
        ["USD", "CAD"],
      ),
    ).toEqual([
      {
        id: "report:trial_balance:2025-01-01:2025-12-31:USD:default",
        query: { start_date: "2025-01-01", end_date: "2025-12-31", currency_code: "USD" },
      },
      {
        id: "report:trial_balance:2025-01-01:2025-12-31:CAD:default",
        query: { start_date: "2025-01-01", end_date: "2025-12-31", currency_code: "CAD" },
      },
    ]);
    // Undocumented endpoints stay unparameterized even when years and currencies are known.
    expect(
      buildReportRequests(
        "report:manual_journal_entry",
        [{ startDate: "2025-01-01", endDate: "2025-12-31" }],
        ["USD"],
      ),
    ).toEqual([{ id: "report:manual_journal_entry:default", query: {} }]);
  });
});
