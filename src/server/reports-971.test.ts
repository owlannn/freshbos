// #971: Profitability Summary and Details as FreshBooks has them: As Of, Group By Client or Project,
// the Clients and Project filters (within Client Access), expenses at cost, an Unbilled column,
// credit notes, two-decimal margins, a labour note in another currency, and Details broken down by
// service and expense category. Fictional data only.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../db/schema";
import { reportCsvRows } from "../shared/report-export";
import { createTeamMemberRecord } from "./services/auth-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import type { Report } from "./repositories/reports";

let app: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: { ...TEST_BUSINESS, currency: "USD", timezone: "UTC" },
    owner: TEST_OWNER,
  });
  for (const [sourceId, organization, currencyCode] of [
    ["c-acme", "Acme Inc.", "USD"],
    ["c-example", "Example Co.", "USD"],
    ["c-euro", "Euro GmbH", "EUR"],
  ])
    app.db
      .insert(schema.clients)
      .values({ sourceId, organization, currencyCode, rawJson: {} })
      .run();
  app.db
    .insert(schema.services)
    .values({ sourceId: "s-design", name: "Design", rawJson: {} })
    .run();
  app.db
    .insert(schema.services)
    .values({ sourceId: "s-dev", name: "Development", rawJson: {} })
    .run();
});
afterEach(() => app.close());

async function api(method: string, path: string, body?: unknown) {
  const r = await app.request(method, "/api/" + path, body);
  if (r.status < 200 || r.status >= 300)
    throw Error(method + " " + path + " " + r.status + " " + r.json.error);
  return r.json.data ?? r.json;
}

const report = (type: string, params: Record<string, string> = {}, options = {}) =>
  runReport(app.db, type, { asOf: "2026-12-31", currency: "USD", ...params }, options);
const col = (r: Report, key: string) => r.columns.findIndex((c) => c.key === key) - 1;
const row = (r: Report, label: string) => r.rows.find((x) => x.label === label);
const val = (r: Report, label: string, key: string) => row(r, label)?.cells[col(r, key)];

function project(
  sourceId: string,
  title: string,
  clientSourceId: string,
  v: Partial<typeof schema.projects.$inferInsert> = {},
) {
  app.db
    .insert(schema.projects)
    .values({
      sourceId,
      title,
      clientSourceId,
      active: true,
      projectType: "hourly_rate",
      billingMethod: "project_rate",
      rateAmount: "100",
      rawJson: {},
      ...v,
    })
    .run();
}
function time(
  sourceId: string,
  projectSourceId: string,
  v: Partial<typeof schema.timeEntries.$inferInsert> = {},
) {
  app.db
    .insert(schema.timeEntries)
    .values({
      sourceId,
      projectSourceId,
      duration: 3600,
      startedAt: "2026-03-02T10:00:00",
      localStartedAt: "2026-03-02T10:00:00",
      isLogged: true,
      billable: true,
      rawJson: {},
      ...v,
    })
    .run();
}
async function billProject(projectSourceId: string, date = "2026-03-10") {
  const r = await app.request(
    "POST",
    `/api/resources/projects/${projectSourceId}/actions/generate_invoice`,
    { currencyCode: "USD", includeExpenses: true },
  );
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  const id = (r.json.invoiceSourceId ?? r.json.data?.sourceId) as string;
  await api("POST", `resources/invoices/${id}/actions/mark_sent`, {});
  app.db
    .update(schema.invoices)
    .set({ createDate: date })
    .where(eq(schema.invoices.sourceId, id))
    .run();
  return id;
}
function expense(
  sourceId: string,
  projectSourceId: string,
  v: Partial<typeof schema.expenses.$inferInsert> = {},
) {
  app.db
    .insert(schema.expenses)
    .values({
      sourceId,
      projectSourceId,
      vendor: "Example Supplier",
      amount: "100.00",
      currencyCode: "USD",
      date: "2026-03-01",
      status: 0,
      visibilityState: 0,
      rawJson: {},
      ...v,
    })
    .run();
}

describe("#971 Profitability Summary", () => {
  it("is As Of: everything up to the date, from any year", async () => {
    project("p-1", "Website", "c-acme");
    time("t-old", "p-1", {
      startedAt: "2025-02-02T10:00:00",
      localStartedAt: "2025-02-02T10:00:00",
    });
    await billProject("p-1", "2025-02-10");
    time("t-late", "p-1", {
      startedAt: "2027-01-05T10:00:00",
      localStartedAt: "2027-01-05T10:00:00",
    });
    const r = report("profitability-summary");
    expect(r.dateRangeLabel).toMatch(/^As of/);
    expect(val(r, "Website", "billed")).toBe(100);
    expect(val(r, "Website", "hours")).toBe("1.0h");
    // Before anything happened, there is nothing.
    expect(row(report("profitability-summary", { asOf: "2025-01-31" }), "Website")).toBeUndefined();
  });

  it("counts expenses at cost, without recoverable sales tax", async () => {
    project("p-1", "Website", "c-acme");
    await api("POST", "resources/expenses", {
      vendor: "Paper Co.",
      date: "2026-03-10",
      amount: 113,
      projectSourceId: "p-1",
      taxName1: "HST",
      taxPercent1: "13",
      taxAmount1: "13.00",
      taxInclusive: true,
    });
    const r = report("profitability-summary");
    const pl = runReport(app.db, "profit-loss", { start: "2026-01-01", end: "2026-12-31" });
    const plExpenses = Number(
      pl.rows.find((x) => x.label.startsWith("Total Expenses"))?.cells.at(-1),
    );
    expect(val(r, "Website", "expenses")).toBe(plExpenses);
    expect(plExpenses).toBe(100);
  });

  it("filters to the chosen clients and project, and offers the projects to pick", async () => {
    project("p-1", "Website", "c-acme");
    project("p-2", "Logo", "c-example");
    time("t-1", "p-1");
    time("t-2", "p-2");
    const both = report("profitability-summary");
    expect(both.projects?.map((p) => p.label)).toEqual(["Logo", "Website"]);
    const one = report("profitability-summary", { clients: "c-example" });
    expect(row(one, "Website")).toBeUndefined();
    expect(row(one, "Logo")).toBeDefined();
    expect(one.projects?.map((p) => p.label)).toEqual(["Logo"]);
    const proj = report("profitability-summary", { project: "p-1" });
    expect(proj.rows.filter((x) => x.kind === "line").map((x) => x.label)).toEqual(["Website"]);
  });

  it("never lets a member name a client outside their Client Access", async () => {
    project("p-1", "Website", "c-acme");
    project("p-2", "Logo", "c-example");
    time("t-1", "p-1");
    time("t-2", "p-2");
    const allowClient = (id: string | null) => id === "c-acme";
    const r = report("profitability-summary", { clients: "c-example,c-acme" }, { allowClient });
    expect(r.rows.filter((x) => x.kind === "line").map((x) => x.label)).toEqual(["Website"]);
    expect(r.projects?.map((p) => p.label)).toEqual(["Website"]);
    const hidden = report("profitability-summary", { clients: "c-example" }, { allowClient });
    expect(row(hidden, "Logo")).toBeUndefined();
  });

  it("groups by client", async () => {
    project("p-1", "Website", "c-acme");
    project("p-2", "Logo", "c-acme");
    project("p-3", "Brochure", "c-example");
    time("t-1", "p-1");
    time("t-2", "p-2");
    time("t-3", "p-3");
    await billProject("p-1");
    await billProject("p-2");
    const r = report("profitability-summary", { groupBy: "client" });
    expect(r.columns[0].label).toBe("Client");
    expect(val(r, "Acme Inc.", "projects")).toBe("2 projects");
    expect(val(r, "Acme Inc.", "billed")).toBe(200);
    expect(val(r, "Example Co.", "hours")).toBe("1.0h");
    expect(row(r, "Acme Inc.")?.href).toBe(
      "/reports/profitability-summary?clients=c-acme&asOf=2026-12-31&currency=USD",
    );
  });

  it("shows Unbilled time and expenses, a two-decimal margin, and links to Details", async () => {
    project("p-1", "Website", "c-acme");
    time("t-1", "p-1");
    await billProject("p-1");
    time("t-2", "p-1", { duration: 1800 });
    expense("x-1", "p-1", { amount: "30.00", billable: true });
    const r = report("profitability-summary");
    // 0.5h at 100, and the 30.00 billable expense.
    expect(val(r, "Website", "unbilled")).toBe(80);
    // 100 billed, 30 expenses: 70% margin.
    expect(val(r, "Website", "margin")).toBe("70.00%");
    expect(r.columns.find((c) => c.key === "margin")?.tone).toBe("sign");
    expect(row(r, "Website")?.href).toBe(
      "/reports/profitability-details?project=p-1&asOf=2026-12-31&currency=USD",
    );
    expect(r.summaryCards?.find((c) => c.label === "Unbilled")?.value).toBe(80);
    const total = r.rows.find((x) => x.kind === "total");
    expect(total?.pinned).toBe(true);
  });

  it("counts as Unbilled, as of the date, what was billed later", async () => {
    project("p-1", "Website", "c-acme");
    time("t-1", "p-1", { startedAt: "2026-01-15T10:00:00", localStartedAt: "2026-01-15T10:00:00" });
    expense("x-1", "p-1", { amount: "50.00", billable: true, date: "2026-01-15" });
    await billProject("p-1", "2026-06-01");
    const before = report("profitability-summary", { asOf: "2026-03-31" });
    expect(val(before, "Website", "billed")).toBe(0);
    expect(val(before, "Website", "unbilled")).toBe(150);
    const after = report("profitability-summary");
    expect(val(after, "Website", "billed")).toBe(150);
    expect(val(after, "Website", "unbilled")).toBe(0);
  });

  it("values time to the fils in dinars, as the invoice does", async () => {
    app.db.update(schema.businessSettings).set({ baseCurrency: "KWD" }).run();
    app.db.update(schema.clients).set({ currencyCode: "KWD" }).run();
    const alex = createTeamMemberRecord(
      app.db,
      {
        firstName: "Alex",
        lastName: "Example",
        email: "alex@example.com",
        role: "employee",
        costRate: 10.1,
      },
      { status: "Active" },
    );
    project("p-1", "Website", "c-acme", { rateAmount: "10.10" });
    // 0.25 h × 10.100 = 2.525
    time("t-1", "p-1", { duration: 900, identitySourceId: alex.userSourceId });
    const invoice = await api("POST", "resources/projects/p-1/actions/generate_invoice", {
      currencyCode: "KWD",
    });
    app.db
      .update(schema.invoices)
      .set({ createDate: "2026-06-01" })
      .where(eq(schema.invoices.sourceId, invoice.invoiceSourceId ?? invoice.sourceId))
      .run();
    const before = report("profitability-summary", { asOf: "2026-03-31", currency: "KWD" });
    expect(val(before, "Website", "unbilled")).toBe(2.525);
    expect(val(before, "Website", "labour")).toBe(2.525);
  });

  it("counts a flat rate's price as Unbilled until it is billed", async () => {
    project("p-flat", "Flat site", "c-acme", {
      projectType: "fixed_price",
      fixedPriceAmount: "3000.00",
    });
    await billProject("p-flat", "2026-06-01");
    expect(
      val(report("profitability-summary", { asOf: "2026-03-31" }), "Flat site", "unbilled"),
    ).toBe(3000);
    expect(val(report("profitability-summary"), "Flat site", "unbilled")).toBe(0);
  });

  it("keeps the date and currency on its drill-down links", () => {
    project("p-eu", "Euro site", "c-euro");
    expense("x-eu", "p-eu", { amount: "20.00", currencyCode: "EUR" });
    const r = report("profitability-summary", { asOf: "2026-06-30", currency: "EUR" });
    expect(row(r, "Euro site")?.href).toBe(
      "/reports/profitability-details?project=p-eu&asOf=2026-06-30&currency=EUR",
    );
    const byClient = report("profitability-summary", {
      asOf: "2026-06-30",
      currency: "EUR",
      groupBy: "client",
    });
    expect(row(byClient, "Euro GmbH")?.href).toBe(
      "/reports/profitability-summary?clients=c-euro&asOf=2026-06-30&currency=EUR",
    );
  });

  it("offers a deleted project only while it has money, marked (deleted)", async () => {
    project("p-gone", "Old work", "c-acme");
    project("p-spent", "Spent work", "c-acme");
    expense("x-1", "p-spent", { amount: "10.00" });
    await api("DELETE", "resources/projects/p-gone");
    await api("DELETE", "resources/projects/p-spent");
    const labels = report("profitability-summary").projects?.map((p) => p.label);
    expect(labels).toEqual(["Spent work (deleted)"]);
  });

  it("takes a credit note's discount off what it deducts", () => {
    project("p-1", "Website", "c-acme");
    app.db
      .insert(schema.creditNotes)
      .values({
        sourceId: "cn-d",
        clientSourceId: "c-acme",
        creditNumber: "CN-D",
        creditType: "credit",
        amount: "90.00",
        currencyCode: "USD",
        date: "2026-04-01",
        status: "sent",
        visibilityState: 0,
        rawJson: {},
      })
      .run();
    app.db
      .insert(schema.creditNoteLines)
      .values({
        creditNoteSourceId: "cn-d",
        sourceId: "1",
        name: "Refund",
        quantity: "1",
        unitCostAmount: "100.00",
        amount: "100.00",
        currencyCode: "USD",
        rawJson: { project_id: "p-1" },
      })
      .run();
    // 100 less its 10 discount: 90 comes off, as Profit and Loss counts it.
    expect(val(report("profitability-summary"), "Website", "billed")).toBe(-90);
  });

  it("takes a credit note line marked with the project off its revenue", async () => {
    project("p-1", "Website", "c-acme");
    time("t-1", "p-1");
    await billProject("p-1");
    app.db
      .insert(schema.creditNotes)
      .values({
        sourceId: "cn-1",
        clientSourceId: "c-acme",
        creditNumber: "CN-1",
        creditType: "credit",
        amount: "25.00",
        currencyCode: "USD",
        date: "2026-04-01",
        status: "sent",
        visibilityState: 0,
        rawJson: {},
      })
      .run();
    app.db
      .insert(schema.creditNoteLines)
      .values({
        creditNoteSourceId: "cn-1",
        sourceId: "1",
        name: "Refund",
        quantity: "1",
        unitCostAmount: "25.00",
        amount: "25.00",
        currencyCode: "USD",
        rawJson: { project_id: "p-1" },
      })
      .run();
    expect(val(report("profitability-summary"), "Website", "billed")).toBe(75);
  });

  it("says why labour is 0 in a currency other than the base currency", () => {
    project("p-eu", "Euro site", "c-euro");
    time("t-eu", "p-eu");
    const r = report("profitability-summary", { currency: "EUR" });
    expect(r.footnotes?.some((f) => f.includes("Labour Cost is 0 in EUR"))).toBe(true);
    const usd = report("profitability-summary");
    expect(usd.footnotes?.some((f) => f.includes("Labour Cost is 0"))).toBe(false);
  });
});

describe("#971 Profitability Details", () => {
  it("breaks a project down by service and expense category", async () => {
    project("p-1", "Website", "c-acme");
    time("t-1", "p-1", { serviceSourceId: "s-design", duration: 7200 });
    time("t-2", "p-1", { serviceSourceId: "s-dev" });
    await billProject("p-1");
    expense("x-1", "p-1", { amount: "40.00" });
    const r = report("profitability-details", { project: "p-1" });
    expect(row(r, "Website")?.kind).toBe("section");
    expect(row(r, "Services")).toBeDefined();
    expect(val(r, "Design", "hours")).toBe("2.0h");
    expect(val(r, "Design", "billed")).toBe(200);
    expect(val(r, "Development", "billed")).toBe(100);
    expect(row(r, "Expense Categories")).toBeDefined();
    const cat = r.rows.find((x) => x.cells[0] === "Expense category");
    expect(cat?.cells[col(r, "expenses")]).toBe(40);
    expect(val(r, "Total Website", "billed")).toBe(300);
    expect(val(r, "Total Website", "profit")).toBe(260);
    // No invoice-by-invoice list any more.
    expect(r.rows.some((x) => String(x.cells[0]).startsWith("Invoice"))).toBe(false);
  });

  it("shows a flat-rate project's price as Flat Rate", async () => {
    project("p-flat", "Flat site", "c-acme", {
      projectType: "fixed_price",
      fixedPriceAmount: "3000.00",
    });
    await billProject("p-flat");
    const r = report("profitability-details");
    expect(val(r, "Flat Rate", "billed")).toBe(3000);
  });
});

describe("#1007 Profitability Details: optional per-team-member labour breakdown", () => {
  function addMember(
    firstName: string,
    lastName: string,
    email: string,
    costRate: number,
  ): ReturnType<typeof createTeamMemberRecord> {
    return createTeamMemberRecord(
      app.db,
      { firstName, lastName, email, role: "employee", costRate },
      { status: "Active" },
    );
  }

  it("omits Team Members by default and breaks down labour per member when enabled without changing totals", async () => {
    const alex = addMember("Alex", "Example", "alex@example.com", 40);
    const jordan = addMember("Jordan", "Example", "jordan@example.com", 60);
    const noRate = addMember("Taylor", "Example", "taylor@example.com", 0);

    project("p-1", "Website", "c-acme");

    // Alex: 2h @ $40 = $80 (split across two entries / services)
    time("t-a1", "p-1", {
      serviceSourceId: "s-design",
      identitySourceId: alex.userSourceId,
      duration: 3600,
    });
    time("t-a2", "p-1", {
      serviceSourceId: "s-dev",
      identitySourceId: alex.sourceId, // membership id also resolves to Alex
      duration: 3600,
    });
    // Jordan: 1.5h @ $75 (project override) = $112.50
    time("t-j1", "p-1", {
      serviceSourceId: "s-dev",
      identitySourceId: jordan.userSourceId,
      duration: 5400,
    });
    // Override Jordan's cost rate on p-1 from 60 -> 75 via project_member_rates.
    const rateRes = await app.request("PUT", "/api/projects/p-1/team-rates", {
      rates: [{ userSourceId: jordan.userSourceId, costRate: 75 }],
    });
    expect(rateRes.status, JSON.stringify(rateRes.json)).toBe(200);
    // Taylor: 0.5h @ $0 (no cost rate set) = $0
    time("t-t1", "p-1", {
      serviceSourceId: "s-design",
      identitySourceId: noRate.userSourceId,
      duration: 1800,
    });
    // Unassigned time: 1h, no identity -> $0
    time("t-u1", "p-1", {
      serviceSourceId: "s-dev",
      identitySourceId: null,
      duration: 3600,
    });
    await billProject("p-1");
    expense("x-1", "p-1", { amount: "50.00" });

    // Default (showTeamMembers unset or "no"): unchanged, no Team Members group.
    const off = report("profitability-details", { project: "p-1" });
    expect(row(off, "Team Members")).toBeUndefined();
    expect(off.rows.some((x) => x.cells[0] === "Team member")).toBe(false);
    expect(off.footnotes?.some((f) => f.includes("Team Members breaks down"))).toBe(false);
    expect(report("profitability-details", { project: "p-1", showTeamMembers: "no" }).rows).toEqual(
      off.rows,
    );

    // Enabled: Team Members group lists every logger with hours and labour cost.
    const on = report("profitability-details", { project: "p-1", showTeamMembers: "yes" });
    const headingIdx = on.rows.findIndex((x) => x.label === "Team Members");
    const subtotalIdx = on.rows.findIndex((x) => x.label === "Total Website");
    expect(headingIdx).toBeGreaterThan(-1);
    expect(subtotalIdx).toBeGreaterThan(headingIdx);
    expect(on.rows[headingIdx]).toMatchObject({
      label: "Team Members",
      kind: "line",
      indent: true,
    });

    const memberRows = on.rows.slice(headingIdx + 1, subtotalIdx);
    expect(memberRows.map((r) => [r.label, r.cells[0], r.indentLevel])).toEqual([
      ["Alex Example", "Team member", 2],
      ["Jordan Example", "Team member", 2],
      ["Taylor Example", "Team member", 2],
      ["Unassigned", "Team member", 2],
    ]);

    // Per-member hours and labour cost; non-labour columns stay blank ("").
    expect(val(on, "Alex Example", "hours")).toBe("2.0h");
    expect(val(on, "Alex Example", "labour")).toBe(80);
    expect(val(on, "Jordan Example", "hours")).toBe("1.5h");
    expect(val(on, "Jordan Example", "labour")).toBe(112.5);
    expect(val(on, "Taylor Example", "hours")).toBe("0.5h");
    expect(val(on, "Taylor Example", "labour")).toBe(0);
    expect(val(on, "Unassigned", "hours")).toBe("1.0h");
    expect(val(on, "Unassigned", "labour")).toBe(0);
    for (const r of memberRows) {
      expect(r.cells[col(on, "billed")]).toBe("");
      expect(r.cells[col(on, "expenses")]).toBe("");
      expect(r.cells[col(on, "profit")]).toBe("");
      expect(r.cells[col(on, "margin")]).toBe("");
      expect(r.cells[col(on, "unbilled")]).toBe("");
    }

    // Sum of member labour costs matches project labour cost exactly (192.5).
    const memberLabourSum = memberRows.reduce(
      (sum, r) => sum + Number(r.cells[col(on, "labour")]),
      0,
    );
    expect(memberLabourSum).toBe(192.5);
    expect(val(on, "Total Website", "labour")).toBe(192.5);

    // Project subtotal, grand total, and summaryCards are completely unchanged (no double-counting).
    expect(row(on, "Total Website")).toEqual(row(off, "Total Website"));
    expect(on.rows.find((x) => x.kind === "total")).toEqual(
      off.rows.find((x) => x.kind === "total"),
    );
    expect(on.summaryCards).toEqual(off.summaryCards);
    expect(on.footnotes?.some((f) => f.includes("Team Members breaks down"))).toBe(true);

    // CSV export keeps Team Members under the project's Group with blank revenue/expense/profit cells.
    const csv = reportCsvRows(on);
    const jordanCsv = csv.find((r) => r["Project / Item"] === "Jordan Example");
    expect(jordanCsv).toEqual({
      Group: "Website",
      "Project / Item": "Jordan Example",
      "Client / Type": "Team member",
      "Logged Hours": "1.5h",
      "Invoiced Revenue": "",
      Expenses: "",
      "Labour Cost": 112.5,
      "Net Profit": "",
      "Margin %": "",
      Unbilled: "",
    });
  });

  it("handles multiple projects, skips empty Team Members groups, and respects client/project filters", async () => {
    const alex = addMember("Alex", "Example", "alex@example.com", 50);
    const jordan = addMember("Jordan", "Example", "jordan@example.com", 80);

    project("p-1", "Website", "c-acme");
    project("p-2", "Logo", "c-example");
    project("p-3", "Expenses Only", "c-acme");
    time("t-1", "p-1", { identitySourceId: alex.userSourceId, duration: 3600 });
    time("t-2", "p-2", { identitySourceId: jordan.userSourceId, duration: 7200 });
    expense("x-3", "p-3", { amount: "25.00" });

    const all = report("profitability-details", { showTeamMembers: "yes" });
    // Two projects have logged time -> two Team Members headings; Expenses Only has none.
    expect(all.rows.filter((r) => r.label === "Team Members")).toHaveLength(2);
    expect(val(all, "Alex Example", "labour")).toBe(50);
    expect(val(all, "Jordan Example", "labour")).toBe(160);
    const grandTotal = all.rows.find((r) => r.kind === "total")!;
    expect(grandTotal.cells[col(all, "hours")]).toBe("3.0h");
    expect(grandTotal.cells[col(all, "labour")]).toBe(210);
    expect(grandTotal.cells[col(all, "expenses")]).toBe(25);

    // Client filter narrows both projects and their Team Members breakdowns.
    const acmeOnly = report("profitability-details", {
      clients: "c-acme",
      showTeamMembers: "yes",
    });
    expect(row(acmeOnly, "Alex Example")).toBeDefined();
    expect(row(acmeOnly, "Jordan Example")).toBeUndefined();
    expect(acmeOnly.rows.filter((r) => r.label === "Team Members")).toHaveLength(1);

    // Client Access restriction hides unauthorized clients' projects and team member breakdowns.
    const scoped = report(
      "profitability-details",
      { clients: "c-acme,c-example", showTeamMembers: "yes" },
      { allowClient: (id: string | null) => id === "c-example" },
    );
    expect(row(scoped, "Jordan Example")).toBeDefined();
    expect(row(scoped, "Alex Example")).toBeUndefined();

    // Project filter narrows to one project.
    const logoOnly = report("profitability-details", { project: "p-2", showTeamMembers: "yes" });
    expect(row(logoOnly, "Jordan Example")).toBeDefined();
    expect(row(logoOnly, "Alex Example")).toBeUndefined();

    // Profitability Summary ignores showTeamMembers.
    const summary = report("profitability-summary", { showTeamMembers: "yes" });
    expect(row(summary, "Team Members")).toBeUndefined();
  });

  it("shows 0 labour cost and the base-currency footnote in a foreign currency", () => {
    const alex = addMember("Alex", "Example", "alex@example.com", 50);
    project("p-eu", "Euro site", "c-euro");
    time("t-eu", "p-eu", { identitySourceId: alex.userSourceId, duration: 7200 });

    const eur = report("profitability-details", { currency: "EUR", showTeamMembers: "yes" });
    expect(row(eur, "Team Members")).toBeDefined();
    expect(val(eur, "Alex Example", "hours")).toBe("2.0h");
    expect(val(eur, "Alex Example", "labour")).toBe(0);
    expect(eur.footnotes?.some((f) => f.includes("Labour Cost is 0 in EUR"))).toBe(true);
    expect(eur.footnotes?.some((f) => f.includes("Team Members breaks down"))).toBe(true);
  });

  it("wires showTeamMembers through REST GET /api/reports/profitability-details and MCP run_report", async () => {
    const alex = addMember("Alex", "Example", "alex@example.com", 45);
    project("p-1", "Website", "c-acme");
    time("t-1", "p-1", { identitySourceId: alex.userSourceId, duration: 7200 });

    // REST route
    const restOff = await app.request(
      "GET",
      "/api/reports/profitability-details?asOf=2026-12-31&currency=USD",
    );
    expect(restOff.status).toBe(200);
    expect(row(restOff.json, "Team Members")).toBeUndefined();

    const restOn = await app.request(
      "GET",
      "/api/reports/profitability-details?asOf=2026-12-31&currency=USD&showTeamMembers=yes",
    );
    expect(restOn.status).toBe(200);
    expect(row(restOn.json, "Team Members")).toBeDefined();
    expect(val(restOn.json, "Alex Example", "hours")).toBe("2.0h");
    expect(val(restOn.json, "Alex Example", "labour")).toBe(90);

    // MCP run_report
    const tok = await app.request("POST", "/api/auth/tokens", {
      name: "Report Test",
      readOnly: true,
    });
    expect(tok.status).toBe(201);
    const mcpRes = await app.request(
      "POST",
      "/api/mcp",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "run_report",
          arguments: {
            type: "profitability-details",
            asOf: "2026-12-31",
            currency: "USD",
            showTeamMembers: "yes",
          },
        },
      },
      { Cookie: "", Authorization: `Bearer ${tok.json.token}` },
    );
    expect(mcpRes.status).toBe(200);
    expect(mcpRes.json.result.isError).toBeUndefined();
    const mcpReport = JSON.parse(mcpRes.json.result.content[0].text) as Report;
    expect(row(mcpReport, "Team Members")).toBeDefined();
    expect(val(mcpReport, "Alex Example", "hours")).toBe("2.0h");
    expect(val(mcpReport, "Alex Example", "labour")).toBe(90);
  });
});
