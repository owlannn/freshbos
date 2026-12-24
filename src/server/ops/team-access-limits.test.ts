/**
 * Nobody gets more than the owner gave them through the team pages or a read-only credential:
 * - A username can't be someone else's id, and a team change always lands on the member it was
 *   checked against.
 * - A pending invite set to Active stays a pending invite, so accepting it still applies the
 *   inviter's Client Access; an invite link works only while the invite is pending.
 * - Restoring a deleted member, moving a member to a new address, or sending them a reset link
 *   needs everything that member has (role, permissions, clients).
 * - A read-only token or app, or read-only Invoices access, never gets a client's share link.
 * All data is fictional.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { updateTeamMemberRecord } from "../services/auth-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type App = ReturnType<typeof createTestApp>;
let t: App;
let owner = "";
let ada = "";
let c1 = "";
let c2 = "";

type Member = {
  sourceId: string;
  userSourceId: string;
  email: string;
  status: string;
  username: string;
  permissions: { modules: Record<string, boolean> };
};

const call = (cookie: string, method: string, path: string, body?: unknown) => {
  t.setCookie(cookie);
  return t.request(method, path, body);
};

const bearer = (token: string, method: string, path: string, body?: unknown) =>
  t.request(method, path, body, { Cookie: "", Authorization: `Bearer ${token}` });

const tokenOf = (inviteUrl: string) => new URL(inviteUrl).searchParams.get("reset") ?? "";

async function accept(inviteUrl: string) {
  t.setCookie("");
  const res = await t.request("POST", "/api/auth/reset-password", {
    token: tokenOf(inviteUrl),
    password: `pw-${crypto.randomUUID()}`,
  });
  return { status: res.status, cookie: t.getCookie() };
}

async function invite(cookie: string, body: Record<string, unknown>) {
  const res = await call(cookie, "POST", "/api/team-members", { firstName: "Casey", ...body });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json as { data: Member; inviteUrl?: string };
}

async function member(email: string): Promise<Member> {
  const list = (await call(owner, "GET", "/api/team-members?includeDeleted=1")).json
    .data as Member[];
  const found = list.find((m) => m.email === email);
  if (found) return found;
  const row = t.sqlite
    .prepare("SELECT source_id AS id FROM users WHERE lower(email) = ?")
    .get(email) as { id: string };
  return { userSourceId: row.id } as Member;
}

async function clientsSeenBy(cookie: string): Promise<string[]> {
  const res = await call(cookie, "GET", "/api/resources/clients");
  expect(res.status).toBe(200);
  return (res.json.data as Array<{ sourceId: string }>).map((c) => c.sourceId).sort();
}

beforeAll(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  owner = t.getCookie();
  c1 = (await call(owner, "POST", "/api/resources/clients", { organization: "Example Customer" }))
    .json.data.sourceId;
  c2 = (await call(owner, "POST", "/api/resources/clients", { organization: "Other Customer" }))
    .json.data.sourceId;
  // Ada: an admin the owner limited to one client and without Banking.
  const res = await invite(owner, {
    lastName: "Admin",
    email: "ada@example.com",
    role: "admin",
    clientAccess: { mode: "specific", clientIds: [c1] },
    customPermissions: { modules: { banking: false } },
  });
  ada = (await accept(res.inviteUrl!)).cookie;
  expect(await clientsSeenBy(ada)).toEqual([c1]);
});

afterAll(() => t?.close());

describe("usernames and team lookups", () => {
  it("refuses a username that is another member's id or username", async () => {
    const ed = await invite(owner, { firstName: "Ed", email: "ed@example.com", role: "employee" });
    for (const username of [ed.data.userSourceId, ed.data.sourceId, ed.data.username]) {
      const res = await call(ada, "POST", "/api/auth/profile", { username });
      expect(res.status, username).toBe(400);
    }
    expect((await member("ada@example.com")).username).toBe("ada");
    // An unused one is fine.
    expect((await call(ada, "POST", "/api/auth/profile", { username: "ada.a" })).status).toBe(200);
  });

  it("a change to a member is written to that member, whatever usernames say", async () => {
    const ed = await member("ed@example.com");
    const adaBefore = await member("ada@example.com");
    expect(adaBefore.permissions.modules.banking).toBe(false);
    // A username equal to Ed's user id (from before usernames were checked).
    t.sqlite
      .prepare(
        "UPDATE users SET raw_json = json_set(raw_json, '$.username', ?) WHERE source_id = ?",
      )
      .run(ed.userSourceId, adaBefore.userSourceId);
    try {
      const res = await call(ada, "POST", `/api/team-members/${ed.sourceId}/permissions`, {
        resetToDefault: true,
      });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(res.json.data.userSourceId).toBe(ed.userSourceId);
      // Ada keeps her own limits.
      expect((await member("ada@example.com")).permissions.modules.banking).toBe(false);
      // Looking Ed up by his id finds Ed, not the member whose username it is.
      const byId = await call(owner, "GET", `/api/team-members/${ed.userSourceId}`);
      if (byId.status === 200) expect(byId.json.data.email).toBe("ed@example.com");
    } finally {
      t.sqlite
        .prepare(
          "UPDATE users SET raw_json = json_set(raw_json, '$.username', 'ada') WHERE source_id = ?",
        )
        .run(adaBefore.userSourceId);
    }
  });
});

describe("a pending invite set to Active", () => {
  it("stays pending, so accepting it applies the inviter's Client Access", async () => {
    const second = await invite(ada, { email: "ada.second@example.com", role: "manager" });
    const res = await call(ada, "PUT", `/api/team-members/${second.data.sourceId}`, {
      status: "Active",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.data.status).toBe("Invited");
    const { status, cookie } = await accept(second.inviteUrl!);
    expect(status).toBe(200);
    expect(await clientsSeenBy(cookie)).toEqual([c1]);
  });

  it("an invite link no longer works once the member isn't Invited", async () => {
    const third = await invite(ada, { email: "ada.fourth@example.com", role: "manager" });
    // Made Active some other way: the Client Access it waited for is applied then too.
    const updated = updateTeamMemberRecord(t.db, third.data.userSourceId, { status: "Active" });
    expect(updated.clientAccess).toEqual({ mode: "specific", clientIds: [c1] });
    const { status } = await accept(third.inviteUrl!);
    expect(status).toBe(400);
  });
});

describe("handing a member's account to someone else", () => {
  it("a limited admin can't restore a deleted member who saw more, or move them to a new address", async () => {
    const bo = await invite(owner, { firstName: "Bo", email: "bo@example.com", role: "admin" });
    expect((await accept(bo.inviteUrl!)).status).toBe(200);
    expect((await call(owner, "DELETE", `/api/team-members/${bo.data.sourceId}`)).status).toBe(200);
    const res = await call(ada, "PUT", `/api/team-members/${bo.data.sourceId}`, {
      status: "Active",
      email: "ada.third@example.com",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(403);
    const restore = await call(ada, "PUT", `/api/team-members/${bo.data.sourceId}`, {
      status: "Active",
    });
    expect(restore.status).toBe(403);
    expect((await member("bo@example.com")).status).toBe("Deleted");
    // The owner can.
    const byOwner = await call(owner, "PUT", `/api/team-members/${bo.data.sourceId}`, {
      status: "Active",
    });
    expect(byOwner.status, JSON.stringify(byOwner.json)).toBe(200);
  });

  it("a limited admin can't move a pending invite for more clients to their own address", async () => {
    const pat = await invite(owner, { firstName: "Pat", email: "pat@example.com", role: "admin" });
    const res = await call(ada, "PUT", `/api/team-members/${pat.data.sourceId}`, {
      email: "ada.fifth@example.com",
    });
    expect(res.status).toBe(403);
    expect((await member("pat@example.com")).email).toBe("pat@example.com");
    // Within their own clients, they still can.
    const mine = await invite(ada, { email: "typo@example.com", role: "manager" });
    const fixed = await call(ada, "PUT", `/api/team-members/${mine.data.sourceId}`, {
      email: "fixed@example.com",
    });
    expect(fixed.status, JSON.stringify(fixed.json)).toBe(200);
  });

  it("an email given as anything but text is refused, not checked one way and written another", async () => {
    const kim = await invite(owner, { firstName: "Kim", email: "kim@example.com", role: "admin" });
    for (const email of [["ada.x@example.com"], { 0: "ada.x@example.com" }]) {
      const res = await call(ada, "PUT", `/api/team-members/${kim.data.sourceId}`, { email });
      expect(res.status, JSON.stringify(email)).toBe(400);
    }
    const firstName = await call(owner, "PUT", `/api/team-members/${kim.data.sourceId}`, {
      firstName: ["Kim"],
    });
    expect(firstName.status).toBe(400);
    expect((await member("kim@example.com")).email).toBe("kim@example.com");
  });

  it("re-inviting a deleted member the import added sends a link that works", async () => {
    const imp = await invite(owner, {
      firstName: "Robin",
      email: "robin@example.com",
      role: "employee",
    });
    // As the FreshBooks import leaves them: not invited yet.
    t.sqlite
      .prepare(
        "UPDATE users SET raw_json = json_set(raw_json, '$.importedUninvited', json('true')) WHERE source_id = ?",
      )
      .run(imp.data.userSourceId);
    expect((await call(owner, "DELETE", `/api/team-members/${imp.data.sourceId}`)).status).toBe(
      200,
    );
    const again = await invite(owner, {
      firstName: "Robin",
      email: "robin@example.com",
      role: "employee",
    });
    expect(again.data.userSourceId).toBe(imp.data.userSourceId);
    expect((await accept(again.inviteUrl!)).status).toBe(200);
  });

  it("a limited admin can't send a reset link to a member who sees more", async () => {
    const lee = await invite(owner, {
      firstName: "Lee",
      email: "lee@example.com",
      role: "manager",
    });
    expect((await accept(lee.inviteUrl!)).status).toBe(200);
    const res = await call(ada, "POST", `/api/team-members/${lee.data.sourceId}/reset-password`);
    expect(res.status).toBe(403);
    // The owner isn't refused for that reason (this install can't send email: 503).
    const byOwner = await call(
      owner,
      "POST",
      `/api/team-members/${lee.data.sourceId}/reset-password`,
    );
    expect(byOwner.status).not.toBe(403);
  });
});

describe("client share links", () => {
  let estimate = "";
  let invoice = "";
  let token = "";
  let accountant = "";

  beforeAll(async () => {
    t.sqlite
      .prepare(
        `INSERT INTO estimates (source_id, estimate_number, client_source_id, status, amount, raw_json)
         VALUES ('est-ro-1', 'E-RO-1', ?, 'sent', '300.00', '{}')`,
      )
      .run(c1);
    t.sqlite
      .prepare(
        `INSERT INTO invoices (source_id, invoice_number, client_source_id, status, currency_code,
           amount, outstanding, paid_amount, raw_json)
         VALUES ('inv-ro-1', 'INV-RO-1', ?, 'sent', 'USD', '100.00', '100.00', '0', '{}')`,
      )
      .run(c1);
    estimate = "est-ro-1";
    invoice = "inv-ro-1";
    t.sqlite
      .prepare(
        `INSERT INTO sent_emails (source_id, client_source_id, entity_type, entity_source_id, to_email,
           subject, body, status, sent_at, raw_json)
         VALUES ('se-ro-1', ?, 'estimate', 'est-ro-1', 'client@example.com', 'Estimate',
           'View it: https://books.example.com/view/estimate/est-secret-token', 'sent',
           '2026-12-01T12:00:00', '{}')`,
      )
      .run(c1);
    const created = await call(owner, "POST", "/api/auth/tokens", {
      name: "Read only",
      readOnly: true,
    });
    expect(created.status).toBe(201);
    token = created.json.token;
    const acc = await invite(owner, {
      firstName: "Avery",
      email: "avery@example.com",
      role: "accountant",
    });
    accountant = (await accept(acc.inviteUrl!)).cookie;
  });

  const publicTokens = () =>
    (t.sqlite.prepare("SELECT COUNT(*) AS n FROM public_tokens").get() as { n: number }).n;

  it("a read-only token gets no share link, and its reads create none", async () => {
    const before = publicTokens();
    expect((await bearer(token, "GET", `/api/estimates/${estimate}/share-link`)).status).toBe(403);
    expect((await bearer(token, "GET", `/api/invoices/${invoice}/share-link`)).status).toBe(403);
    const comments = await bearer(token, "GET", `/api/estimates/${estimate}/comments`);
    expect(comments.status).toBe(200);
    expect(comments.json.shareUrl).toBeNull();
    expect(publicTokens()).toBe(before);
  });

  it("a read-only token reads sent emails without document links, even an owner's", async () => {
    const res = await bearer(token, "GET", "/api/emails");
    expect(res.status).toBe(200);
    const email = (res.json.data as Array<{ sourceId: string; body: string }>).find(
      (e) => e.sourceId === "se-ro-1",
    )!;
    expect(email.body).not.toContain("est-secret-token");
    // Signed in, the owner sees it as sent.
    const mine = (await call(owner, "GET", "/api/emails")).json.data as Array<{
      sourceId: string;
      body: string;
    }>;
    expect(mine.find((e) => e.sourceId === "se-ro-1")!.body).toContain("est-secret-token");
  });

  it("a read-only token's search can't find a link's token by its first letters", async () => {
    const found = (res: { json: { data: Array<{ sourceId: string }> } }) =>
      res.json.data.some((e) => e.sourceId === "se-ro-1");
    for (const path of ["/api/emails?q=est-secret", "/api/resources/sentEmails?q=est-secret"]) {
      const res = await bearer(token, "GET", path);
      expect(res.status, path).toBe(200);
      expect(found(res), path).toBe(false);
    }
    // The owner, signed in, still finds it.
    expect(found(await call(owner, "GET", "/api/emails?q=est-secret"))).toBe(true);
    // A search for what the caller does see still works.
    expect(found(await bearer(token, "GET", "/api/emails?q=view it"))).toBe(true);
  });

  it("read-only Invoices access (an Accountant) gets no invoice share link", async () => {
    expect((await call(accountant, "GET", `/api/invoices/${invoice}/share-link`)).status).toBe(403);
    const comments = await call(accountant, "GET", `/api/invoices/${invoice}/comments`);
    expect(comments.status).toBe(200);
    expect(comments.json.shareUrl).toBeNull();
  });

  it("members who send documents still get the link", async () => {
    const res = await call(owner, "GET", `/api/estimates/${estimate}/share-link`);
    expect(res.status).toBe(200);
    expect(res.json.url).toMatch(/\/view\/estimate\//);
    const adaLink = await call(ada, "GET", `/api/invoices/${invoice}/share-link`);
    expect(adaLink.status).toBe(200);
    const comments = await call(owner, "GET", `/api/invoices/${invoice}/comments`);
    expect(comments.json.shareUrl).toMatch(/^\/view\/invoice\//);
  });
});
