/**
 * The people a FreshBooks import adds get no more than an invite would give them, and no way in
 * until someone invites them:
 * - The connected FreshBooks login is never an Owner here (whatever FreshBooks calls it), and a
 *   re-import doesn't undo a role or status changed here.
 * - Imported team members can't sign in through a password reset before they are invited; once
 *   invited, they accept as any invite, and get the Client Access it gives.
 * - An admin limited by the owner imports no one above their own access: modules, permissions
 *   and clients are capped as their invites are, and without Invite Team Members they add nobody.
 * Against the fake FreshBooks API (fake-freshbooks.ts). All data is fictional.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { createFakeFreshBooks } from "./fake-freshbooks";
import { runImportStep } from "./import-job";
import type { ImportJobView } from "./import-job";

const CLIENT_ID = "fb-client-id-team";
const CLIENT_SECRET = "fb-client-secret-team";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

type Member = {
  sourceId: string;
  userSourceId: string;
  email: string;
  role: string;
  status: string;
  permissions: { modules: Record<string, boolean>; capabilities: Record<string, boolean> };
};

async function setup() {
  const fb = createFakeFreshBooks({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    perPage: 50,
  });
  // The connected login is someone else's FreshBooks account (an Owner there), and the FreshBooks
  // team lists an admin besides Pat (employee) and Lee (archived manager).
  const me = fb.data.usersMe.response as Record<string, unknown>;
  me.email = "second@example.com";
  me.first_name = "Sam";
  me.id = 8800;
  me.identity_id = 8800;
  const fbTeam = fb.data.teamMembers as Array<Record<string, unknown>>;
  fbTeam[0]!.email = "second@example.com";
  fbTeam[0]!.identity_id = 8800;
  fbTeam.push({
    ...fbTeam[1]!,
    uuid: "tm-uuid-max",
    id: "tm-uuid-max",
    first_name: "Max",
    email: "max@example.com",
    business_role_name: "business_admin",
    identity_id: 6161,
  });
  t = createTestApp(
    { production: true, vars: { SETTINGS_ENCRYPTION_KEY: "test-encryption-key-0123456789abcdef" } },
    { fetch: fb.fetch, scheduleAlarm: () => {} },
  );
  const app = t;
  expect(
    (await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
      .status,
  ).toBe(200);
  const owner = app.getCookie();
  const as = (cookie: string, method: string, path: string, body?: unknown) => {
    app.setCookie(cookie);
    return app.request(method, path, body);
  };
  const accept = async (inviteUrl: string) => {
    app.setCookie("");
    const res = await app.request("POST", "/api/auth/reset-password", {
      token: new URL(inviteUrl).searchParams.get("reset"),
      password: `pw-${crypto.randomUUID()}`,
    });
    return { status: res.status, cookie: app.getCookie() };
  };
  const clock = { now: Date.now() };
  const drive = async () => {
    for (let i = 0; i < 2000; i += 1) {
      const { nextRunAt } = await runImportStep({
        sqlite: app.sqlite,
        storage: app.storage,
        fetch: fb.fetch,
        now: () => clock.now,
        db: app.db,
      });
      if (nextRunAt === null) return;
      clock.now = Math.max(clock.now, nextRunAt);
    }
    throw new Error("the import did not stop");
  };
  /** Connects FreshBooks and runs a whole import as `cookie`. */
  const runImport = async (cookie: string, mode: "merge" | "refresh" = "merge") => {
    const connect = await as(cookie, "POST", "/api/import/freshbooks/connect", {
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    });
    expect(connect.status, JSON.stringify(connect.json)).toBe(200);
    const state = new URL(connect.json.authorizeUrl).searchParams.get("state")!;
    fb.state.codes.add("good-code");
    await as(
      cookie,
      "GET",
      `/api/import/freshbooks/callback?code=good-code&state=${encodeURIComponent(state)}`,
    );
    const started = await as(cookie, "POST", "/api/import/freshbooks/start", { mode });
    expect(started.status, JSON.stringify(started.json)).toBe(202);
    await drive();
    const job = (await as(cookie, "GET", "/api/import/freshbooks")).json.job as ImportJobView;
    expect(job.status).toBe("completed");
  };
  const team = async () => (await as(owner, "GET", "/api/team-members")).json.data as Member[];
  const member = async (email: string) => (await team()).filter((m) => m.email === email);
  /** A password reset link for `userSourceId`, as "Forgot password?" would email it. */
  const resetWith = async (userSourceId: string) => {
    const { token } = await app.services.identity.createUserToken(userSourceId, "reset");
    app.setCookie("");
    return app.request("POST", "/api/auth/reset-password", {
      token,
      password: `pw-${crypto.randomUUID()}`,
    });
  };
  return { app, fb, owner, as, accept, runImport, team, member, resetWith };
}

describe("people the FreshBooks import adds", () => {
  it("the connected FreshBooks login is never an Owner here, and can't sign in uninvited", async () => {
    const { owner, runImport, member, resetWith } = await setup();
    await runImport(owner);
    const [login] = await member("second@example.com");
    expect(login).toMatchObject({ role: "admin", status: "Invited" });
    expect((await resetWith(login!.userSourceId)).status).toBe(400);
  });

  it("a re-import leaves the roles set here alone", async () => {
    const { owner, as, runImport, member } = await setup();
    await runImport(owner);
    const [login] = await member("second@example.com");
    const demoted = await as(owner, "PUT", `/api/team-members/${login!.sourceId}`, {
      role: "employee",
    });
    expect(demoted.status, JSON.stringify(demoted.json)).toBe(200);
    await runImport(owner, "refresh");
    expect((await member("second@example.com"))[0]).toMatchObject({ role: "employee" });
  });

  it("imported team members get no reset link before an invite, and join once invited", async () => {
    const { owner, as, accept, runImport, member, resetWith } = await setup();
    await runImport(owner);
    const [max] = await member("max@example.com");
    expect(max).toMatchObject({ role: "admin", status: "Invited" });
    expect((await resetWith(max!.userSourceId)).status).toBe(400);
    const [pat] = await member("pat@example.com");
    expect((await resetWith(pat!.userSourceId)).status).toBe(400);
    // Invited from Team Members, they accept as usual.
    const invited = await as(owner, "POST", `/api/team-members/${pat!.sourceId}/invite`, {});
    expect(invited.status, JSON.stringify(invited.json)).toBe(200);
    expect((await accept(invited.json.inviteUrl)).status).toBe(200);
    expect((await member("pat@example.com"))[0]).toMatchObject({ status: "Active" });
    // Joining stays joined after a re-import.
    await runImport(owner, "refresh");
    expect((await member("pat@example.com"))[0]).toMatchObject({ status: "Active" });
  });

  it("a limited admin's import adds no one beyond their own access", async () => {
    const { app, owner, as, accept, runImport, member } = await setup();
    const c1 = (
      await as(owner, "POST", "/api/resources/clients", { organization: "Example Customer" })
    ).json.data.sourceId as string;
    const ada = await as(owner, "POST", "/api/team-members", {
      firstName: "Ada",
      email: "ada@example.com",
      role: "admin",
      clientAccess: { mode: "specific", clientIds: [c1] },
      customPermissions: { modules: { banking: false } },
    });
    expect(ada.status).toBe(201);
    const adaCookie = (await accept(ada.json.inviteUrl)).cookie;
    await runImport(adaCookie);

    for (const email of ["second@example.com", "max@example.com"]) {
      const [m] = await member(email);
      expect(m, email).toMatchObject({ role: "admin", status: "Invited" });
      expect(m!.permissions.modules.banking, email).toBe(false);
    }
    // Invited and accepted: within Ada's clients.
    const [max] = await member("max@example.com");
    const invited = await as(adaCookie, "POST", `/api/team-members/${max!.sourceId}/invite`, {});
    expect(invited.status, JSON.stringify(invited.json)).toBe(200);
    const joined = await accept(invited.json.inviteUrl);
    expect(joined.status).toBe(200);
    app.setCookie(joined.cookie);
    const seen = (await app.request("GET", "/api/resources/clients")).json.data as Array<{
      sourceId: string;
    }>;
    expect(seen.map((c) => c.sourceId)).toEqual([c1]);
  });

  it("an admin without Invite Team Members imports no team members", async () => {
    const { owner, as, accept, runImport, team } = await setup();
    const ada = await as(owner, "POST", "/api/team-members", {
      firstName: "Ada",
      email: "ada@example.com",
      role: "admin",
      customPermissions: { capabilities: { canInviteTeamMembers: false } },
    });
    const adaCookie = (await accept(ada.json.inviteUrl)).cookie;
    await runImport(adaCookie);
    const emails = (await team()).map((m) => m.email).sort();
    expect(emails).toEqual(["ada@example.com", TEST_OWNER.email].sort());
  });
});
