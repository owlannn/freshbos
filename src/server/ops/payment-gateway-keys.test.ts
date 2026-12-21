// Settings → Payments: the Stripe and PayPal keys decide where clients' payments go, so only the
// owner changes them, with their password again (and the two-factor code, when it's on), like
// off-site backups. Admins still see the page with secrets masked and turn payment methods on or
// off. Fictional data only.
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { readSettings } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type TestApp = ReturnType<typeof createTestApp>;
const apps: TestApp[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
});

let ipCounter = 0;
const ip = () => ({ "cf-connecting-ip": `198.51.100.${(ipCounter++ % 250) + 1}` });

async function setUp(): Promise<TestApp> {
  const t = createTestApp({}, {});
  apps.push(t);
  const res = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(res.status).toBe(200);
  return t;
}

async function inviteAdmin(t: TestApp): Promise<string> {
  const owner = t.getCookie();
  const res = await t.request("POST", "/api/team-members", {
    firstName: "Casey",
    lastName: "Admin",
    email: "admin@example.com",
    role: "admin",
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  const token = new URL(res.json.inviteUrl).searchParams.get("reset");
  t.setCookie("");
  expect(
    (await t.request("POST", "/api/auth/reset-password", { token, password: "admin-password-123" }))
      .status,
  ).toBe(200);
  const cookie = t.getCookie();
  t.setCookie(owner);
  return cookie;
}

/** RFC 6238 TOTP, as an authenticator app computes it. */
function totp(base32: string, at = Date.now()): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of base32.replaceAll("=", "").toUpperCase())
    bits += alphabet.indexOf(ch).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => Number.parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const hmac = createHmac("sha1", key).update(counter).digest();
  const offset = hmac[hmac.length - 1]! & 0xf;
  const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(code).padStart(6, "0");
}

const payments = (t: TestApp) => readSettings(t.db).payments as Record<string, unknown>;

describe("Settings → Payments gateway keys", () => {
  it("are the owner's to change, with their password; admins only turn methods on or off", async () => {
    const t = await setUp();
    const keys = {
      stripeSecretKey: "sk_test_owner0001",
      stripeWebhookSecret: "whsec_owner0001",
      paypalClientId: "paypal-client-owner",
      paypalClientSecret: "paypal-secret-owner",
    };
    // The owner, without the password: nothing is saved.
    const bare = await t.request("PUT", "/api/settings/payments", { ...keys });
    expect(bare.status).toBe(403);
    expect(bare.json.reauth).toBe("password");
    expect(payments(t).stripeSecretKey).toBeUndefined();
    const wrong = await t.request("PUT", "/api/settings/payments", {
      ...keys,
      password: "not-the-password",
    });
    expect(wrong.status).toBe(403);
    expect(payments(t).stripeSecretKey).toBeUndefined();
    const ok = await t.request("PUT", "/api/settings/payments", {
      ...keys,
      password: TEST_OWNER.password,
    });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(payments(t)).toMatchObject({
      stripeSecretKey: "sk_test_owner0001",
      paypalClientId: "paypal-client-owner",
    });
    // The password is never stored with the settings.
    expect(payments(t)).not.toHaveProperty("password");

    const admin = await inviteAdmin(t);
    t.setCookie(admin);
    // The admin sees the page, secrets masked.
    const page = await t.request("GET", "/api/settings/payments");
    expect(page.status).toBe(200);
    expect(JSON.stringify(page.json)).not.toContain("sk_test_owner0001");
    expect(JSON.stringify(page.json)).not.toContain("paypal-secret-owner");
    // Turning methods on or off, with the form as loaded (blank secrets, same ids), is fine.
    const toggled = await t.request("PUT", "/api/settings/payments", {
      stripe: true,
      paypal: true,
      stripeSecretKey: "",
      stripeWebhookSecret: "",
      paypalClientId: "paypal-client-owner",
      paypalClientSecret: "",
      paypalSandbox: false,
    });
    expect(toggled.status, JSON.stringify(toggled.json)).toBe(200);
    expect(payments(t)).toMatchObject({ stripe: true, paypal: true });
    // Any key change is refused, even with the admin's own password.
    for (const change of [
      { stripeSecretKey: "sk_test_admin0001" },
      { stripeWebhookSecret: "whsec_admin0001" },
      { stripeWebhookSecret: null },
      { stripePublishableKey: "pk_test_admin0001" },
      { paypalClientId: "paypal-client-admin" },
      { paypalClientSecret: "paypal-secret-admin" },
      { paypalWebhookId: "WH-ADMIN" },
      { paypalSandbox: true },
    ]) {
      const res = await t.request("PUT", "/api/settings/payments", {
        ...change,
        password: "admin-password-123",
      });
      expect(res.status, JSON.stringify(change)).toBe(403);
    }
    expect(payments(t)).toMatchObject({
      stripeSecretKey: "sk_test_owner0001",
      stripeWebhookSecret: "whsec_owner0001",
      paypalClientId: "paypal-client-owner",
      paypalClientSecret: "paypal-secret-owner",
    });
    expect(payments(t).paypalSandbox).not.toBe(true);
  });

  it("asks the owner for the two-factor code when two-factor is on", async () => {
    const t = await setUp();
    const enabled = await t.request(
      "POST",
      "/api/auth/two-factor/enable",
      { password: TEST_OWNER.password },
      ip(),
    );
    expect(enabled.status, JSON.stringify(enabled.json)).toBe(200);
    const secret = new URL(enabled.json.totpURI).searchParams.get("secret")!;
    expect(
      (await t.request("POST", "/api/auth/two-factor/verify-totp", { code: totp(secret) }, ip()))
        .status,
    ).toBe(200);
    const change = { stripeSecretKey: "sk_test_twofactor1" };
    const noCode = await t.request("PUT", "/api/settings/payments", {
      ...change,
      password: TEST_OWNER.password,
    });
    expect(noCode.status).toBe(403);
    expect(noCode.json).toMatchObject({ reauth: "twoFactor", twoFactorRequired: true });
    const badCode = await t.request("PUT", "/api/settings/payments", {
      ...change,
      password: TEST_OWNER.password,
      code: "000000",
    });
    expect(badCode.status).toBe(403);
    expect(payments(t).stripeSecretKey).toBeUndefined();
    const ok = await t.request("PUT", "/api/settings/payments", {
      ...change,
      password: TEST_OWNER.password,
      code: totp(secret),
    });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(payments(t).stripeSecretKey).toBe("sk_test_twofactor1");
  });
});
