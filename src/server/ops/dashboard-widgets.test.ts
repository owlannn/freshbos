/**
 * GET /api/dashboard/widgets: the dashboard page's currencies, years, Outstanding Invoices and
 * Spending, worked out on the server (the page used to load every invoice and expense).
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { runReport } from "../repositories/reports";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function owner() {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  return t;
}

describe("dashboard widgets", () => {
  it("uses the Profit and Loss name across a rename even if the later expense was entered first", async () => {
    const app = await owner();
    const id = (
      await app.request("POST", "/api/resources/expenseCategories", { category: "Equipment" })
    ).json.data.sourceId;
    for (const date of ["2026-03-15", "2026-02-15"]) {
      expect(
        (
          await app.request("POST", "/api/resources/expenses", {
            vendor: "Example Shop",
            amount: "10.00",
            date,
            categorySourceId: id,
          })
        ).status,
      ).toBe(201);
    }
    expect(
      (await app.request("PUT", "/api/settings/accounting", { financialLockDate: "2026-02-28" }))
        .status,
    ).toBe(200);
    expect(
      (await app.request("PUT", "/api/resources/expenseCategories/" + id, { category: "Tools" }))
        .status,
    ).toBe(200);
    for (const method of ["cash", "accrual"]) {
      const result = runReport(app.db, "profit-loss", {
        currency: "USD",
        start: "2026-01-01",
        end: "2026-12-31",
        method,
      });
      expect(result.rows.find((r) => r.label === "Equipment")?.cells.at(-1)).toBe(20);
    }
    const widgets = (await app.request("GET", "/api/dashboard/widgets?spendingPeriod=2026")).json
      .data.spending;
    const summary = (await app.request("GET", "/api/dashboard?year=2026")).json.spendingByCategory;
    expect.soft(widgets.categories).toEqual([{ id, name: "Equipment", amount: 20 }]);
    expect(summary).toMatchObject([{ categoryId: id, categoryName: "Equipment", amount: 20 }]);
  });

  it("says an empty business is empty, then sums what clients owe and what was spent", async () => {
    const app = await owner();
    const empty = await app.request("GET", "/api/dashboard/widgets");
    expect(empty.status).toBe(200);
    expect(empty.json.data.empty).toBe(true);
    const base = empty.json.data.currencies[0];
    const year = empty.json.data.years[0];
    expect(empty.json.data.outstanding).toMatchObject({ currency: base, total: 0 });

    const client = (
      await app.request("POST", "/api/resources/clients", {
        organization: "Acme Inc.",
        email: "jane@example.com",
      })
    ).json.data;
    const invoice = async (body: Record<string, unknown>) =>
      (
        await app.request("POST", "/api/resources/invoices", {
          clientSourceId: client.sourceId,
          status: "sent",
          lines: [{ name: "Work", qty: 1, unitCost: 100 }],
          ...body,
        })
      ).json.data;
    // Overdue for years, not yet due, archived (still owed), a draft (not owed) and another currency.
    await invoice({ createDate: "2021-01-05", dueDate: "2021-02-04" });
    await invoice({ createDate: empty.json.data.today, dueDate: "2999-01-01" });
    const archived = await invoice({ createDate: "2022-03-01", dueDate: "2022-03-31" });
    await app.request("POST", `/api/resources/invoices/${archived.sourceId}/actions/archive`, {});
    await invoice({ status: "draft", createDate: "2023-01-01" });
    await invoice({ currencyCode: "EUR", createDate: "2023-05-01", dueDate: "2023-06-01" });

    const categories = (
      await app.request("GET", "/api/resources/expenseCategories")
    ).json.data.filter((c: { parentSourceId?: string | null }) => !c.parentSourceId);
    const spend = (categorySourceId: string | undefined, amount: number, date: string) =>
      app.request("POST", "/api/expenses", {
        categorySourceId,
        vendor: "Paper & Co.",
        amount,
        date,
      });
    await spend(categories[0].sourceId, 40, empty.json.data.today);
    await spend(categories[0].sourceId, 10, empty.json.data.today);
    await spend(categories[1].sourceId, 25, empty.json.data.today);
    await spend(categories[1].sourceId, 99, "2020-06-01");

    const w = (await app.request("GET", "/api/dashboard/widgets")).json.data;
    expect(w.empty).toBe(false);
    expect(w.currencies).toEqual([base, "EUR"]);
    expect(w.years).toEqual(expect.arrayContaining([year, "2023", "2021", "2020"]));
    expect(w.outstanding.total).toBe(300);
    expect(w.outstanding.overdue).toBe(200);
    expect(w.outstanding.notYetOverdue).toBe(100);
    expect(w.outstanding.aging["91+"]).toBe(200);
    expect(w.spending).toMatchObject({ currency: base, period: year, total: 75 });
    expect(w.spending.categories).toEqual(
      expect.arrayContaining([
        {
          id: categories[0].sourceId,
          name: categories[0].category ?? expect.any(String),
          amount: 50,
        },
        {
          id: categories[1].sourceId,
          name: categories[1].category ?? expect.any(String),
          amount: 25,
        },
      ]),
    );

    const eur = (await app.request("GET", "/api/dashboard/widgets?outstandingCurrency=eur")).json
      .data;
    expect(eur.outstanding).toMatchObject({ currency: "EUR", total: 100, overdue: 100 });
    const old = (await app.request("GET", "/api/dashboard/widgets?spendingPeriod=2020")).json.data;
    expect(old.spending.total).toBe(99);
    const all = (await app.request("GET", "/api/dashboard/widgets?spendingPeriod=all")).json.data;
    expect(all.spending.total).toBe(174);
  });

  it("gives the Unbilled Time card its own call, the same figure as GET /api/dashboard (#530)", async () => {
    const app = await owner();
    const year = new Date().getUTCFullYear();
    const client = (
      await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data.sourceId as string;
    for (const [day, duration] of [
      [`${year}-03-02`, 3600],
      [`${year - 3}-03-02`, 7200],
    ] as const)
      expect(
        (
          await app.request("POST", "/api/resources/timeEntries", {
            clientSourceId: client,
            startedAt: `${day}T09:00:00Z`,
            duration,
            billable: true,
          })
        ).status,
      ).toBe(201);
    for (const query of ["", `?year=${year}`, `?year=${year - 3}`, "?year=1066"]) {
      const card = await app.request("GET", `/api/dashboard/unbilled-time${query}`);
      expect(card.status).toBe(200);
      const summary = await app.request("GET", `/api/dashboard${query}`);
      expect(card.json.unbilledTime, query).toEqual(summary.json.unbilledTime);
    }
    expect(
      (await app.request("GET", "/api/dashboard/unbilled-time")).json.unbilledTime.totalSeconds,
    ).toBe(10_800);
  });

  it("excludes personal expenses from Spending so it matches Profit and Loss", async () => {
    const app = await owner();
    const supplies = (
      await app.request("POST", "/api/resources/expenseCategories", {
        category: "Example Supplies",
      })
    ).json.data;
    const groceries = (
      await app.request("POST", "/api/resources/expenseCategories", {
        category: "Example Personal",
      })
    ).json.data;

    expect(
      (
        await app.request("POST", "/api/expenses", {
          vendor: "Example Paper Co.",
          amount: "100.00",
          date: "2026-02-10",
          categorySourceId: supplies.sourceId,
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await app.request("POST", "/api/expenses", {
          vendor: "Example Market",
          amount: "250.00",
          date: "2026-02-12",
          categorySourceId: groceries.sourceId,
          isPersonal: true,
        })
      ).status,
    ).toBe(201);

    const widgets = (
      await app.request(
        "GET",
        "/api/dashboard/widgets?spendingStart=2026-02-01&spendingEnd=2026-02-28",
      )
    ).json.data;
    expect(widgets.empty).toBe(false);
    expect(widgets.spending.total).toBe(100);
    expect(widgets.spending.categories).toEqual([
      { id: supplies.sourceId, name: "Example Supplies", amount: 100 },
    ]);

    const pl = (
      await app.request("GET", "/api/reports/profit-loss?start=2026-02-01&end=2026-02-28")
    ).json;
    const plExpenses = pl.summaryCards?.find(
      (c: { label: string; value: number }) => c.label === "Total Expenses",
    )?.value;
    expect(widgets.spending.total).toBe(plExpenses);
  });

  it("uses closed-period category names and parents for Spending, matching Profit and Loss", async () => {
    const app = await owner();
    const operations = (
      await app.request("POST", "/api/resources/expenseCategories", { category: "Operations" })
    ).json.data.sourceId as string;
    const marketing = (
      await app.request("POST", "/api/resources/expenseCategories", { category: "Marketing" })
    ).json.data.sourceId as string;
    const hosting = (
      await app.request("POST", "/api/resources/expenseCategories", {
        category: "Hosting",
        parentSourceId: operations,
      })
    ).json.data.sourceId as string;

    expect(
      (
        await app.request("POST", "/api/resources/expenses", {
          vendor: "Example Cloud",
          amount: "100.00",
          date: "2026-02-15",
          categorySourceId: hosting,
        })
      ).status,
    ).toBe(201);

    expect(
      (await app.request("PUT", "/api/settings/accounting", { financialLockDate: "2026-02-28" }))
        .status,
    ).toBe(200);

    const febWidgetsBefore = (
      await app.request(
        "GET",
        "/api/dashboard/widgets?spendingStart=2026-02-01&spendingEnd=2026-02-28",
      )
    ).json.data.spending;
    const summaryBefore = (await app.request("GET", "/api/dashboard?year=2026")).json
      .spendingByCategory;

    expect(
      (
        await app.request("PUT", `/api/resources/expenseCategories/${hosting}`, {
          parentSourceId: marketing,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request("PUT", `/api/resources/expenseCategories/${operations}`, {
          category: "Ops Renamed",
        })
      ).status,
    ).toBe(200);

    const febWidgetsAfter = (
      await app.request(
        "GET",
        "/api/dashboard/widgets?spendingStart=2026-02-01&spendingEnd=2026-02-28",
      )
    ).json.data.spending;
    expect(febWidgetsAfter).toEqual(febWidgetsBefore);
    expect(febWidgetsAfter.categories).toEqual([
      { id: operations, name: "Operations", amount: 100 },
    ]);

    const summaryAfter = (await app.request("GET", "/api/dashboard?year=2026")).json
      .spendingByCategory;
    expect(summaryAfter).toEqual(summaryBefore);

    // An expense in an open month uses today's parent and name.
    expect(
      (
        await app.request("POST", "/api/resources/expenses", {
          vendor: "Example Cloud",
          amount: "40.00",
          date: "2026-03-15",
          categorySourceId: hosting,
        })
      ).status,
    ).toBe(201);
    const marWidgets = (
      await app.request(
        "GET",
        "/api/dashboard/widgets?spendingStart=2026-03-01&spendingEnd=2026-03-31",
      )
    ).json.data.spending;
    expect(marWidgets.categories).toEqual([{ id: marketing, name: "Marketing", amount: 40 }]);

    // Unlocking reopens February so it uses today's categories again.
    expect(
      (await app.request("PUT", "/api/settings/accounting", { financialLockDate: null })).status,
    ).toBe(200);
    const febReopened = (
      await app.request(
        "GET",
        "/api/dashboard/widgets?spendingStart=2026-02-01&spendingEnd=2026-02-28",
      )
    ).json.data.spending;
    expect(febReopened.categories).toEqual([{ id: marketing, name: "Marketing", amount: 100 }]);
  });
});
