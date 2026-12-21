/**
 * Auth hardening (#376): durable sign-in limits, reviewing tokens and apps after a password
 * reset, and telling the old address when the sign-in email changes.
 */
import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as passwords from "../security/passwords";
import { writeSettingsSection } from "../settings-store";
import { durableRateLimit, purgeExpiredAuthRows } from "../services/auth-store";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { maskEmail } from "./auth";

type App = ReturnType<typeof createTestApp>;
let t: App | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
  configureEmailBinding(null);
  vi.useRealTimers();
});

async function setup(options: Parameters<typeof createTestApp>[1] = {}) {
  const deferred: Promise<unknown>[] = [];
  t = createTestApp({}, { defer: (p) => void deferred.push(p), ...options });
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const sent: Array<{ to: unknown; subject: string; text: string }> = [];
  const binding: EmailBinding = {
    send: vi.fn(async (m) => {
      sent.push({ to: m.to, subject: m.subject, text: m.text });
      return { messageId: `<m${sent.length}@example.com>` };
    }),
  };
  configureEmailBinding(binding);
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
  return { t, sent, flush: () => Promise.all(deferred.splice(0)) };
}

async function connectTestApp(app: App, clientName = "Assistant") {
  const origin = "https://books.example.com";
  const callback = "https://claude.ai/api/mcp/auth_callback";
  const regRes = await app.app.request(`${origin}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": "198.51.100.50" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [callback],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(regRes.status).toBe(201);
  const { client_id: clientId } = (await regRes.json()) as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: callback,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st",
    scope: "mcp:read mcp:write offline_access",
    resource: `${origin}/api/mcp`,
  });
  const az = await app.request("GET", `/api/auth/oauth2/authorize?${query}`);
  expect(az.status).toBe(302);
  const location = new URL(az.headers.get("location")!, origin);
  const approved = await app.request("POST", "/api/auth/oauth2/consent", {
    accept: true,
    oauth_query: location.search.slice(1),
  });
  expect(approved.status).toBe(200);
  const code = new URL(approved.json.url).searchParams.get("code")!;
  const tokRes = await app.app.request(`${origin}/api/auth/oauth2/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "cf-connecting-ip": "198.51.100.51",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: callback,
      code_verifier: verifier,
      client_id: clientId,
      resource: `${origin}/api/mcp`,
    }).toString(),
  });
  expect(tokRes.status).toBe(200);
}

describe("durable sign-in limits", () => {
  it("lock an account after 10 wrong passwords, say for how long, and keep no emails or IPs", async () => {
    const { t } = await setup();
    t.setCookie("");
    for (let i = 0; i < 10; i++) {
      const res = await t.request("POST", "/api/auth/login", {
        identifier: TEST_OWNER.email,
        password: "wrong-password-123",
      });
      expect(res.status).toBe(401);
    }
    const locked = await t.request("POST", "/api/auth/login", {
      identifier: TEST_OWNER.email.toUpperCase(),
      password: TEST_OWNER.password,
    });
    expect(locked.status).toBe(429);
    expect(locked.json.error).toMatch(/^Too many sign-in attempts\. Try again in 1[45] minutes\.$/);
    expect(locked.json.retryAfterSeconds).toBeGreaterThan(800);

    // The counters live in SQLite (they survive the Durable Object restarting), hashed.
    const rows = t.sqlite.prepare("SELECT key_hash FROM auth_rate_limits").all() as Array<{
      key_hash: string;
    }>;
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const row of rows) {
      expect(row.key_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(row.key_hash).not.toContain("example.com");
    }
    const events = t.sqlite
      .prepare("SELECT COUNT(*) AS n FROM app_events WHERE type = 'auth.login.locked'")
      .get() as { n: number };
    expect(events.n).toBe(1);
  });

  it("count only failures: many sign-ins from one IP never lock anyone out (#833)", async () => {
    const { t } = await setup();
    const office = { "cf-connecting-ip": "203.0.113.7" };
    const signIn = (identifier: string, password: string) => {
      t.setCookie("");
      return t.request("POST", "/api/auth/login", { identifier, password }, office);
    };
    for (let i = 0; i < 40; i++)
      expect((await signIn(TEST_OWNER.email, TEST_OWNER.password)).status).toBe(200);
    // A mistyped email from the same office is just a failure.
    expect((await signIn("nobody@example.com", "wrong-password-123")).status).toBe(401);
    expect((await signIn(TEST_OWNER.email, TEST_OWNER.password)).status).toBe(200);

    // Failures still lock: 30 from one IP, whatever the accounts.
    for (let i = 0; i < 29; i++)
      expect((await signIn(`nobody${i}@example.com`, "wrong-password-123")).status).toBe(401);
    expect((await signIn(TEST_OWNER.email, TEST_OWNER.password)).status).toBe(429);
    // Another IP isn't affected.
    t.setCookie("");
    const elsewhere = await t.request(
      "POST",
      "/api/auth/login",
      { identifier: TEST_OWNER.email, password: TEST_OWNER.password },
      { "cf-connecting-ip": "203.0.113.8" },
    );
    expect(elsewhere.status).toBe(200);
  }, 60_000);

  it("lock an account after 10 failures from any IPs", async () => {
    const { t } = await setup();
    for (let i = 0; i < 10; i++) {
      t.setCookie("");
      const res = await t.request(
        "POST",
        "/api/auth/login",
        { identifier: TEST_OWNER.email, password: "wrong-password-123" },
        { "cf-connecting-ip": `198.51.100.${i + 1}` },
      );
      expect(res.status).toBe(401);
    }
    t.setCookie("");
    const locked = await t.request(
      "POST",
      "/api/auth/login",
      { identifier: TEST_OWNER.email, password: TEST_OWNER.password },
      { "cf-connecting-ip": "198.51.100.99" },
    );
    expect(locked.status).toBe(429);
  });

  it("count in the database across checks and purge once the window ends", () => {
    const app = createTestApp();
    t = app;
    vi.useFakeTimers({ now: new Date("2026-12-01T00:00:00Z") });
    expect(durableRateLimit(app.sqlite, "login-ip:192.0.2.1", 2, 60_000).allowed).toBe(true);
    expect(durableRateLimit(app.sqlite, "login-ip:192.0.2.1", 2, 60_000).allowed).toBe(true);
    const third = durableRateLimit(app.sqlite, "login-ip:192.0.2.1", 2, 60_000);
    expect(third.allowed).toBe(false);
    expect(third.retryAfterMs).toBe(60_000);
    vi.setSystemTime(new Date("2026-12-01T00:01:00Z"));
    purgeExpiredAuthRows(app.sqlite);
    expect(app.sqlite.prepare("SELECT COUNT(*) AS n FROM auth_rate_limits").get()).toEqual({
      n: 0,
    });
    expect(durableRateLimit(app.sqlite, "login-ip:192.0.2.1", 2, 60_000).allowed).toBe(true);
  });
});

describe("password reset access review", () => {
  it("lists tokens that still work, emails them, and revokes them all on request", async () => {
    const { t, sent, flush } = await setup();
    const created = await t.request("POST", "/api/auth/tokens", { name: "Bookkeeping script" });
    expect(created.status).toBe(201);
    const bearer = { authorization: `Bearer ${created.json.token}` };
    expect((await t.request("GET", "/api/dashboard", undefined, bearer)).status).toBe(200);
    // No reset yet: nothing to review.
    expect((await t.request("GET", "/api/auth/access-review")).json.pending).toBe(false);

    t.setCookie("");
    expect(
      (await t.request("POST", "/api/auth/forgot-password", { email: TEST_OWNER.email })).status,
    ).toBe(200);
    await flush();
    const link = sent.map((m) => /reset=([^\s&]+)/.exec(m.text)?.[1]).find(Boolean);
    expect(link).toBeTruthy();
    const reset = await t.request("POST", "/api/auth/reset-password", {
      token: decodeURIComponent(link!),
      password: "a-brand-new-password-42",
    });
    expect(reset.status).toBe(200);
    await flush();

    const changed = sent.find((m) => m.subject.includes("password was changed"));
    expect(changed?.text).toContain('API token "Bookkeeping script"');

    const review = await t.request("GET", "/api/auth/access-review");
    expect(review.json).toMatchObject({
      pending: true,
      tokens: [{ name: "Bookkeeping script" }],
      apps: [],
    });
    // An API token can't answer the review for the member.
    expect((await t.request("GET", "/api/auth/access-review", undefined, bearer)).status).toBe(403);

    const done = await t.request("POST", "/api/auth/access-review", { revokeAll: true });
    expect(done.json).toMatchObject({ ok: true, revokedTokens: 1 });
    expect((await t.request("GET", "/api/dashboard", undefined, bearer)).status).toBe(401);
    expect((await t.request("GET", "/api/auth/access-review")).json.pending).toBe(false);
  });

  it("can keep the tokens, and asks nothing when there are none", async () => {
    const { t, sent, flush } = await setup();
    await t.request("POST", "/api/auth/tokens", { name: "Zapier" });
    const owner = (await t.request("GET", "/api/auth/session")).json.user;
    const resetFor = async () => {
      t.setCookie("");
      await t.request("POST", "/api/auth/forgot-password", { email: TEST_OWNER.email });
      await flush();
      const link = sent
        .map((m) => /reset=([^\s&]+)/.exec(m.text)?.[1])
        .filter(Boolean)
        .at(-1)!;
      expect(
        (
          await t.request("POST", "/api/auth/reset-password", {
            token: decodeURIComponent(link),
            password: `pw-${crypto.randomUUID()}`,
          })
        ).status,
      ).toBe(200);
    };
    await resetFor();
    expect((await t.request("GET", "/api/auth/access-review")).json.pending).toBe(true);
    const kept = await t.request("POST", "/api/auth/access-review", { revokeAll: false });
    expect(kept.json).toMatchObject({ ok: true, revokedTokens: 0 });
    expect((await t.request("GET", "/api/auth/tokens")).json.data).toHaveLength(1);
    expect((await t.request("GET", "/api/auth/access-review")).json.pending).toBe(false);
    expect(owner.email).toBe(TEST_OWNER.email);
  });

  it("marks access review and emails active tokens and connected apps on change-password, profile password update, and admin set-password", async () => {
    const adminToken = "test-admin-token-access-review";
    const { t, sent, flush } = await setup({ adminToken });
    expect((await t.request("POST", "/api/auth/tokens", { name: "Sync script" })).status).toBe(201);
    await connectTestApp(t, "Claude Desktop");

    // 1. POST /api/auth/change-password
    const pw2 = "changed-password-111";
    expect(
      (
        await t.request("POST", "/api/auth/change-password", {
          currentPassword: TEST_OWNER.password,
          newPassword: pw2,
        })
      ).status,
    ).toBe(200);
    await flush();
    expect(sent.at(-1)?.subject).toContain("password was changed");
    expect(sent.at(-1)?.text).toContain("was just changed");
    expect(sent.at(-1)?.text).toContain('API token "Sync script"');
    expect(sent.at(-1)?.text).toContain('Connected app "Claude Desktop"');
    expect((await t.request("GET", "/api/auth/access-review")).json).toMatchObject({
      pending: true,
      tokens: [{ name: "Sync script" }],
      apps: [{ clientName: "Claude Desktop" }],
    });
    expect((await t.request("POST", "/api/auth/access-review", { revokeAll: false })).status).toBe(
      200,
    );
    expect((await t.request("GET", "/api/auth/access-review")).json.pending).toBe(false);

    // 2. PUT /api/auth/profile (password change)
    const pw3 = "profile-password-222";
    expect(
      (
        await t.request("PUT", "/api/auth/profile", {
          currentPassword: pw2,
          newPassword: pw3,
        })
      ).status,
    ).toBe(200);
    await flush();
    expect(sent.at(-1)?.subject).toContain("password was changed");
    expect(sent.at(-1)?.text).toContain("was just changed");
    expect(sent.at(-1)?.text).toContain('API token "Sync script"');
    expect(sent.at(-1)?.text).toContain('Connected app "Claude Desktop"');
    expect((await t.request("GET", "/api/auth/access-review")).json.pending).toBe(true);
    expect((await t.request("POST", "/api/auth/access-review", { revokeAll: false })).status).toBe(
      200,
    );

    // 3. POST /api/admin/set-password
    const pw4 = "admin-set-password-333";
    expect(
      (
        await t.request(
          "POST",
          "/api/admin/set-password",
          { identifier: TEST_OWNER.email, password: pw4 },
          { Authorization: `Bearer ${adminToken}` },
        )
      ).status,
    ).toBe(200);
    await flush();
    expect(sent.at(-1)?.subject).toContain("password was changed");
    expect(sent.at(-1)?.text).toContain("reset by an administrator");
    expect(sent.at(-1)?.text).toContain('API token "Sync script"');
    expect(sent.at(-1)?.text).toContain('Connected app "Claude Desktop"');

    // Sign back in after admin set-password and verify access review is pending.
    t.setCookie("");
    expect(
      (
        await t.request("POST", "/api/auth/login", {
          identifier: TEST_OWNER.email,
          password: pw4,
        })
      ).status,
    ).toBe(200);
    expect((await t.request("GET", "/api/auth/access-review")).json).toMatchObject({
      pending: true,
      tokens: [{ name: "Sync script" }],
      apps: [{ clientName: "Claude Desktop" }],
    });
  });

  it("reviews tokens across all businesses after admin set-password", async () => {
    const adminToken = "test-admin-token-multi-biz";
    const { t, sent, flush } = await setup({ adminToken });
    const globex = createSecondBusiness(t);
    try {
      expect(
        (
          await globex.request("POST", "/api/setup", {
            business: { ...TEST_BUSINESS, name: "Globex Ltd." },
            owner: { ...TEST_OWNER, email: "owner@globex.example.com" },
          })
        ).status,
      ).toBe(200);
      const globexId = globex.businessId!;
      expect(
        (
          await globex.request("POST", "/api/team-members", {
            firstName: "Jane",
            email: TEST_OWNER.email,
            role: "admin",
          })
        ).status,
      ).toBe(201);
      t.verifySignInEmail(TEST_OWNER.email);
      expect((await t.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);
      expect(
        (
          await t.request(
            "POST",
            "/api/auth/tokens",
            { name: "Globex bot" },
            { "x-freshbos-business": globexId },
          )
        ).status,
      ).toBe(201);

      const newPassword = "admin-multi-biz-password-999";
      expect(
        (
          await t.request(
            "POST",
            "/api/admin/set-password",
            { identifier: TEST_OWNER.email, password: newPassword },
            { Authorization: `Bearer ${adminToken}` },
          )
        ).status,
      ).toBe(200);
      await flush();
      expect(sent.at(-1)?.text).toContain('API token "Globex bot"');
      expect(sent.at(-1)?.text).toContain("Globex Ltd.");

      t.setCookie("");
      expect(
        (
          await t.request("POST", "/api/auth/login", {
            identifier: TEST_OWNER.email,
            password: newPassword,
          })
        ).status,
      ).toBe(200);
      expect((await t.request("GET", "/api/auth/access-review")).json).toMatchObject({
        pending: true,
        tokens: [{ name: "Globex bot", businessName: "Globex Ltd." }],
      });
    } finally {
      globex.close();
    }
  });
});

describe("sign-in email change", () => {
  it("changes only once the new address opens its link, and tells the previous one", async () => {
    const { t, sent, flush } = await setup();
    const res = await t.request("PUT", "/api/auth/profile", {
      email: "jordan.new@example.com",
      currentPassword: TEST_OWNER.password,
    });
    expect(res.status).toBe(200);
    expect(res.json.pendingEmail).toBe("jordan.new@example.com");
    expect(res.json.user.email).toBe(TEST_OWNER.email);
    await flush();
    const asked = sent.find((m) => m.subject.includes("sign-in email requested"));
    expect(asked?.to).toEqual([TEST_OWNER.email]);
    expect(asked?.text).toContain("j***@example.com");
    expect(asked?.text).not.toContain("jordan.new@example.com");
    const link = sent.find((m) => (m.to as string[]).includes("jordan.new@example.com"))!;
    const token = decodeURIComponent(/verify=(\S+)/.exec(link.text)![1]!);
    // A link that's been tampered with does nothing.
    expect((await t.request("POST", "/api/auth/verify-email", { token: `${token}x` })).status).toBe(
      400,
    );
    expect((await t.request("POST", "/api/auth/verify-email", { token })).status).toBe(200);
    expect((await t.request("POST", "/api/auth/verify-email", { token })).status).toBe(400);
    await flush();
    const done = sent.find((m) => m.subject.includes("sign-in email was changed"));
    expect(done?.to).toEqual([TEST_OWNER.email]);
    expect(done?.text).not.toContain("jordan.new@example.com");
    expect((await t.request("GET", "/api/auth/session")).json.user.email).toBe(
      "jordan.new@example.com",
    );
  });

  it("masks addresses", () => {
    expect(maskEmail("jane@example.com")).toBe("j***@example.com");
    expect(maskEmail("bad")).toBe("***");
  });
});

describe("password length handling", () => {
  it("supports 200-character passwords across setup, password change, and sign-in", async () => {
    const firstPassword = `A1-${"x".repeat(197)}`;
    const secondPassword = `B2-${"y".repeat(197)}`;
    expect(firstPassword).toHaveLength(200);
    expect(secondPassword).toHaveLength(200);

    t = createTestApp();
    const setupRes = await t.request("POST", "/api/setup", {
      business: TEST_BUSINESS,
      owner: { ...TEST_OWNER, password: firstPassword },
    });
    expect(setupRes.status, JSON.stringify(setupRes.json)).toBe(200);

    // Sign out and sign in with the 200-character setup password.
    t.setCookie("");
    const signIn1 = await t.request("POST", "/api/auth/login", {
      identifier: TEST_OWNER.email,
      password: firstPassword,
    });
    expect(signIn1.status, JSON.stringify(signIn1.json)).toBe(200);

    // Change to another 200-character password, then sign in with it.
    const changed = await t.request("POST", "/api/auth/change-password", {
      currentPassword: firstPassword,
      newPassword: secondPassword,
    });
    expect(changed.status, JSON.stringify(changed.json)).toBe(200);

    t.setCookie("");
    const signIn2 = await t.request("POST", "/api/auth/login", {
      identifier: TEST_OWNER.email,
      password: secondPassword,
    });
    expect(signIn2.status, JSON.stringify(signIn2.json)).toBe(200);
  });

  it("rejects 300-character passwords before account lookup without hashing for both known and unknown accounts", async () => {
    const { t } = await setup();
    const oversized = `Z9-${"z".repeat(297)}`;
    expect(oversized).toHaveLength(300);

    const verifySpy = vi.spyOn(passwords, "verifyPasswordHash");
    try {
      t.setCookie("");
      const existingRes = await t.request(
        "POST",
        "/api/auth/login",
        { identifier: TEST_OWNER.email, password: oversized },
        { "cf-connecting-ip": "198.51.100.41" },
      );
      const unknownRes = await t.request(
        "POST",
        "/api/auth/login",
        { identifier: "unknown@example.com", password: oversized },
        { "cf-connecting-ip": "198.51.100.42" },
      );
      expect(existingRes.status).toBe(401);
      expect(unknownRes.status).toBe(401);
      expect(existingRes.json.error).toBe(unknownRes.json.error);
      expect(verifySpy).not.toHaveBeenCalled();
    } finally {
      verifySpy.mockRestore();
    }
  });
});
