/**
 * The clients to set a retainer up for again after a FreshBooks import (#435): flagged in
 * FreshBooks, without a retainer here, not dismissed, and only for members who may see the client
 * and set up retainers. The import itself is in src/server/freshbooks/import-e2e.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

const LIST = "/api/retainers/setup";
const DISMISS = "/api/retainers/setup/dismiss";

let t: ReturnType<typeof createTestApp>;
let owner: string;

beforeEach(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  owner = t.getCookie();
});
afterEach(() => t.close());

/** A client as the import stores it: FreshBooks' flag is in its raw JSON. */
async function client(organization: string, hasRetainer: unknown = true) {
  const res = await t.request("POST", "/api/resources/clients", { organization });
  expect(res.status).toBe(201);
  const id = res.json.data.sourceId as string;
  t.sqlite
    .prepare(
      "UPDATE clients SET raw_json = json_set(raw_json, '$.has_retainer', json(?)) WHERE source_id = ?",
    )
    .run(JSON.stringify(hasRetainer), id);
  return id;
}

async function retainer(clientSourceId: string) {
  const res = await t.request("POST", "/api/resources/retainers", {
    clientSourceId,
    amount: "100.00",
    startDate: "2099-01-01",
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.data.sourceId as string;
}

async function names() {
  const res = await t.request("GET", LIST);
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  return (res.json.data as Array<{ name: string }>).map((c) => c.name);
}

/** Invites a member and signs them in; returns to the owner's session. */
async function member(role: string, clientAccess?: { mode: string; clientIds: string[] }) {
  const res = await t.request("POST", "/api/team-members", {
    firstName: "Casey",
    lastName: role,
    email: `${role}@example.com`,
    role,
  });
  expect(res.status).toBe(201);
  if (clientAccess)
    expect(
      (await t.request("PUT", `/api/team-members/${res.json.data.sourceId}`, { clientAccess }))
        .status,
    ).toBe(200);
  const token = new URL(res.json.inviteUrl).searchParams.get("reset");
  t.setCookie("");
  expect(
    (
      await t.request("POST", "/api/auth/reset-password", {
        token,
        password: `pw-${crypto.randomUUID()}`,
      })
    ).status,
  ).toBe(200);
  const cookie = t.getCookie();
  t.setCookie(owner);
  return cookie;
}

describe("retainers to set up after a FreshBooks import", () => {
  it("lists flagged clients only, by name", async () => {
    await client("Initech Corp.");
    await client("Acme Inc.");
    await client("Globex Ltd.", false);
    await t.request("POST", "/api/resources/clients", { organization: "Never In FreshBooks" });
    expect(await names()).toEqual(["Acme Inc.", "Initech Corp."]);
  });

  it("drops a client once it has a retainer, and lists it again when that is deleted", async () => {
    const acme = await client("Acme Inc.");
    const id = await retainer(acme);
    expect(await names()).toEqual([]);
    // An archived retainer keeps billing, so it still counts.
    await t.request("PUT", `/api/resources/retainers/${id}`, { visibilityState: 2 });
    expect(await names()).toEqual([]);
    expect((await t.request("DELETE", `/api/resources/retainers/${id}`)).status).toBe(200);
    expect(await names()).toEqual(["Acme Inc."]);
  });

  it("leaves out a deleted client, and keeps the flag through an edit", async () => {
    const acme = await client("Acme Inc.");
    const globex = await client("Globex Ltd.");
    await t.request("PUT", `/api/resources/clients/${acme}`, { organization: "Acme Holdings" });
    expect((await t.request("DELETE", `/api/resources/clients/${globex}`)).status).toBe(200);
    expect(await names()).toEqual(["Acme Holdings"]);
  });

  it("lists the client a flagged duplicate was merged into", async () => {
    const keep = await client("Acme Inc.", false);
    const duplicate = await client("Acme Incorporated");
    expect(
      (await t.request("POST", `/api/clients/${keep}/merge`, { duplicateSourceId: duplicate }))
        .status,
    ).toBe(200);
    expect(await names()).toEqual(["Acme Inc."]);
    await retainer(keep);
    expect(await names()).toEqual([]);
  });

  it("dismisses one client, then the rest", async () => {
    const acme = await client("Acme Inc.");
    const globex = await client("Globex Ltd.");
    const initech = await client("Initech Corp.");
    const one = await t.request("POST", DISMISS, { clientSourceIds: [acme] });
    expect(one.json.data).toEqual([
      { sourceId: globex, name: "Globex Ltd." },
      { sourceId: initech, name: "Initech Corp." },
    ]);
    const rest = await t.request("POST", DISMISS, { clientSourceIds: [globex, initech] });
    expect(rest.json.data).toEqual([]);
    expect(await names()).toEqual([]);
    expect((await t.request("POST", DISMISS, { clientSourceIds: [] })).status).toBe(400);
  });

  it("shows and dismisses only the clients Client Access lets the member see", async () => {
    const acme = await client("Acme Inc.");
    const globex = await client("Globex Ltd.");
    const admin = await member("admin", { mode: "specific", clientIds: [acme] });
    t.setCookie(admin);
    expect(await names()).toEqual(["Acme Inc."]);
    const res = await t.request("POST", DISMISS, { clientSourceIds: [acme, globex] });
    expect(res.json.data).toEqual([]);
    t.setCookie(owner);
    expect(await names()).toEqual(["Globex Ltd."]);
  });

  it("is for members who can set up retainers; only owners and admins dismiss", async () => {
    const acme = await client("Acme Inc.");
    t.setCookie(await member("manager"));
    expect(await names()).toEqual(["Acme Inc."]);
    expect((await t.request("POST", DISMISS, { clientSourceIds: [acme] })).status).toBe(403);
    t.setCookie(owner);
    t.setCookie(await member("employee"));
    expect((await t.request("GET", LIST)).status).toBe(403);
    t.setCookie("");
    expect((await t.request("GET", LIST)).status).toBe(401);
  });
});
