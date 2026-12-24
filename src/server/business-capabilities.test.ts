/**
 * The Team Members capabilities for businesses (#290): Create New Business Entities and Switch &
 * Manage Multiple Businesses are checked against the member's access in the business they're in.
 * Owners always have both. Fictional data only.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { ROLE_DEFINITIONS, ROLE_NAMES } from "../shared/roles";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

type App = ReturnType<typeof createTestApp>;
const apps: App[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
});

let ipCounter = 0;
const ip = () => ({ "cf-connecting-ip": `198.51.100.${(ipCounter++ % 250) + 1}` });
const NEW_BUSINESS = {
  name: "Initech LLC",
  country: "US",
  currency: "USD",
  timezone: "America/Chicago",
};

async function setUp(app: App, owner: typeof TEST_OWNER, name: string) {
  const res = await app.request(
    "POST",
    "/api/setup",
    { business: { ...TEST_BUSINESS, name }, owner },
    ip(),
  );
  expect(res.status, JSON.stringify(res.json)).toBe(200);
}

const GLOBEX_OWNER = { ...TEST_OWNER, firstName: "Sam", email: "sam@globex.example.com" };

/** Jane owns Acme; Sam owns Globex, a second business on the same install. */
async function install() {
  const acme = createTestApp();
  apps.push(acme);
  await setUp(acme, TEST_OWNER, "Acme Inc.");
  acme.verifySignInEmail(TEST_OWNER.email);
  const globex = createSecondBusiness(acme);
  apps.push(globex);
  await setUp(globex, GLOBEX_OWNER, "Globex Ltd.");
  const acmeId = (await acme.request("GET", "/api/businesses")).json.current as string;
  return { acme, globex, acmeId, globexId: globex.businessId! };
}

/** Invites Lee to Acme with `role` and signs Lee in; returns Lee's user id. */
async function signInLee(acme: App, role: string) {
  const janeCookie = acme.getCookie();
  const invited = await acme.request("POST", "/api/team-members", {
    firstName: "Lee",
    email: "lee@example.com",
    role,
  });
  expect(invited.status, JSON.stringify(invited.json)).toBe(201);
  const token = new URL(invited.json.inviteUrl as string).searchParams.get("reset")!;
  acme.setCookie("");
  const set = await acme.request(
    "POST",
    "/api/auth/reset-password",
    { token, password: "A-good-new-password-1" },
    ip(),
  );
  expect(set.status, JSON.stringify(set.json)).toBe(200);
  return {
    leeId: invited.json.data.userSourceId as string,
    janeCookie,
    leeCookie: acme.getCookie(),
  };
}

describe("business capabilities", { timeout: 60_000 }, () => {
  it("gives Owners both by default, and every role Switch & Manage Multiple Businesses", () => {
    expect(ROLE_DEFINITIONS.owner.capabilities).toMatchObject({
      canCreateBusiness: true,
      canManageMultipleBusinesses: true,
    });
    for (const role of ROLE_NAMES) {
      expect(ROLE_DEFINITIONS[role].capabilities.canManageMultipleBusinesses, role).toBe(true);
      if (role !== "owner")
        expect(ROLE_DEFINITIONS[role].capabilities.canCreateBusiness, role).toBe(false);
    }
  });

  it("doesn't let an admin create a business until an owner gives them the capability", async () => {
    const { acme } = await install();
    const { leeId, janeCookie, leeCookie } = await signInLee(acme, "admin");
    expect((await acme.request("GET", "/api/businesses")).json.canCreate).toBe(false);
    expect((await acme.request("POST", "/api/businesses", NEW_BUSINESS)).status).toBe(403);

    acme.setCookie(janeCookie);
    const granted = await acme.request("PUT", `/api/team-members/${leeId}/permissions`, {
      customPermissions: { capabilities: { canCreateBusiness: true } },
    });
    expect(granted.status, JSON.stringify(granted.json)).toBe(200);

    acme.setCookie(leeCookie);
    expect((await acme.request("GET", "/api/businesses")).json.canCreate).toBe(true);
    const created = await acme.request("POST", "/api/businesses", NEW_BUSINESS);
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const there = { "x-bosbooks-business": created.json.businessId as string };
    expect((await acme.request("GET", "/api/auth/session", undefined, there)).json.role).toBe(
      "owner",
    );
  });

  it("checks Create New Business Entities in the business they're in, not one they own elsewhere", async () => {
    const { acme, globex, globexId } = await install();
    // Jane owns Acme and joins Globex as a contractor.
    await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "contractor",
    });
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);
    const inGlobex = { "x-bosbooks-business": globexId };
    expect((await acme.request("GET", "/api/businesses", undefined, inGlobex)).json.canCreate).toBe(
      false,
    );
    expect((await acme.request("POST", "/api/businesses", NEW_BUSINESS, inGlobex)).status).toBe(
      403,
    );
    // From Acme, where she's the owner, she can.
    expect((await acme.request("GET", "/api/businesses")).json.canCreate).toBe(true);
    expect((await acme.request("POST", "/api/businesses", NEW_BUSINESS)).status).toBe(201);
  });

  it("lists only this business in its switcher for a member without Switch & Manage Multiple Businesses", async () => {
    const { acme, globex, globexId } = await install();
    const invited = await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "employee",
    });
    const janeInGlobex = invited.json.data.userSourceId as string;
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);
    const inGlobex = { "x-bosbooks-business": globexId };
    const names = async (headers?: Record<string, string>) =>
      (await acme.request("GET", "/api/businesses", undefined, headers)).json.data.map(
        (b: { name: string }) => b.name,
      );
    // An employee switches between their businesses by default, as in FreshBooks.
    expect(await names(inGlobex)).toEqual(["Acme Inc.", "Globex Ltd."]);

    const off = await globex.request("PUT", `/api/team-members/${janeInGlobex}/permissions`, {
      customPermissions: { capabilities: { canManageMultipleBusinesses: false } },
    });
    expect(off.status, JSON.stringify(off.json)).toBe(200);
    expect(await names(inGlobex)).toEqual(["Globex Ltd."]);
    // Acme, where she's the owner, still lists both.
    expect(await names()).toEqual(["Acme Inc.", "Globex Ltd."]);
  });
});
