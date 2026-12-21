/**
 * Time Entry Details' filters (#975), as FreshBooks' report
 * (https://support.freshbooks.com/hc/en-us/articles/115002979847): Group By with a subtotal per
 * group, Limit To Clients (Internal too), Project and Hours / Statuses, Billed / Unbilled /
 * Non-Billable subtotals, and Customize Report's rate and cost columns. Fictional data only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { runReport } from "../repositories/reports";
import type { Report, ReportOptions } from "../repositories/reports";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp>;
let ownerCookie = "";
let samId = "";
let acmeId = "";
let globexId = "";
let websiteId = "";

const call = (method: string, path: string, body?: unknown) => {
  t.setCookie(ownerCookie);
  return t.request(method, path, body);
};

async function logTime(body: Record<string, unknown>) {
  const res = await call("POST", "/api/resources/timeEntries", {
    isLogged: true,
    identitySourceId: samId,
    ...body,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.data.sourceId as string;
}

const RANGE = { start: "2026-11-01", end: "2026-11-30", currency: "USD" };
const run = (params: Record<string, string> = {}, options: ReportOptions = {}) =>
  runReport(t.db, "time-entry-details", { ...RANGE, ...params }, options);
const col = (r: Report, key: string) => r.columns.findIndex((c) => c.key === key) - 1;
const lines = (r: Report) => r.rows.filter((x) => x.kind === "line" && !x.pinned);
const notes = (r: Report) => lines(r).map((x) => x.cells[col(r, "note")]);
const row = (r: Report, label: string) => r.rows.find((x) => x.label === label)!;

beforeAll(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  ownerCookie = t.getCookie();
  acmeId = (await call("POST", "/api/resources/clients", { organization: "Acme Inc." })).json.data
    .sourceId;
  globexId = (await call("POST", "/api/resources/clients", { organization: "Globex Example" })).json
    .data.sourceId;
  websiteId = (
    await call("POST", "/api/resources/projects", {
      title: "Website",
      clientSourceId: acmeId,
      billingMethod: "team_member_rate",
    })
  ).json.data.sourceId;
  const invite = await call("POST", "/api/team-members", {
    firstName: "Sam",
    lastName: "Example",
    email: "sam@example.com",
    role: "employee",
    billableRate: 100,
  });
  expect(invite.status, JSON.stringify(invite.json)).toBe(201);
  samId = invite.json.data.userSourceId;
  const cost = await call("PUT", `/api/team-members/${samId}`, { costRate: 40 });
  expect(cost.status, JSON.stringify(cost.json)).toBe(200);

  // Week of Sunday 2026-11-01: 2h unbilled on Acme's Website project.
  await logTime({
    note: "Design",
    duration: 2 * 3600,
    billable: true,
    startedAt: "2026-11-03T12:00:00",
    projectSourceId: websiteId,
    clientSourceId: acmeId,
  });
  // Week of 2026-11-08: 1h billed to Globex (no project), 3h of internal non-billable time.
  await logTime({
    note: "Support",
    duration: 3600,
    billable: true,
    billed: true,
    startedAt: "2026-11-10T12:00:00",
    clientSourceId: globexId,
  });
  await logTime({
    note: "Admin",
    duration: 3 * 3600,
    billable: false,
    startedAt: "2026-11-11T12:00:00",
  });
});

afterAll(() => t?.close());

describe("Time Entry Details filters (#975)", () => {
  it("lists every entry with Billed, Unbilled and Non-Billable subtotals", () => {
    const r = run();
    expect(notes(r)).toEqual(["Admin", "Support", "Design"]);
    const hours = col(r, "hours");
    const amount = col(r, "amount");
    expect(row(r, "Billed").cells[hours]).toBe(1);
    expect(row(r, "Billed").cells[amount]).toBe(100);
    expect(row(r, "Unbilled").cells[hours]).toBe(2);
    expect(row(r, "Unbilled").cells[amount]).toBe(200);
    expect(row(r, "Non-Billable").cells[hours]).toBe(3);
    expect(row(r, "Total Time Logged (USD)").cells[amount]).toBe(300);
    expect(r.columns[amount + 1].label).toBe("Total Billable");
  });

  it("groups by client with a subtotal per client, Internal last", () => {
    const r = run({ groupBy: "client" });
    const sections = r.rows.filter((x) => x.kind === "section").map((x) => x.label);
    expect(sections).toEqual(["Acme Inc.", "Globex Example", "Internal"]);
    const hours = col(r, "hours");
    expect(row(r, "Total for Acme Inc.").cells[hours]).toBe(2);
    expect(row(r, "Total for Internal").cells[hours]).toBe(3);
    // Each group's entries sit between its heading and its subtotal.
    const at = r.rows.findIndex((x) => x.label === "Globex Example");
    expect(r.rows[at + 1].cells[col(r, "note")]).toBe("Support");
    expect(r.rows[at + 2].label).toBe("Total for Globex Example");
  });

  it("groups by team member, project, service and week", () => {
    const sectionsOf = (groupBy: string) =>
      run({ groupBy })
        .rows.filter((x) => x.kind === "section")
        .map((x) => x.label);
    expect(sectionsOf("member")).toEqual(["Sam Example"]);
    expect(sectionsOf("project")).toEqual(["Website", "General"]);
    expect(sectionsOf("service")).toEqual(["No service"]);
    // Weeks start on Sunday (the default), newest first.
    expect(sectionsOf("week")).toEqual([
      "Week of 2026-11-08 – 2026-11-14",
      "Week of 2026-11-01 – 2026-11-07",
    ]);
    // An unknown grouping groups nothing.
    expect(sectionsOf("nope")).toEqual([]);
  });

  it("limits to the chosen clients, Internal being time for no client", () => {
    expect(notes(run({ clients: acmeId }))).toEqual(["Design"]);
    expect(notes(run({ clients: "internal" }))).toEqual(["Admin"]);
    expect(notes(run({ clients: `${globexId},internal` }))).toEqual(["Admin", "Support"]);
    expect(run({ clients: acmeId }).subtitle).toContain("Clients: Acme Inc.");
  });

  it("only accepts clients the member can see", () => {
    const allowClient = (id: string | null) => id !== globexId;
    const r = run({ clients: globexId }, { allowClient });
    expect(notes(r)).toEqual([]);
    expect(r.subtitle).not.toContain("Globex");
    // Unfiltered, they don't see Globex's time either.
    expect(notes(run({}, { allowClient }))).not.toContain("Support");
  });

  it("limits to one project, and offers the projects", () => {
    const r = run({ project: websiteId });
    expect(notes(r)).toEqual(["Design"]);
    expect(r.projects).toEqual([{ value: websiteId, label: "Website" }]);
  });

  it("limits to billed, unbilled or non-billable hours", () => {
    expect(notes(run({ timeStatus: "billed" }))).toEqual(["Support"]);
    expect(notes(run({ timeStatus: "unbilled" }))).toEqual(["Design"]);
    expect(notes(run({ timeStatus: "non-billable" }))).toEqual(["Admin"]);
  });

  it("links each entry's client and project", () => {
    const design = lines(run()).find((x) => x.cells.includes("Design"))!;
    expect(design.cellHrefs?.[1]).toBe(`/clients/${acmeId}`);
    expect(design.cellHrefs?.[2]).toBe(`/projects/${websiteId}`);
    const admin = lines(run()).find((x) => x.cells.includes("Admin"))!;
    expect(admin.cellHrefs).toBeUndefined();
  });

  it("adds Billable Rate, Cost Rate and Total Cost for those who see team rates", () => {
    const r = run({ columns: "rate,cost-rate,cost" }, { seesRates: true });
    expect(r.rateColumns).toBe(true);
    expect(r.columns.map((c) => c.label).slice(-4)).toEqual([
      "Billable Rate",
      "Total Billable",
      "Cost Rate",
      "Total Cost",
    ]);
    const design = lines(r).find((x) => x.cells.includes("Design"))!;
    expect(design.cells[col(r, "rate")]).toBe(100);
    expect(design.cells[col(r, "costRate")]).toBe(40);
    expect(design.cells[col(r, "cost")]).toBe(80);
    // 6h at 40.
    expect(row(r, "Total Time Logged (USD)").cells[col(r, "cost")]).toBe(240);
    const admin = lines(r).find((x) => x.cells.includes("Admin"))!;
    expect(admin.cells[col(r, "rate")]).toBe("—");
  });

  it("leaves the rate columns out for those who don't", () => {
    const r = run({ columns: "rate,cost-rate,cost" });
    expect(r.rateColumns).toBe(false);
    expect(r.columns.map((c) => c.key)).not.toContain("cost");
    expect(r.columns.map((c) => c.key)).not.toContain("rate");
  });

  it("passes the new filters through the API", async () => {
    const qs = new URLSearchParams({
      ...RANGE,
      groupBy: "client",
      clients: "internal",
      timeStatus: "non-billable",
      columns: "cost",
    });
    const res = await call("GET", `/api/reports/time-entry-details?${qs}`);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const r = res.json as Report;
    expect(notes(r)).toEqual(["Admin"]);
    // The owner sees team rates.
    expect(row(r, "Total Time Logged (USD)").cells[col(r, "cost")]).toBe(120);
  });
});
