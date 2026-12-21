import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vite-plus/test";
import { FINANCIAL_VIEW_QUERY_KEYS, invalidateFinancialViews, invalidateResource } from "./api";
import { EXPENSE_CATEGORY_CHANGE_KEYS } from "./expense-query-keys";
import { queriesChangedByCharge } from "../components/charge-card-modal";

describe("financial view query invalidation (#1083)", () => {
  function seedCachedFinancialQueries(qc: QueryClient) {
    const keys = [
      ["report", "expense-report", "start=2026-01-01&end=2026-12-31", ""],
      ["report", "mileage", "start=2026-01-01&end=2026-12-31", ""],
      ["report", "profit-loss", "start=2026-01-01&end=2026-12-31", ""],
      ["report", "account-balances", "2026-12-31", "USD"],
      ["dashboard"],
      ["dashboard", "widgets", { spendingCurrency: "USD" }],
      ["dashboard", "unbilled-time", "2026-01-01", "2026-12-31"],
      ["dashboard-pl", "2026-01-01", "2026-12-31", "USD", "accrual", "month"],
      ["dashboard-revenue-streams", "2026-01-01", "2026-12-31", "USD", "accrual"],
      ["dashboard-mrr", "USD", "2026-06-01"],
    ];
    for (const key of keys) qc.setQueryData(key, { ok: true });
    return keys;
  }

  it("invalidateFinancialViews marks all cached reports and dashboard summaries stale", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000 } } });
    const financialKeys = seedCachedFinancialQueries(qc);
    qc.setQueryData(["settings", "business"], { ok: true });

    await invalidateFinancialViews(qc);

    for (const key of financialKeys) {
      expect(qc.getQueryState(key)?.isInvalidated, key.join("/")).toBe(true);
    }
    expect(qc.getQueryState(["settings", "business"])?.isInvalidated).toBe(false);
  });

  it("invalidateResource invalidates the resource, linked resources, expenses, reports and dashboard P&L", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000 } } });
    const financialKeys = seedCachedFinancialQueries(qc);
    qc.setQueryData(["resources", "invoices", ""], []);
    qc.setQueryData(["resource", "invoices", "inv-1"], {});
    qc.setQueryData(["resources", "clients", ""], []);
    qc.setQueryData(["expenses", ""], []);

    invalidateResource(qc, "invoices");

    for (const key of [
      ["resources", "invoices", ""],
      ["resource", "invoices", "inv-1"],
      ["resources", "clients", ""],
      ["expenses", ""],
      ...financialKeys,
    ]) {
      expect(qc.getQueryState(key)?.isInvalidated, key.join("/")).toBe(true);
    }
  });

  it("includes every financial view key in expense categorization and card charge invalidations", () => {
    const chargeKeys = queriesChangedByCharge("inv-1");
    for (const key of FINANCIAL_VIEW_QUERY_KEYS) {
      expect(EXPENSE_CATEGORY_CHANGE_KEYS).toContainEqual(key);
      expect(chargeKeys).toContainEqual(key);
    }
  });
});
