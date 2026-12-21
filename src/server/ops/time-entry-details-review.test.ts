/**
 * Time Entry Details review fixes (#1011): own-time scope on the Project filter and the subtitle,
 * services and tasks grouped apart, rates for time stored under an identity id, unbilled value in
 * the currency's decimals and after rounding, an evening entry's business-timezone day, no
 * billable flag meaning billable, CSV group names and the Total Hours card. Fictional data only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { eq } from "drizzle-orm";
import { timeEntries, users } from "../../db/schema";
import { runReport } from "../repositories/reports";
import type { Report, ReportOptions } from "../repositories/reports";
import { reportCsvRows } from "../../shared/report-export";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp>;
let ownerCookie = "";
let samId = "";
let acmeId = "";
let otherClientId = "";
let websiteId = "";
let hiddenProjectId = "";

const call = (method: string, path: string, body?: unknown) => {
  t.setCookie(ownerCookie);
  return t.request(method, path, body);
};
async function logTime(body: Record<string, unknown>): Promise<string> {
  const res = await call("POST", "/api/resources/timeEntries", { isLogged: true, ...body });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.data.sourceId;
}
const col = (r: Report, key: string) => r.columns.findIndex((c) => c.key === key) - 1;
const run = (params: Record<string, string>, options: ReportOptions = {}) =>
  runReport(t.db, "time-entry-details", params, options);
const line = (r: Report, note: string) =>
  r.rows.find((x) => x.kind === "line" && x.cells.includes(note))!;

beforeAll(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  ownerCookie = t.getCookie();
  acmeId = (await call("POST", "/api/resources/clients", { organization: "Acme Inc." })).json.data
    .sourceId;
  otherClientId = (
    await call("POST", "/api/resources/clients", { organization: "Initech Example" })
  ).json.data.sourceId;
  websiteId = (
    await call("POST", "/api/resources/projects", { title: "Website", clientSourceId: acmeId })
  ).json.data.sourceId;
  hiddenProjectId = (
    await call("POST", "/api/resources/projects", {
      title: "Secret Rebrand",
      clientSourceId: otherClientId,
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
  expect((await call("PUT", `/api/team-members/${samId}`, { costRate: 40 })).status).toBe(200);
});

afterAll(() => t?.close());

describe("Time Entry Details review (#1011)", () => {
  it("offers and names only the projects and clients of a member's own time", async () => {
    await logTime({
      identitySourceId: samId,
      duration: 3600,
      startedAt: "2026-10-05T12:00:00",
      projectSourceId: websiteId,
      clientSourceId: acmeId,
      note: "Own work",
    });
    await logTime({
      duration: 3600,
      startedAt: "2026-10-05T12:00:00",
      projectSourceId: hiddenProjectId,
      clientSourceId: otherClientId,
      note: "Someone else's",
    });
    const own = { ownerIds: new Set([samId]), managedProjectIds: new Set<string>() };
    const range = { start: "2026-10-01", end: "2026-10-31", currency: "USD" };
    const r = run(range, { ownTime: own });
    expect(r.projects?.map((p) => p.value)).toEqual([websiteId]);
    const byProject = run({ ...range, project: hiddenProjectId }, { ownTime: own });
    expect(byProject.subtitle).not.toContain("Secret Rebrand");
    const byClient = run({ ...range, clients: otherClientId }, { ownTime: own });
    expect(byClient.subtitle).not.toContain("Initech");
    // The owner still sees every project.
    expect(run(range).projects?.map((p) => p.value)).toContain(hiddenProjectId);
  });

  it("groups a service and a task with the same id apart", async () => {
    await logTime({ duration: 600, startedAt: "2026-09-02T12:00:00", serviceSourceId: "1" });
    await logTime({ duration: 600, startedAt: "2026-09-02T12:00:00", taskSourceId: "1" });
    const r = run({ start: "2026-09-01", end: "2026-09-30", currency: "USD", groupBy: "service" });
    expect(
      r.rows.filter((x) => x.kind === "subtotal" && x.label.startsWith("Total for")),
    ).toHaveLength(2);
  });

  it("finds the rates of time stored under a member's identity id", async () => {
    t.db.update(users).set({ identityUuid: "identity-sam" }).where(eq(users.sourceId, samId)).run();
    await logTime({
      identitySourceId: "identity-sam",
      duration: 3600,
      startedAt: "2026-08-04T12:00:00",
      note: "Identity time",
    });
    const r = run(
      { start: "2026-08-01", end: "2026-08-31", currency: "USD", columns: "rate,cost-rate,cost" },
      { seesRates: true },
    );
    const row = line(r, "Identity time");
    expect(row.cells[col(r, "rate")]).toBe(100);
    expect(row.cells[col(r, "costRate")]).toBe(40);
    expect(row.cells[col(r, "cost")]).toBe(40);
  });

  it("values unbilled time in the currency's own decimals", async () => {
    const kwd = (
      await call("POST", "/api/resources/clients", {
        organization: "Gulf Example",
        currencyCode: "KWD",
      })
    ).json.data.sourceId;
    const project = (
      await call("POST", "/api/resources/projects", {
        title: "Gulf site",
        clientSourceId: kwd,
        billingMethod: "project_rate",
        rate: 10.1,
      })
    ).json.data.sourceId;
    await logTime({
      duration: 4500,
      startedAt: "2026-07-07T12:00:00",
      projectSourceId: project,
      clientSourceId: kwd,
      note: "Fils",
    });
    const r = run({ start: "2026-07-01", end: "2026-07-31", currency: "KWD" });
    // 1.25 h at 10.100 KWD is 12.625, as on an invoice.
    expect(line(r, "Fils").cells[col(r, "amount")]).toBe(12.625);
  });

  it("values unbilled time after Time Tracking's rounding, as an invoice does", async () => {
    expect((await call("PUT", "/api/settings/time-tracking", { roundTo: "6" })).status).toBe(200);
    await logTime({
      identitySourceId: samId,
      duration: 2808,
      startedAt: "2026-06-03T12:00:00",
      note: "Rounded",
    });
    const r = run({ start: "2026-06-01", end: "2026-06-30", currency: "USD" });
    // 2808 s rounds up to 48 minutes: 0.8 h at 100.
    expect(line(r, "Rounded").cells[col(r, "amount")]).toBe(80);
    expect((await call("PUT", "/api/settings/time-tracking", { roundTo: "none" })).status).toBe(
      200,
    );
  });

  it("dates an evening entry with no local start by the business's day", async () => {
    const id = await logTime({ duration: 600, startedAt: "2026-12-20T01:30:00Z", note: "Evening" });
    t.db
      .update(timeEntries)
      .set({ localStartedAt: null, startedAt: "2026-12-20T01:30:00Z" })
      .where(eq(timeEntries.sourceId, id))
      .run();
    // Saturday 8:30 pm in New York: December 19, in the week of December 13.
    const r = run({ start: "2026-12-13", end: "2026-12-19", currency: "USD", groupBy: "week" });
    expect(line(r, "Evening").label).toBe("2026-12-19");
    expect(r.rows.find((x) => x.kind === "section")?.label).toBe("Week of 2026-12-13 – 2026-12-19");
  });

  it("counts an entry with no billable flag as billable", async () => {
    const id = await logTime({
      identitySourceId: samId,
      duration: 3600,
      startedAt: "2026-05-05T12:00:00",
      note: "No flag",
    });
    t.db.update(timeEntries).set({ billable: null }).where(eq(timeEntries.sourceId, id)).run();
    const r = run({ start: "2026-05-01", end: "2026-05-31", currency: "USD" });
    expect(line(r, "No flag").cells[col(r, "status")]).toBe("Billable");
    expect(line(r, "No flag").cells[col(r, "amount")]).toBe(100);
    expect(r.rows.some((x) => x.label === "Unbilled")).toBe(true);
  });

  it("keeps the report's totals out of the last group in a CSV", () => {
    const r = run({ start: "2026-05-01", end: "2026-10-31", currency: "USD", groupBy: "client" });
    const csv = reportCsvRows(r);
    const total = csv.find((x) => String(x.Date).startsWith("Total Time Logged"))!;
    expect(total.Group).toBe("");
    const unbilled = csv.find((x) => x.Date === "Unbilled")!;
    expect(unbilled.Group).toBe("");
  });

  it("shows Total Hours rounded once", async () => {
    await logTime({ duration: 4486, startedAt: "2026-04-07T12:00:00", note: "Odd seconds" });
    const r = run({ start: "2026-04-01", end: "2026-04-30", currency: "USD" });
    expect(r.summaryCards?.find((c) => c.label === "Total Hours")?.value).toBe("1.25h");
  });
});
