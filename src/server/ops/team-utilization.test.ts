/**
 * Team Utilization (#974), as FreshBooks' report
 * (https://support.freshbooks.com/hc/en-us/articles/13571171728653): the Team Member filter, the
 * Utilization Rate (billable hours / capacity, two decimals), each member's time by client and
 * project, and the same member lookup as Time Entry Details. Fictional data only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { runReport } from "../repositories/reports";
import type { Report } from "../repositories/reports";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { eq } from "drizzle-orm";
import { timeEntries, users } from "../../db/schema";
import { createTeamMemberRecord } from "../services/auth-service";
import { reportCsvRows, sortReportRows } from "../../shared/report-export";
import { generateReportPdfBuffer, pdfWithFonts } from "../services/pdf-service";
import { readablePdf } from "../pdf-test-text";

let t: ReturnType<typeof createTestApp>;
let ownerCookie = "";
let samId = "";
let alexId = "";
let clientId = "";
let projectId = "";

const call = (method: string, path: string, body?: unknown) => {
  t.setCookie(ownerCookie);
  return t.request(method, path, body);
};

async function invite(firstName: string, email: string): Promise<string> {
  const res = await call("POST", "/api/team-members", {
    firstName,
    lastName: "Example",
    email,
    role: "employee",
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.data.userSourceId;
}

async function logTime(body: Record<string, unknown>) {
  const res = await call("POST", "/api/resources/timeEntries", {
    isLogged: true,
    startedAt: "2026-11-10T12:00:00",
    ...body,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
}

// Four weeks: Monday 2026-11-02 to Sunday 2026-11-29.
const RANGE = { start: "2026-11-02", end: "2026-11-29" };
const col = (r: Report, key: string) => r.columns.findIndex((c) => c.key === key) - 1;
const row = (r: Report, label: string) => r.rows.find((x) => x.label === label)!;

beforeAll(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  ownerCookie = t.getCookie();
  clientId = (await call("POST", "/api/resources/clients", { organization: "Acme Inc." })).json.data
    .sourceId;
  projectId = (
    await call("POST", "/api/resources/projects", { title: "Website", clientSourceId: clientId })
  ).json.data.sourceId;
  samId = await invite("Sam", "sam@example.com");
  alexId = await invite("Alex", "alex@example.com");
  for (const id of [samId, alexId]) {
    const res = await call("PUT", `/api/team-members/${id}`, { capacityHours: 10 });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    // Established members who joined before RANGE (2026-11-02..2026-11-29).
    const u = t.db.select().from(users).where(eq(users.sourceId, id)).get()!;
    t.db
      .update(users)
      .set({ rawJson: { ...(u.rawJson as object), joinedAt: "2026-10-01T12:00:00.000Z" } })
      .where(eq(users.sourceId, id))
      .run();
  }
  // Sam: 8h billable on the Website project, 2h internal non-billable.
  await logTime({
    identitySourceId: samId,
    duration: 8 * 3600,
    billable: true,
    projectSourceId: projectId,
    clientSourceId: clientId,
  });
  await logTime({ identitySourceId: samId, duration: 2 * 3600, billable: false });
  // Alex: 40h of non-billable work, and a timer still running.
  await logTime({ identitySourceId: alexId, duration: 40 * 3600, billable: false });
  await logTime({
    identitySourceId: alexId,
    duration: 3600,
    billable: true,
    isLogged: false,
    activeTimer: true,
  });
  // A running timer saved as logged is still running (#993 review).
  await logTime({
    identitySourceId: alexId,
    duration: 3600,
    billable: true,
    isLogged: true,
    activeTimer: true,
  });
});

afterAll(() => t?.close());

describe("Team Utilization (#974)", () => {
  it("shows the Utilization Rate as billable hours over capacity, to two decimals", () => {
    const r = runReport(t.db, "team-utilization", RANGE);
    const rate = col(r, "utilizationRate");
    expect(r.columns[rate + 1].label).toBe("Utilization Rate");
    // Sam: 8 billable of 40 capacity (10h × 4 weeks).
    expect(row(r, "Sam Example").cells[rate]).toBe("20.00%");
    expect(row(r, "Sam Example").cells[col(r, "capacity")]).toBe(40);
    // Alex: 40h logged, none billable: 0.00%, while Logged / Capacity is 100%.
    expect(row(r, "Alex Example").cells[rate]).toBe("0.00%");
    expect(row(r, "Alex Example").cells[col(r, "capacityUse")]).toBe("100%");
    // Totals: 8 billable of 80.
    expect(row(r, "Total").cells[rate]).toBe("10.00%");
  });

  it("leaves a running timer out", () => {
    const r = runReport(t.db, "team-utilization", RANGE);
    expect(row(r, "Alex Example").cells[col(r, "total")]).toBe(40);
    expect(row(r, "Alex Example").cells[col(r, "billable")]).toBe(0);
  });

  it("limits the report to one team member, and lists the members to choose from", () => {
    const r = runReport(t.db, "team-utilization", { ...RANGE, teamMember: samId });
    expect(r.teamMember).toBe(samId);
    expect(r.teamMembers?.map((m) => m.value)).toEqual(expect.arrayContaining([samId, alexId]));
    const members = r.rows.filter((x) => x.kind === "line" && !x.indentLevel).map((x) => x.label);
    expect(members).toEqual(["Sam Example"]);
    expect(row(r, "Total").cells[col(r, "total")]).toBe(10);
    expect(r.subtitle).toContain("Sam Example");
  });

  it("breaks each member's time down by client and project", () => {
    const r = runReport(t.db, "team-utilization", RANGE);
    const at = r.rows.findIndex((x) => x.label === "Sam Example: by Client and Project");
    expect(r.rows[at].kind).toBe("section");
    const [client, project, internal, none] = r.rows.slice(at + 1, at + 5);
    expect(client).toMatchObject({
      label: "Acme Inc.",
      indentLevel: 1,
      href: `/clients/${clientId}`,
    });
    expect(client.cells[col(r, "total")]).toBe(8);
    expect(project).toMatchObject({
      label: "Acme Inc. / Website",
      indentLevel: 2,
      href: `/projects/${projectId}`,
    });
    expect(internal).toMatchObject({ label: "Internal", indentLevel: 1 });
    expect(internal.cells[col(r, "nonbillable")]).toBe(2);
    expect(none).toMatchObject({ label: "Internal / No project", indentLevel: 2 });
    // A CSV row still says whose project it is (#993 review).
    const csv = reportCsvRows(r).map((x) => x["Team Member"]);
    expect(csv).toContain("Acme Inc. / Website");
  });

  it("names a deleted member as Time Entry Details does", async () => {
    const del = await call("DELETE", `/api/team-members/${alexId}`);
    expect(del.status, JSON.stringify(del.json)).toBe(200);
    // They left on 2026-11-16: capacity counts only their two weeks (#993 review).
    const u = t.db.select().from(users).where(eq(users.sourceId, alexId)).get()!;
    t.db
      .update(users)
      .set({ rawJson: { ...(u.rawJson as object), deletedAt: "2026-11-15T12:00:00.000Z" } })
      .where(eq(users.sourceId, alexId))
      .run();
    const r = runReport(t.db, "team-utilization", RANGE);
    expect(row(r, "Alex Example (deleted)").cells[col(r, "total")]).toBe(40);
    expect(row(r, "Alex Example (deleted)").cells[col(r, "capacity")]).toBe(20);
    const details = runReport(t.db, "time-entry-details", { ...RANGE, currency: "USD" });
    expect(details.rows.some((x) => x.cells[0] === "Alex Example (deleted)")).toBe(true);
  });

  it("shows a member who sees only their own time just their own", () => {
    const own = { ownerIds: new Set([samId]), managedProjectIds: new Set<string>() };
    const r = runReport(t.db, "team-utilization", RANGE, { ownTime: own });
    const members = r.rows.filter((x) => x.kind === "line" && !x.indentLevel).map((x) => x.label);
    expect(members).toEqual(["Sam Example"]);
    expect(r.teamMembers?.map((m) => m.value)).toEqual([samId]);
  });

  it("shows a project manager their team's hours on their projects, but no one else's capacity", () => {
    // A manager of the Website project, who sees only their own time otherwise (#993 review).
    const own = { ownerIds: new Set(["someone-else"]), managedProjectIds: new Set([projectId]) };
    const r = runReport(t.db, "team-utilization", RANGE, { ownTime: own });
    const sam = row(r, "Sam Example");
    expect(sam.cells[col(r, "total")]).toBe(8);
    expect(sam.cells[col(r, "capacity")]).toBe("");
    expect(sam.cells[col(r, "utilizationRate")]).toBe("—");
    expect(row(r, "Total").cells[col(r, "capacity")]).toBe("");
    // Filtering to Sam names Sam, not "Former team member".
    const one = runReport(
      t.db,
      "team-utilization",
      { ...RANGE, teamMember: samId },
      { ownTime: own },
    );
    expect(one.subtitle).toContain("Sam Example");
    expect(one.subtitle).not.toContain("Former team member");
  });

  it("measures an open-ended range from the first time logged to today, not from 1900", () => {
    const r = runReport(t.db, "team-utilization", { start: "1900-01-01", end: "9999-12-31" });
    const cap = Number(row(r, "Sam Example").cells[col(r, "capacity")]);
    // 10h a week from 2026-11-10 to today: a few hundred hours at most, never millions.
    expect(cap).toBeGreaterThan(0);
    expect(cap).toBeLessThan(10 * 52 * 5);
  });

  it("sorts rows with no Utilization Rate last, either way", () => {
    const rows = ["—", "0.00%", "20.00%"].map((v) => ({
      label: v,
      cells: [v],
      kind: "line" as const,
    }));
    expect(sortReportRows(rows, 1, "asc").map((x) => x.label)).toEqual(["0.00%", "20.00%", "—"]);
    expect(sortReportRows(rows, 1, "desc").map((x) => x.label)).toEqual(["20.00%", "0.00%", "—"]);
  });

  it("prints hours with an h, and the whole Utilization Rate header, in the emailed PDF", async () => {
    const r = runReport(t.db, "team-utilization", RANGE);
    const pdf = await pdfWithFonts(() => generateReportPdfBuffer(t.db, r));
    const text = readablePdf(new Uint8Array(pdf!));
    expect(text).toContain("Utilization Rate");
    expect(text).not.toContain("Utilization R…");
    expect(text).toContain("8.00h");
    expect(text).toContain("40.00h");
  });
});

describe("Team Utilization join-date proration (#1013)", () => {
  const userRaw = (db: ReturnType<typeof createTestApp>["db"], id: string) =>
    db.select().from(users).where(eq(users.sourceId, id)).get()!.rawJson as Record<string, unknown>;

  const patchUserRaw = (
    db: ReturnType<typeof createTestApp>["db"],
    id: string,
    patch: Record<string, unknown>,
  ) => {
    const cur = { ...userRaw(db, id), ...patch };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete cur[k];
    }
    db.update(users).set({ rawJson: cur }).where(eq(users.sourceId, id)).run();
  };

  async function setupApp() {
    const app = createTestApp();
    const setup = await app.request("POST", "/api/setup", {
      business: TEST_BUSINESS,
      owner: TEST_OWNER,
    });
    expect(setup.status).toBe(200);
    const cookie = app.getCookie();
    const ownerId = setup.json.user.sourceId as string;
    const req = (method: string, path: string, body?: unknown, c = cookie) => {
      app.setCookie(c);
      return app.request(method, path, body);
    };
    const inviteAndAccept = async (firstName: string, email: string, capacityHours = 10) => {
      const inv = await req("POST", "/api/team-members", {
        firstName,
        lastName: "Example",
        email,
        role: "employee",
        capacityHours,
      });
      expect(inv.status, JSON.stringify(inv.json)).toBe(201);
      const id = inv.json.data.userSourceId as string;
      // Not joined until the invite is accepted.
      expect(userRaw(app.db, id).joinedAt).toBeUndefined();
      const token = new URL(inv.json.inviteUrl as string).searchParams.get("reset");
      app.setCookie("");
      const accepted = await app.request("POST", "/api/auth/reset-password", {
        token,
        password: "pw-join-example-123",
      });
      expect(accepted.status, JSON.stringify(accepted.json)).toBe(200);
      return { id, memberCookie: app.getCookie() };
    };
    const log = async (id: string, startedAt: string, hours: number, billable = true) => {
      const res = await req("POST", "/api/resources/timeEntries", {
        identitySourceId: id,
        isLogged: true,
        startedAt,
        duration: hours * 3600,
        billable,
      });
      expect(res.status, JSON.stringify(res.json)).toBe(201);
    };
    return { app, ownerId, cookie, req, inviteAndAccept, log };
  }

  it("records joinedAt on setup, direct active creation, and invite acceptance, and preserves it on edits", async () => {
    const { app, ownerId, req, inviteAndAccept } = await setupApp();
    const biz2 = createSecondBusiness(app);
    const biz3 = createSecondBusiness(app);
    try {
      // First-run setup owner gets joinedAt immediately.
      const ownerJoined = userRaw(app.db, ownerId).joinedAt;
      expect(typeof ownerJoined).toBe("string");

      // Direct Active creation sets joinedAt immediately.
      const direct = createTeamMemberRecord(
        app.db,
        { firstName: "Morgan", lastName: "Example", email: "morgan@example.com", role: "employee" },
        { status: "Active" },
      );
      expect(typeof userRaw(app.db, direct.userSourceId).joinedAt).toBe("string");

      // Brand-new invite acceptance sets joinedAt and preserves it across team & profile edits.
      const { id: patId, memberCookie } = await inviteAndAccept("Pat", "pat@example.com");
      const acceptedAt = userRaw(app.db, patId).joinedAt;
      expect(typeof acceptedAt).toBe("string");
      patchUserRaw(app.db, patId, { joinedAt: "2026-11-16T09:00:00.000Z" });
      expect(
        (
          await req("PUT", `/api/team-members/${patId}`, {
            jobTitle: "Designer",
            joinedAt: "2020-01-01T00:00:00.000Z",
          })
        ).status,
      ).toBe(200);
      expect(
        (await req("PUT", "/api/auth/profile", { jobTitle: "Senior Designer" }, memberCookie))
          .status,
      ).toBe(200);
      expect(userRaw(app.db, patId).joinedAt).toBe("2026-11-16T09:00:00.000Z");

      // Existing-login invite acceptance via business switcher (/api/businesses/:id/accept).
      expect(
        (
          await biz2.request("POST", "/api/setup", {
            business: { ...TEST_BUSINESS, name: "Globex Ltd." },
            owner: { ...TEST_OWNER, email: "owner@globex.example.com" },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await biz2.request("POST", "/api/team-members", {
            firstName: "Jane",
            lastName: "Owner",
            email: TEST_OWNER.email,
            role: "admin",
          })
        ).status,
      ).toBe(201);
      expect(userRaw(biz2.db, ownerId).joinedAt).toBeUndefined();
      app.verifySignInEmail(TEST_OWNER.email);
      expect((await req("POST", `/api/businesses/${biz2.businessId!}/accept`, {})).status).toBe(
        200,
      );
      expect(typeof userRaw(biz2.db, ownerId).joinedAt).toBe("string");

      // Existing-login invite acceptance via /api/auth/login.
      expect(
        (
          await biz3.request("POST", "/api/setup", {
            business: { ...TEST_BUSINESS, name: "Initech Inc." },
            owner: { ...TEST_OWNER, email: "owner@initech.example.com" },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await biz3.request("POST", "/api/team-members", {
            firstName: "Jane",
            lastName: "Owner",
            email: TEST_OWNER.email,
            role: "admin",
          })
        ).status,
      ).toBe(201);
      expect(userRaw(biz3.db, ownerId).joinedAt).toBeUndefined();
      biz3.setCookie("");
      expect(
        (
          await biz3.request("POST", "/api/auth/login", {
            identifier: TEST_OWNER.email,
            password: TEST_OWNER.password,
          })
        ).status,
      ).toBe(200);
      expect(typeof userRaw(biz3.db, ownerId).joinedAt).toBe("string");
    } finally {
      biz3.close();
      biz2.close();
      app.close();
    }
  });

  it("prorates capacity for a member who joined mid-period", async () => {
    const { app, inviteAndAccept, log } = await setupApp();
    try {
      const { id: patId } = await inviteAndAccept("Pat", "pat@example.com", 10);
      // Joined Monday 2026-11-16: 14 days (2 weeks) of RANGE (2026-11-02..2026-11-29).
      patchUserRaw(app.db, patId, { joinedAt: "2026-11-16T12:00:00.000Z" });
      await log(patId, "2026-11-18T12:00:00", 4, true);

      const r = runReport(app.db, "team-utilization", RANGE);
      const pat = row(r, "Pat Example");
      expect(pat.cells[col(r, "capacity")]).toBe(20);
      expect(pat.cells[col(r, "utilizationRate")]).toBe("20.00%");
      expect(pat.cells[col(r, "capacityUse")]).toBe("20%");
    } finally {
      app.close();
    }
  });

  it("gives 0 capacity to a member who joined after the period end", async () => {
    const { app, inviteAndAccept } = await setupApp();
    try {
      const { id: rileyId } = await inviteAndAccept("Riley", "riley@example.com", 10);
      patchUserRaw(app.db, rileyId, { joinedAt: "2026-12-05T12:00:00.000Z" });

      const r = runReport(app.db, "team-utilization", RANGE);
      expect(r.rows.find((x) => x.label === "Riley Example")).toBeUndefined();
      expect(row(r, "Total").cells[col(r, "capacity")]).toBe("");

      const filtered = runReport(app.db, "team-utilization", { ...RANGE, teamMember: rileyId });
      expect(filtered.rows[0].label).toBe("No time logged in this period");
      expect(row(filtered, "Total").cells[col(filtered, "capacity")]).toBe("");
      expect(row(filtered, "Total").cells[col(filtered, "utilizationRate")]).toBe("—");
    } finally {
      app.close();
    }
  });

  it("prorates capacity to [joinedAt, deletedAt] when a member joined mid-period and left before period end", async () => {
    const { app, req, inviteAndAccept, log } = await setupApp();
    try {
      const { id: jordanId } = await inviteAndAccept("Jordan", "jordan@example.com", 10);
      await log(jordanId, "2026-11-12T12:00:00", 5, true);
      expect((await req("DELETE", `/api/team-members/${jordanId}`)).status).toBe(200);
      // Joined 2026-11-09, deleted 2026-11-22: 14 days = 2 weeks of capacity (20h).
      patchUserRaw(app.db, jordanId, {
        joinedAt: "2026-11-09T12:00:00.000Z",
        deletedAt: "2026-11-22T12:00:00.000Z",
      });

      const r = runReport(app.db, "team-utilization", RANGE);
      const jordan = row(r, "Jordan Example (deleted)");
      expect(jordan.cells[col(r, "capacity")]).toBe(20);
      expect(jordan.cells[col(r, "utilizationRate")]).toBe("25.00%");
    } finally {
      app.close();
    }
  });

  it("falls back cleanly to earliest time entry / createdAt for existing members without joinedAt", async () => {
    const { app, inviteAndAccept, log } = await setupApp();
    try {
      // Legacy member: no joinedAt and no createdAt, first logged time before RANGE.
      const { id: legacyId } = await inviteAndAccept("Casey", "casey@example.com", 10);
      patchUserRaw(app.db, legacyId, { joinedAt: undefined, createdAt: undefined });
      await log(legacyId, "2026-10-05T12:00:00", 2, true);
      await log(legacyId, "2026-11-12T12:00:00", 4, true);

      // Imported/back-dated member: no joinedAt, createdAt after RANGE, earliest time before RANGE.
      const { id: importedId } = await inviteAndAccept("Taylor", "taylor@example.com", 10);
      patchUserRaw(app.db, importedId, {
        joinedAt: undefined,
        createdAt: "2026-12-21T12:00:00.000Z",
      });
      await log(importedId, "2026-10-05T12:00:00", 2, true);
      await log(importedId, "2026-11-12T12:00:00", 4, true);

      // Member without joinedAt and no time logged yet: falls back to createdAt mid-period.
      const { id: newId } = await inviteAndAccept("Quinn", "quinn@example.com", 10);
      patchUserRaw(app.db, newId, {
        joinedAt: undefined,
        createdAt: "2026-11-16T12:00:00.000Z",
      });

      const nov = runReport(app.db, "team-utilization", RANGE);
      expect(row(nov, "Casey Example").cells[col(nov, "capacity")]).toBe(40);
      expect(row(nov, "Taylor Example").cells[col(nov, "capacity")]).toBe(40);
      expect(row(nov, "Quinn Example").cells[col(nov, "capacity")]).toBe(20);

      // Before Casey's and Taylor's earliest time entries, neither gets historical capacity.
      const sep = runReport(app.db, "team-utilization", { start: "2026-09-01", end: "2026-09-30" });
      expect(sep.rows.find((x) => x.label === "Casey Example")).toBeUndefined();
      expect(sep.rows.find((x) => x.label === "Taylor Example")).toBeUndefined();
      expect(sep.rows.find((x) => x.label === "Quinn Example")).toBeUndefined();
    } finally {
      app.close();
    }
  });
});

it("counts time with no billable flag as billable, as Time Entry Details does", async () => {
  const id = await invite("Kim", "kim@example.com");
  await logTime({ identitySourceId: id, duration: 3 * 3600, billable: true });
  t.db
    .update(timeEntries)
    .set({ billable: null })
    .where(eq(timeEntries.identitySourceId, id))
    .run();
  const r = runReport(t.db, "team-utilization", RANGE);
  expect(row(r, "Kim Example").cells[col(r, "billable")]).toBe(3);
});
