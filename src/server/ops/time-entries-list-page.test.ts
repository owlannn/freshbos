/** GET /api/time-entries/list: Time Tracking's entries filtered, sorted and paged on the server. */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

describe("Time entries list on the server", () => {
  it("pages and filters the All list, reads a calendar's days, and finds the latest day", async () => {
    t = createTestApp();
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const app = t;
    const client = (
      await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data;
    const project = (
      await app.request("POST", "/api/resources/projects", {
        title: "Website",
        clientSourceId: client.sourceId,
      })
    ).json.data;
    for (let i = 0; i < 9; i += 1)
      await app.request("POST", "/api/resources/timeEntries", {
        clientSourceId: client.sourceId,
        projectSourceId: i % 3 ? project.sourceId : undefined,
        note: i === 4 ? "Kickoff call" : `Work ${i}`,
        duration: 1800 * (i + 1),
        billable: i !== 8,
        isLogged: true,
        startedAt: `2025-0${(i % 3) + 4}-1${i}T10:00:00`,
      });

    const list = async (qs: string) =>
      (await app.request("GET", `/api/time-entries/list?${qs}`)).json.data;
    const page = await list("limit=4");
    expect(page.total).toBe(9);
    expect(page.rows).toHaveLength(4);
    expect(page.latestDate).toBe("2025-06-18");
    expect(page.hasEntries).toBe(true);
    expect((await list("q=kickoff")).total).toBe(1);
    expect((await list(`project=${project.sourceId}`)).total).toBe(6);
    expect((await list("status=Non-Billable")).total).toBe(1);
    expect((await list("latestBefore=2025-06-01&limit=1")).latestBefore).toBe("2025-05-17");
    const byDuration = await list("sort=durationStatus&dir=asc&limit=2");
    expect(byDuration.rows.map((r: { duration: number }) => r.duration)).toEqual([1800, 3600]);
    const april = await list("window=1&from=2025-04-01&to=2025-04-30");
    expect(april.rows).toHaveLength(3);
    expect(april.rows[0]).toMatchObject({ clientName: "Acme Inc." });
    const all = await list("all=1");
    expect(all.rows).toHaveLength(9);
    const noProject = all.rows.find((r: { projectSourceId: string | null }) => !r.projectSourceId);
    expect(noProject).toMatchObject({ projectName: "No project", serviceName: "No service" });

    // Date range filters and unbilledSeconds across the full match (not just the current page).
    // Entries 0..7 are billable (durations 1800 * (1..8) = 64800s); entry 8 is non-billable (16200s).
    expect(page.unbilledSeconds).toBe(64800);
    expect(all.unbilledSeconds).toBe(64800);
    const aprilList = await list("from=2025-04-01&to=2025-04-30&limit=2");
    expect(aprilList.total).toBe(3);
    expect(aprilList.rows).toHaveLength(2);
    // April has i=0 (1800), i=3 (7200), i=6 (12600) => 21600s unbilled.
    expect(aprilList.unbilledSeconds).toBe(21600);
    expect((await list("from=2025-05-01&q=kickoff")).unbilledSeconds).toBe(9000);
    expect((await list("status=Non-Billable")).unbilledSeconds).toBe(0);
    // Billed time is excluded from unbilledSeconds.
    const firstId = all.rows[all.rows.length - 1].sourceId;
    await app.request("POST", `/api/resources/timeEntries/${firstId}/actions/mark_billed`, {});
    expect((await list("limit=1")).unbilledSeconds).toBe(64800 - 1800);
  });

  it("gives a billed entry its invoice's number, which isn't the invoice's id", async () => {
    t = createTestApp();
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const app = t;
    const post = async (path: string, body: unknown) =>
      (await app.request("POST", `/api/resources/${path}`, body)).json.data;
    const client = await post("clients", { organization: "Acme Inc." });
    const log = (note: string) =>
      post("timeEntries", {
        clientSourceId: client.sourceId,
        note,
        duration: 3600,
        startedAt: "2025-04-10T10:00:00",
      });
    const billed = await log("Billed");
    await log("Unbilled");
    const invoice = await post(`timeEntries/${billed.sourceId}/actions/generate_invoice`, {
      rate: 100,
    });
    expect(invoice.invoiceNumber).not.toBe(invoice.sourceId);
    const { rows } = (await app.request("GET", "/api/time-entries/list?limit=30")).json.data;
    const numbers = rows.map((r: Record<string, unknown>) => [r.note, r.invoiceNumber]);
    expect(Object.fromEntries(numbers)).toEqual({
      Billed: invoice.invoiceNumber,
      Unbilled: null,
    });
  });

  it("hides invoice numbers from a team member who can't view invoices", async () => {
    t = createTestApp();
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const app = t;
    const ownerCookie = app.getCookie();
    const post = async (path: string, body: unknown) =>
      (await app.request("POST", `/api/resources/${path}`, body)).json.data;
    const client = await post("clients", { organization: "Acme Inc." });
    const project = await post("projects", {
      title: "Client Project",
      clientSourceId: client.sourceId,
    });
    const invite = await app.request("POST", "/api/team-members", {
      firstName: "Casey",
      email: "casey@example.com",
      role: "employee",
      assignedProjectIds: [project.sourceId],
    });
    expect(invite.status).toBe(201);
    const token = new URL(invite.json.inviteUrl).searchParams.get("reset");
    app.setCookie("");
    expect(
      (
        await app.request("POST", "/api/auth/reset-password", {
          token,
          password: `pw-${crypto.randomUUID()}`,
        })
      ).status,
    ).toBe(200);
    const employeeCookie = app.getCookie();
    const entry = await post("timeEntries", {
      projectSourceId: project.sourceId,
      note: "Employee work",
      duration: 3600,
      startedAt: "2025-04-10T10:00:00",
    });
    expect(entry?.sourceId).toBeTruthy();

    app.setCookie(ownerCookie);
    const invoice = await post(`timeEntries/${entry.sourceId}/actions/generate_invoice`, {
      rate: 100,
    });
    expect(invoice.invoiceNumber).not.toBe(invoice.sourceId);
    const ownerRows = (await app.request("GET", "/api/time-entries/list?limit=30")).json.data.rows;
    expect(ownerRows[0]).toMatchObject({
      sourceId: entry.sourceId,
      invoiceNumber: invoice.invoiceNumber,
    });

    app.setCookie(employeeCookie);
    const employeeRows = (await app.request("GET", "/api/time-entries/list?limit=30")).json.data
      .rows;
    expect(employeeRows).toHaveLength(1);
    expect(employeeRows[0]).toMatchObject({
      sourceId: entry.sourceId,
      invoiceNumber: null,
    });
    const windowRows = (
      await app.request("GET", "/api/time-entries/list?window=1&from=2025-04-01&to=2025-04-30")
    ).json.data.rows;
    expect(windowRows).toHaveLength(1);
    expect(windowRows[0]).toMatchObject({
      sourceId: entry.sourceId,
      invoiceNumber: null,
    });
  });
});
