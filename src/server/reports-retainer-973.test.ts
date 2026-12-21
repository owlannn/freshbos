// #973: Retainer Summary is a work drawdown report, as in FreshBooks
// (https://support.freshbooks.com/hc/en-us/articles/360028561611): pick a retainer client and one
// of its periods, see the hours used against the hours in the retainer, and the period's time
// grouped by Team Member, Client, Project or Service. Fictional data only.
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../db/schema";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import type { ReportOptions } from "./repositories/reports";
import { listTeamMembers } from "./services/auth-service";

let app: ReturnType<typeof createTestApp>;
let owner = "";
beforeEach(async () => {
  app = createTestApp();
  const r = await app.request("POST", "/api/setup", {
    business: { name: "Acme Inc.", country: "US", currency: "USD", timezone: "UTC" },
    owner: TEST_OWNER,
  });
  expect(r.status).toBe(200);
  owner = listTeamMembers(app.db)[0]!.userSourceId;
  for (const [sourceId, organization] of [
    ["c-acme", "Acme Inc."],
    ["c-globex", "Example Co."],
  ])
    app.db
      .insert(schema.clients)
      .values({ sourceId, organization, currencyCode: "USD", rawJson: {} })
      .run();
  app.db
    .insert(schema.retainers)
    .values([
      {
        sourceId: "ret-acme",
        clientSourceId: "c-acme",
        title: "Acme support",
        status: "active",
        frequency: "monthly",
        startDate: "2026-01-01",
        nextIssueDate: "2026-04-01",
        hoursBudget: "10",
        amount: "1000.00",
        currencyCode: "USD",
        rawJson: {},
      },
      {
        sourceId: "ret-globex",
        clientSourceId: "c-globex",
        title: "Example support",
        status: "active",
        frequency: "monthly",
        startDate: "2026-01-01",
        amount: "500.00",
        currencyCode: "USD",
        rawJson: {},
      },
    ])
    .run();
  const period = (retainerSourceId: string, periodStart: string, periodEnd: string) => ({
    retainerSourceId,
    periodStart,
    periodEnd,
    fee: "1000.00",
    hoursBudget: "10",
    excessRate: "120",
    currencyCode: "USD",
    createdAt: periodStart,
  });
  app.db
    .insert(schema.retainerPeriods)
    .values([
      period("ret-acme", "2026-02-01", "2026-03-01"),
      period("ret-acme", "2026-03-01", "2026-04-01"),
      period("ret-globex", "2026-03-01", "2026-04-01"),
    ])
    .run();
  app.db
    .insert(schema.projects)
    .values([
      { sourceId: "p-site", title: "Website", clientSourceId: "c-acme", active: true, rawJson: {} },
      {
        sourceId: "p-app",
        title: "Mobile app",
        clientSourceId: "c-acme",
        active: true,
        rawJson: {},
      },
    ])
    .run();
  app.db
    .insert(schema.services)
    .values([
      { sourceId: "s-design", name: "Design", rawJson: {} },
      { sourceId: "s-dev", name: "Development", rawJson: {} },
    ])
    .run();
});
afterEach(() => app.close());

let n = 0;
function time(v: Partial<typeof schema.timeEntries.$inferInsert>) {
  const date = v.startedAt ?? "2026-03-10T10:00:00";
  app.db
    .insert(schema.timeEntries)
    .values({
      sourceId: `te-${++n}`,
      clientSourceId: "c-acme",
      identitySourceId: owner,
      duration: 3600,
      isLogged: true,
      billable: true,
      billed: true,
      retainerId: "ret-acme",
      rawJson: {},
      ...v,
      startedAt: date,
      localStartedAt: date,
    })
    .run();
}

const report = (params: Record<string, string> = {}, options: ReportOptions = {}) =>
  runReport(
    app.db,
    "retainer-summary",
    { start: "2026-01-01", end: "2026-12-31", currency: "USD", ...params },
    options,
  );
const row = (r: ReturnType<typeof report>, label: string) => r.rows.find((x) => x.label === label);

describe("#973 Retainer Summary: list of retainers (no client chosen)", () => {
  it("offers the retainer clients and their periods, and links each retainer", () => {
    const r = report();
    expect(r.retainerClients?.map((c) => c.value)).toEqual(["c-acme", "c-globex"]);
    expect(r.retainerPeriods?.filter((p) => p.client === "c-acme").map((p) => p.value)).toEqual([
      "ret-acme:2026-03-01",
      "ret-acme:2026-02-01",
    ]);
    const acme = row(r, "Acme support")!;
    expect(acme.href).toBe("/retainers?usage=ret-acme");
    // The existing columns stay where MCP callers read them; Next Issue no longer shows the start.
    expect(acme.cells[3]).toBe("2026-04-01");
    expect(row(r, "Example support")!.cells[3]).toBe("—");
  });

  it("only lists clients the member can see (Client Access)", () => {
    const r = report({}, { allowClient: (id) => id === "c-globex" });
    expect(r.retainerClients?.map((c) => c.value)).toEqual(["c-globex"]);
    expect(r.retainerPeriods?.every((p) => p.client === "c-globex")).toBe(true);
    expect(row(r, "Acme support")).toBeUndefined();
  });
});

describe("#973 Retainer Summary: one client's period", () => {
  it("draws the period's time down against the hours in the retainer", () => {
    time({ duration: 4 * 3600, projectSourceId: "p-site", serviceSourceId: "s-design" });
    time({ duration: 8 * 3600, projectSourceId: "p-app", serviceSourceId: "s-dev" });
    // Not this period, not counted (non-billable, other period, running timer).
    time({ startedAt: "2026-02-10T10:00:00" });
    time({ billable: false });
    time({ activeTimer: true });
    const r = report({ client: "c-acme", period: "ret-acme:2026-03-01" });
    expect(r.retainerClient).toBe("c-acme");
    expect(r.retainerPeriod).toBe("ret-acme:2026-03-01");
    const cards = Object.fromEntries((r.summaryCards ?? []).map((c) => [c.label, c.value]));
    expect(cards["Hours in Retainer"]).toBe(10);
    expect(cards["Hours Used"]).toBe(12);
    expect(cards["Hours Remaining"]).toBe(0);
    expect(cards["Excess Hours"]).toBe(2);
    expect(cards["Excess Amount (USD)"]).toBe(240);
    // Overview rows stay at the top (pinned) and go to the CSV and PDF too.
    expect(row(r, "Hours Used")).toMatchObject({ pinned: true, cells: ["", "", "", "", "", 12] });
    expect(row(r, "Total Hours Used")?.cells.at(-1)).toBe(12);
    // Grouped by Team Member by default: one group with both entries.
    const lines = r.rows.filter((x) => x.kind === "line" && !x.pinned);
    expect(lines).toHaveLength(2);
  });

  it("defaults to the current period, else the latest one", () => {
    time({ startedAt: "2026-02-10T10:00:00", duration: 3 * 3600 });
    const r = report({ client: "c-acme" });
    expect(r.retainerPeriod).toBe("ret-acme:2026-03-01");
    // A period of another client's retainer is ignored.
    const other = report({ client: "c-acme", period: "ret-globex:2026-03-01" });
    expect(other.retainerPeriod).toBe("ret-acme:2026-03-01");
    const feb = report({ client: "c-acme", period: "ret-acme:2026-02-01" });
    expect(row(feb, "Hours Used")?.cells.at(-1)).toBe(3);
  });

  it("groups the time by project or service", () => {
    time({ duration: 2 * 3600, projectSourceId: "p-site", serviceSourceId: "s-design" });
    time({ duration: 3 * 3600, projectSourceId: "p-site", serviceSourceId: "s-dev" });
    time({ duration: 1 * 3600, projectSourceId: "p-app", serviceSourceId: "s-dev" });
    const byProject = report({ client: "c-acme", groupBy: "project" });
    expect(row(byProject, "Total Website")?.cells.at(-1)).toBe(5);
    expect(row(byProject, "Total Mobile app")?.cells.at(-1)).toBe(1);
    const byService = report({ client: "c-acme", groupBy: "service" });
    expect(row(byService, "Total Development")?.cells.at(-1)).toBe(4);
    expect(row(byService, "Total Design")?.cells.at(-1)).toBe(2);
    expect(byService.rows.filter((x) => x.kind === "section").map((x) => x.label)).toEqual([
      "Usage Overview",
      "Design",
      "Development",
    ]);
  });

  it("refuses a client the member can't see, and says when a client has no periods yet", () => {
    const hidden = report({ client: "c-acme" }, { allowClient: (id) => id === "c-globex" });
    expect(hidden.retainerClient).toBeUndefined();
    expect(row(hidden, "Acme support")).toBeUndefined();
    app.db.delete(schema.retainerPeriods).run();
    const none = report({ client: "c-acme" });
    expect(none.rows[0]).toMatchObject({ pinned: true });
    expect(none.rows[0]!.label).toMatch(/No retainer periods yet/);
  });

  it("lists only the member's own time when they see only their own", () => {
    time({ duration: 2 * 3600 });
    time({ duration: 5 * 3600, identitySourceId: "someone-else" });
    const r = report(
      { client: "c-acme" },
      { ownTime: { ownerIds: new Set([owner]), managedProjectIds: new Set() } },
    );
    expect(r.rows.filter((x) => x.kind === "line" && !x.pinned)).toHaveLength(1);
    // The overview is the retainer's: all of its time counts.
    expect(row(r, "Hours Used")?.cells.at(-1)).toBe(7);
    expect(r.footnotes?.join(" ")).toMatch(/1 entry isn't listed/);
    // The bottom row says it covers only what's listed (review of #1000).
    expect(row(r, "Total Listed Hours")?.cells.at(-1)).toBe(2);
    expect(row(r, "Total Hours Used")).toBeUndefined();
  });

  it("never lists another client's time, even on this client's retainer (Client Access)", () => {
    time({ duration: 2 * 3600, note: "Acme work" });
    // An entry moved to another client keeps its retainer link.
    time({ duration: 3 * 3600, clientSourceId: "c-globex", note: "Example work" });
    const r = report({ client: "c-acme" }, { allowClient: (id) => id === "c-acme" });
    const notes = r.rows.filter((x) => x.kind === "line" && !x.pinned).map((x) => x.cells[4]);
    expect(notes).toEqual(["Acme work"]);
    expect(JSON.stringify(r.rows)).not.toContain("Example work");
    expect(row(r, "Total Listed Hours")?.cells.at(-1)).toBe(2);
  });
});

describe("#973 review: the period's own dates and currency", () => {
  it("heads the report with the retainer period, not the Date Range", () => {
    const r = report({
      client: "c-acme",
      period: "ret-acme:2026-02-01",
      start: "2026-03-01",
      end: "2026-03-31",
    });
    expect(r.period).toEqual({ start: "2026-02-01", end: "2026-02-28" });
    expect(r.dateRangeLabel).toMatch(/02\/01\/2026|Feb/);
    expect(r.footnotes?.join(" ")).not.toMatch(/Period: For/);
  });

  it("shows the excess amount in the period's currency, at its decimals", () => {
    app.db.update(schema.retainerPeriods).set({ currencyCode: "KWD", excessRate: "10.125" }).run();
    time({ duration: 11 * 3600 });
    const r = report({ client: "c-acme", period: "ret-acme:2026-03-01" });
    expect(r.currency).toBe("KWD");
    const card = r.summaryCards?.find((c) => c.label === "Excess Amount (KWD)");
    expect(card).toMatchObject({ value: 10.125, isMoney: true });
    expect(r.footnotes?.join(" ")).toContain("KWD 10.125 an hour");
  });

  it("leaves out the excess amount when the excess rate is zero", () => {
    app.db.update(schema.retainerPeriods).set({ excessRate: "0.00" }).run();
    time({ duration: 11 * 3600 });
    const r = report({ client: "c-acme", period: "ret-acme:2026-03-01" });
    expect(r.summaryCards?.some((c) => c.label.startsWith("Excess Amount"))).toBe(false);
    expect(r.footnotes?.join(" ")).not.toMatch(/billed at/);
  });
});
