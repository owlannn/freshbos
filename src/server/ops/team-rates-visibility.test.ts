/**
 * Team members' rates (#935): FreshBooks' Managers "can't view team members' billable rates". Only
 * members who edit the team (owners, admins, or anyone given Edit Team Roles & Permissions) see
 * other members' billable and cost rates; everyone else sees their own billable rate only.
 * Fictional data only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type App = ReturnType<typeof createTestApp>;
let t: App;
let ownerCookie = "";
const ids: Record<string, string> = {};
const cookies: Record<string, string> = {};

const call = (cookie: string, method: string, path: string, body?: unknown) => {
  t.setCookie(cookie);
  return t.request(method, path, body);
};

async function addMember(name: string, role: string, billableRate: number, costRate: number) {
  const invite = await call(ownerCookie, "POST", "/api/team-members", {
    firstName: name,
    lastName: "Example",
    email: `${name.toLowerCase()}@example.com`,
    role,
    billableRate,
    costRate,
  });
  expect(invite.status, JSON.stringify(invite.json)).toBe(201);
  ids[name] = invite.json.data.userSourceId;
  const token = new URL(invite.json.inviteUrl).searchParams.get("reset");
  t.setCookie("");
  const set = await t.request("POST", "/api/auth/reset-password", {
    token,
    password: `pw-${name.toLowerCase()}-example-1`,
  });
  expect(set.status, JSON.stringify(set.json)).toBe(200);
  cookies[name] = t.getCookie();
}

beforeAll(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  ownerCookie = t.getCookie();
  await addMember("Morgan", "manager", 120, 70);
  await addMember("Sam", "employee", 90, 45);
  await addMember("Alex", "admin", 150, 80);
});

afterAll(() => t?.close());

type Row = Record<string, unknown>;
const rowOf = (rows: Row[], name: string) => rows.find((m) => m.userSourceId === ids[name])!;

describe("team members' rates (#935)", () => {
  it("doesn't show a manager other members' billable or cost rates", async () => {
    const res = await call(cookies.Morgan, "GET", "/api/team-members");
    expect(res.status).toBe(200);
    const rows = res.json.data as Row[];
    for (const name of ["Sam", "Alex"]) {
      const row = rowOf(rows, name);
      expect(row).not.toHaveProperty("billableRate");
      expect(row).not.toHaveProperty("costRate");
    }
    // Their own billable rate is theirs to see; cost rates stay with owners and admins.
    const own = rowOf(rows, "Morgan");
    expect(own.billableRate).toBe(120);
    expect(own).not.toHaveProperty("costRate");
  });

  it("doesn't show a manager another member's rates one at a time either", async () => {
    const other = await call(cookies.Morgan, "GET", `/api/team-members/${ids.Sam}`);
    expect(other.status).toBe(200);
    expect(other.json.data).not.toHaveProperty("billableRate");
    expect(other.json.data).not.toHaveProperty("costRate");
    const own = await call(cookies.Morgan, "GET", `/api/team-members/${ids.Morgan}`);
    expect(own.json.data.billableRate).toBe(120);
  });

  it("still shows owners and admins every member's rates", async () => {
    for (const cookie of [ownerCookie, cookies.Alex]) {
      const rows = (await call(cookie, "GET", "/api/team-members")).json.data as Row[];
      expect(rowOf(rows, "Sam")).toMatchObject({ billableRate: 90, costRate: 45 });
      expect(rowOf(rows, "Morgan")).toMatchObject({ billableRate: 120, costRate: 70 });
    }
  });

  it("shows a manager given Edit Team Roles & Permissions the rates", async () => {
    const granted = await call(ownerCookie, "PUT", `/api/team-members/${ids.Morgan}/permissions`, {
      customPermissions: { capabilities: { canEditTeamRoles: true } },
    });
    expect(granted.status, JSON.stringify(granted.json)).toBe(200);
    const rows = (await call(cookies.Morgan, "GET", "/api/team-members")).json.data as Row[];
    expect(rowOf(rows, "Sam")).toMatchObject({ billableRate: 90, costRate: 45 });
    await call(ownerCookie, "PUT", `/api/team-members/${ids.Morgan}/permissions`, {
      resetToDefault: true,
    });
  });

  it("keeps project team rates to owners and admins", async () => {
    const project = await call(ownerCookie, "POST", "/api/resources/projects", {
      title: "Website",
      billingMethod: "team_member_rate",
    });
    expect(project.status, JSON.stringify(project.json)).toBe(201);
    const id = project.json.data.sourceId;
    expect((await call(cookies.Morgan, "GET", `/api/projects/${id}/team-rates`)).status).toBe(403);
    expect((await call(cookies.Alex, "GET", `/api/projects/${id}/team-rates`)).status).toBe(200);
  });
});
