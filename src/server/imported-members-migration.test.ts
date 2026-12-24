/**
 * Migration 65 (src/db/imported-members.ts): people a FreshBooks import added before imports
 * marked them get no way in until someone invites them, and an imported Owner who never signed in
 * becomes an Admin. Members who joined, invites already emailed, and the business's real owner are
 * left as they are. Rows are shaped as the importer wrote them before. All data is fictional.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { markImportedMembers } from "../db/imported-members";
import { migrateDatabase } from "../db/migrations";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setup() {
  t = createTestApp();
  const app = t;
  expect(
    (await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
      .status,
  ).toBe(200);
  const owner = app.getCookie();
  const business = (
    app.sqlite.prepare("SELECT business_source_id AS id FROM business_settings").get() as {
      id: string;
    }
  ).id;
  const addUser = (id: string, email: string, raw: Record<string, unknown>) =>
    app.sqlite
      .prepare(
        "INSERT INTO users (source_id, first_name, last_name, email, setup_complete, raw_json) VALUES (?, ?, 'Example', ?, 1, ?)",
      )
      .run(id, email.split("@")[0], email, JSON.stringify(raw));
  const addMembership = (userId: string, role: string, raw: Record<string, unknown>) =>
    app.sqlite
      .prepare(
        "INSERT INTO memberships (user_source_id, business_source_id, role, active, raw_json) VALUES (?, ?, ?, 1, ?)",
      )
      .run(userId, business, role, JSON.stringify(raw));

  // The connected FreshBooks login, as importUser stored it: FreshBooks' role, no status.
  addUser("8800", "second@example.com", {
    response: { id: 8800, email: "second@example.com", business_memberships: [{ role: "owner" }] },
  });
  addMembership("8800", "owner", { id: 1, role: "owner", business: { id: 9001 } });
  // Team members as importTeamMember stored them.
  const teamMember = (uuid: string, email: string, extra: Record<string, unknown> = {}) => {
    const raw = {
      id: `fb-team-${uuid}`,
      sourceId: `fb-team-${uuid}`,
      email,
      role: "admin",
      status: "Invited",
      vis_state: 0,
      hasPassword: false,
      clientAccess: null,
      clientAccessPending: true,
      ...extra,
    };
    addUser(`fb-team-${uuid}`, email, raw);
    addMembership(`fb-team-${uuid}`, "admin", raw);
  };
  teamMember("max", "max@example.com");
  teamMember("joined", "joined@example.com", {
    status: "Active",
    hasPassword: true,
    lastLoginAt: "2026-01-01T00:00:00.000Z",
  });
  teamMember("emailed", "emailed@example.com");
  app.sqlite
    .prepare(
      `INSERT INTO sent_emails (source_id, entity_type, entity_source_id, to_email, subject, body, status, sent_at, raw_json)
       VALUES ('se-invite', 'team_invite', 'fb-team-emailed', 'emailed@example.com', 'Invite', 'Join', 'sent', '2026-01-01', '{}')`,
    )
    .run();

  const rerun = () => {
    app.sqlite.prepare("DELETE FROM schema_migrations WHERE id = 65").run();
    expect(migrateDatabase(app.sqlite)).toEqual(["65_imported_members_not_invited"]);
  };
  const resetWith = async (userSourceId: string) => {
    const { token } = await app.services.identity.createUserToken(userSourceId, "reset");
    app.setCookie("");
    return app.request("POST", "/api/auth/reset-password", {
      token,
      password: `pw-${crypto.randomUUID()}`,
    });
  };
  const member = async (email: string) => {
    app.setCookie(owner);
    const list = (await app.request("GET", "/api/team-members")).json.data as Array<{
      email: string;
      role: string;
      status: string;
      userSourceId: string;
    }>;
    return list.find((m) => m.email === email)!;
  };
  return { app, owner, rerun, resetWith, member };
}

describe("migration 65: imported members from before", () => {
  it("are not invited yet, and the imported Owner is an Admin", async () => {
    const { rerun, resetWith, member } = await setup();
    // Before: the imported Owner and the uninvited admin can set a password by reset.
    expect((await member("second@example.com")).role).toBe("owner");
    rerun();
    expect(await member("second@example.com")).toMatchObject({ role: "admin" });
    expect((await resetWith("8800")).status).toBe(400);
    expect((await resetWith("fb-team-max")).status).toBe(400);
    // Someone who joined, or was emailed an invite, is left as they are.
    expect(await member("joined@example.com")).toMatchObject({ role: "admin", status: "Active" });
    expect((await resetWith("fb-team-emailed")).status).toBe(200);
    // The real owner too.
    const owner = await member(TEST_OWNER.email);
    expect(owner.role).toBe("owner");
    expect((await resetWith(owner.userSourceId)).status).toBe(200);
  });

  it("changes nothing in a business without an owner who has signed in", async () => {
    const { app, member } = await setup();
    const before = app.sqlite.prepare("SELECT source_id, raw_json FROM users ORDER BY source_id");
    app.sqlite
      .prepare(
        "UPDATE users SET raw_json = json_remove(json_set(raw_json, '$.hasPassword', json('false')), '$.lastLoginAt') WHERE lower(email) = ?",
      )
      .run(TEST_OWNER.email);
    const rows = before.all();
    markImportedMembers(app.sqlite);
    expect(before.all()).toEqual(rows);
    expect((await member("second@example.com")).role).toBe("owner");
  });
});
