/** Server-synced timer (`GET`, `PUT`, `DELETE /api/timer`, #695). */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let apps: Array<ReturnType<typeof createTestApp>> = [];
function makeApp(...args: Parameters<typeof createTestApp>) {
  const a = createTestApp(...args);
  apps.push(a);
  return a;
}

afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
});

async function inviteAndLogin(
  app: ReturnType<typeof createTestApp>,
  ownerCookie: string,
  member: {
    firstName: string;
    email: string;
    role: string;
    assignedProjectIds?: string[];
  },
) {
  app.setCookie(ownerCookie);
  const invite = await app.request("POST", "/api/team-members", member);
  expect(invite.status).toBe(201);
  const token = new URL(invite.json.inviteUrl).searchParams.get("reset");
  app.setCookie("");
  const reset = await app.request("POST", "/api/auth/reset-password", {
    token,
    password: `pw-${crypto.randomUUID()}`,
  });
  expect(reset.status).toBe(200);
  const cookie = app.getCookie();
  app.setCookie(ownerCookie);
  return cookie;
}

describe("Server-synced timer (/api/timer, #695)", () => {
  it("persists start, pause, resume, metadata edits, and clear in time_entries across sessions", async () => {
    const app = makeApp();
    await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });

    const client = (
      await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data;
    const project = (
      await app.request("POST", "/api/resources/projects", {
        title: "Website Redesign",
        clientSourceId: client.sourceId,
        projectType: "hourly_rate",
      })
    ).json.data;
    const service = (await app.request("POST", "/api/resources/services", { name: "Design" })).json
      .data;

    // Empty initially.
    const empty = await app.request("GET", "/api/timer");
    expect(empty.status).toBe(200);
    expect(empty.json.data).toBeNull();
    expect(typeof empty.json.serverNowMs).toBe("number");

    // Start a running timer.
    const startedAtMs = Date.now() - 15_000;
    const started = await app.request("PUT", "/api/timer", {
      running: true,
      elapsedSec: 0,
      startedAtMs,
      clientSourceId: client.sourceId,
      projectSourceId: project.sourceId,
      serviceSourceId: service.sourceId,
      note: "Homepage hero",
      billable: true,
      billableByHand: false,
      applyToRetainer: true,
      resumeEntryId: null,
      resumeLabel: "",
      resumedAs: null,
    });
    expect(started.status).toBe(200);
    expect(started.json.data).toMatchObject({
      running: true,
      elapsedSec: 0,
      clientSourceId: client.sourceId,
      projectSourceId: project.sourceId,
      serviceSourceId: service.sourceId,
      note: "Homepage hero",
      billable: true,
    });
    const firstUpdatedAt = started.json.data.updatedAtMs;

    // Persisted in time_entries with active_timer = 1, is_logged = 0, duration = 0.
    const activeRows = app.sqlite
      .prepare(
        "SELECT source_id, active_timer, is_logged, duration FROM time_entries WHERE active_timer = 1",
      )
      .all() as Array<{
      source_id: string;
      active_timer: number;
      is_logged: number;
      duration: number;
    }>;
    expect(activeRows).toHaveLength(1);
    expect(activeRows[0]).toMatchObject({ active_timer: 1, is_logged: 0, duration: 0 });

    // A second login session for the same user (another browser/device) sees the exact same timer.
    const ownerCookie1 = app.getCookie();
    app.setCookie("");
    const login2 = await app.request("POST", "/api/auth/login", {
      email: TEST_OWNER.email,
      password: TEST_OWNER.password,
    });
    expect(login2.status).toBe(200);
    const fromDevice2 = await app.request("GET", "/api/timer");
    expect(fromDevice2.status).toBe(200);
    expect(fromDevice2.json.data).toMatchObject({
      running: true,
      elapsedSec: 0,
      clientSourceId: client.sourceId,
      projectSourceId: project.sourceId,
      serviceSourceId: service.sourceId,
      note: "Homepage hero",
      billable: true,
      updatedAtMs: firstUpdatedAt,
    });

    // Pause and update note on device 1: upserts the same row, monotonic updatedAtMs.
    app.setCookie(ownerCookie1);
    const paused = await app.request("PUT", "/api/timer", {
      running: false,
      elapsedSec: 125,
      startedAtMs: null,
      clientSourceId: client.sourceId,
      projectSourceId: project.sourceId,
      serviceSourceId: service.sourceId,
      note: "Homepage hero + nav",
      billable: false,
      billableByHand: true,
      applyToRetainer: false,
      resumeEntryId: null,
      resumeLabel: "",
      resumedAs: null,
    });
    expect(paused.status).toBe(200);
    expect(paused.json.data).toMatchObject({
      running: false,
      elapsedSec: 125,
      startedAtMs: null,
      note: "Homepage hero + nav",
      billable: false,
      billableByHand: true,
      applyToRetainer: false,
    });
    expect(paused.json.data.updatedAtMs).toBeGreaterThan(firstUpdatedAt);
    expect(
      app.sqlite.prepare("SELECT count(*) AS n FROM time_entries WHERE active_timer = 1").get(),
    ).toEqual({ n: 1 });

    // A clear meant for an earlier timer leaves this one alone.
    const { updatedAtMs } = (await app.request("GET", "/api/timer")).json.data;
    await app.request("DELETE", `/api/timer?updatedAtMs=${updatedAtMs - 1}`);
    expect((await app.request("GET", "/api/timer")).json.data.updatedAtMs).toBe(updatedAtMs);

    // Discard via DELETE /api/timer removes the scratch row.
    const cleared = await app.request("DELETE", "/api/timer");
    expect(cleared.status).toBe(200);
    expect(cleared.json.data).toBeNull();
    expect((await app.request("GET", "/api/timer")).json.data).toBeNull();
    expect(app.sqlite.prepare("SELECT count(*) AS n FROM time_entries").get()).toEqual({ n: 0 });
  });

  it("excludes an active timer from lists, unbilled totals, project totals, and invoices until logged", async () => {
    const app = makeApp();
    await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });

    const client = (
      await app.request("POST", "/api/resources/clients", { organization: "Northwind Co." })
    ).json.data;
    const project = (
      await app.request("POST", "/api/resources/projects", {
        title: "Brand Refresh",
        clientSourceId: client.sourceId,
        projectType: "hourly_rate",
        rate: "120",
      })
    ).json.data;

    await app.request("PUT", "/api/timer", {
      running: true,
      elapsedSec: 900,
      startedAtMs: Date.now() - 30_000,
      clientSourceId: client.sourceId,
      projectSourceId: project.sourceId,
      serviceSourceId: "",
      note: "In progress work",
      billable: true,
      billableByHand: false,
      applyToRetainer: true,
      resumeEntryId: null,
      resumeLabel: "",
      resumedAs: null,
    });

    // Not in /api/time-entries/list (neither paged nor window).
    const list = (await app.request("GET", "/api/time-entries/list?limit=30")).json.data;
    expect(list.rows).toHaveLength(0);
    expect(list.hasEntries).toBe(false);
    expect(list.unbilledSeconds).toBe(0);

    // Not in unbilled dashboard totals or project entry counts.
    const unbilled = (await app.request("GET", "/api/dashboard/unbilled-time")).json;
    expect(unbilled.totalSeconds ?? unbilled.data?.totalSeconds ?? 0).toBe(0);
    const projAfterTimer = (await app.request("GET", `/api/resources/projects/${project.sourceId}`))
      .json.data;
    expect(projAfterTimer.loggedDuration ?? 0).toBe(0);
    expect(projAfterTimer.entryCount ?? 0).toBe(0);

    // Logging time in whole minutes + clearing the timer makes it appear cleanly.
    const logged = await app.request("POST", "/api/resources/timeEntries", {
      clientSourceId: client.sourceId,
      projectSourceId: project.sourceId,
      duration: 930, // 15:30 rounds to 16:00 (960s)
      billable: true,
      isLogged: true,
      note: "In progress work",
      startedAt: "2026-04-10T10:00:00",
    });
    expect(logged.status).toBe(201);
    expect(logged.json.data.duration).toBe(960);
    await app.request("DELETE", "/api/timer");

    const listAfter = (await app.request("GET", "/api/time-entries/list?limit=30")).json.data;
    expect(listAfter.rows).toHaveLength(1);
    expect(listAfter.rows[0].duration).toBe(960);
    expect(listAfter.unbilledSeconds).toBe(960);
  });

  it("isolates active timers per team member and enforces role permissions", async () => {
    const app = makeApp();
    await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const ownerCookie = app.getCookie();

    const client = (
      await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data;
    const assignedProject = (
      await app.request("POST", "/api/resources/projects", {
        title: "Assigned Project",
        clientSourceId: client.sourceId,
      })
    ).json.data;
    const hiddenProject = (
      await app.request("POST", "/api/resources/projects", {
        title: "Secret Project",
        clientSourceId: client.sourceId,
      })
    ).json.data;

    const employeeCookie = await inviteAndLogin(app, ownerCookie, {
      firstName: "Casey",
      email: "casey@example.com",
      role: "employee",
      assignedProjectIds: [assignedProject.sourceId],
    });
    const accountantCookie = await inviteAndLogin(app, ownerCookie, {
      firstName: "Robin",
      email: "robin@example.com",
      role: "accountant",
    });

    // Owner starts a timer.
    app.setCookie(ownerCookie);
    expect(
      (
        await app.request("PUT", "/api/timer", {
          running: true,
          elapsedSec: 60,
          startedAtMs: Date.now() - 5000,
          note: "Owner task",
          billable: false,
        })
      ).status,
    ).toBe(200);

    // Employee does NOT see owner's timer.
    app.setCookie(employeeCookie);
    expect((await app.request("GET", "/api/timer")).json.data).toBeNull();

    // Employee cannot attach a project they aren't assigned to.
    expect(
      (
        await app.request("PUT", "/api/timer", {
          running: true,
          elapsedSec: 0,
          startedAtMs: Date.now(),
          projectSourceId: hiddenProject.sourceId,
          note: "Forbidden project",
          billable: true,
        })
      ).status,
    ).toBe(404);

    // Employee can start, read, and clear their own timer (even without canDeleteRecords).
    expect(
      (
        await app.request("PUT", "/api/timer", {
          running: true,
          elapsedSec: 120,
          startedAtMs: Date.now() - 2000,
          projectSourceId: assignedProject.sourceId,
          note: "Employee task",
          billable: true,
        })
      ).status,
    ).toBe(200);
    expect((await app.request("GET", "/api/timer")).json.data).toMatchObject({
      note: "Employee task",
      projectSourceId: assignedProject.sourceId,
      elapsedSec: 120,
    });

    // Owner still only sees owner's timer.
    app.setCookie(ownerCookie);
    expect((await app.request("GET", "/api/timer")).json.data).toMatchObject({
      note: "Owner task",
      elapsedSec: 60,
    });

    // Employee clearing their timer does not touch owner's timer.
    app.setCookie(employeeCookie);
    expect((await app.request("DELETE", "/api/timer")).status).toBe(200);
    expect((await app.request("GET", "/api/timer")).json.data).toBeNull();

    app.setCookie(ownerCookie);
    expect((await app.request("GET", "/api/timer")).json.data).toMatchObject({
      note: "Owner task",
    });

    // Accountant (no timeTracking module) is denied.
    app.setCookie(accountantCookie);
    expect((await app.request("GET", "/api/timer")).status).toBe(403);
    expect(
      (
        await app.request("PUT", "/api/timer", {
          running: true,
          elapsedSec: 0,
          startedAtMs: Date.now(),
        })
      ).status,
    ).toBe(403);
    expect((await app.request("DELETE", "/api/timer")).status).toBe(403);
  });

  it("interoperates with start_timer and stop_timer actions in whole minutes", async () => {
    const app = makeApp();
    await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });

    // 1. start_timer("new") is visible on GET /api/timer.
    const started = await app.request(
      "POST",
      "/api/resources/timeEntries/new/actions/start_timer",
      {
        note: "Started via MCP",
        billable: false,
      },
    );
    expect(started.status).toBe(200);
    const fromGet = (await app.request("GET", "/api/timer")).json.data;
    expect(fromGet).toMatchObject({
      running: true,
      elapsedSec: 0,
      note: "Started via MCP",
      billable: false,
    });

    // 2. stop_timer("new") logs it and clears GET /api/timer.
    const stopped = await app.request("POST", "/api/resources/timeEntries/new/actions/stop_timer", {
      duration: 95, // rounds to 120s (2 min)
    });
    expect(stopped.status).toBe(200);
    expect(stopped.json.data.duration).toBe(120);
    expect((await app.request("GET", "/api/timer")).json.data).toBeNull();

    // 3. Timer saved via PUT /api/timer can be stopped via stop_timer("new") using its elapsedSec.
    await app.request("PUT", "/api/timer", {
      running: false,
      elapsedSec: 185, // 3m05s -> 180s (3m)
      startedAtMs: null,
      note: "Paused in UI, stopped via MCP",
      billable: false,
    });
    const stoppedUi = await app.request(
      "POST",
      "/api/resources/timeEntries/new/actions/stop_timer",
      {},
    );
    expect(stoppedUi.status).toBe(200);
    expect(stoppedUi.json.data).toMatchObject({
      duration: 180,
      isLogged: true,
      activeTimer: false,
      note: "Paused in UI, stopped via MCP",
    });
    expect((await app.request("GET", "/api/timer")).json.data).toBeNull();

    // 4. DELETE /api/timer on an existing entry resumed via start_timer keeps the logged entry intact.
    const loggedEntry = (
      await app.request("POST", "/api/resources/timeEntries", {
        duration: 3600,
        billable: false,
        isLogged: true,
        note: "Existing logged entry",
        startedAt: "2026-04-10T10:00:00",
      })
    ).json.data;
    await app.request(
      "POST",
      `/api/resources/timeEntries/${loggedEntry.sourceId}/actions/start_timer`,
      {},
    );
    expect((await app.request("GET", "/api/timer")).json.data).toMatchObject({
      running: true,
      elapsedSec: 3600,
      resumeEntryId: loggedEntry.sourceId,
    });
    await app.request("DELETE", "/api/timer");
    const stillThere = (
      await app.request("GET", `/api/resources/timeEntries/${loggedEntry.sourceId}`)
    ).json.data;
    expect(stillThere).toMatchObject({
      sourceId: loggedEntry.sourceId,
      duration: 3600,
      isLogged: true,
      activeTimer: false,
    });
  });

  it("isolates active timers per business", async () => {
    const appA = makeApp();
    await appA.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });

    const createdBiz = await appA.request("POST", "/api/businesses", {
      name: "Second Studio",
      currency: "USD",
      country: "US",
      timezone: "UTC",
    });
    expect(createdBiz.status).toBe(201);
    const bizBId = createdBiz.json.businessId as string;

    // Start a timer in business A.
    await appA.request("PUT", "/api/timer", {
      running: true,
      elapsedSec: 60,
      startedAtMs: Date.now() - 1000,
      note: "Business A timer",
      billable: false,
    });

    // Business B has no active timer.
    const inB = await appA.request("GET", "/api/timer", undefined, {
      "X-BosBooks-Business": bizBId,
    });
    expect(inB.status).toBe(200);
    expect(inB.json.data).toBeNull();

    // Business A still has its timer.
    expect((await appA.request("GET", "/api/timer")).json.data).toMatchObject({
      note: "Business A timer",
    });
  });
});
