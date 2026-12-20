/**
 * Auth hardening (#376): durable sign-in limits, reviewing tokens and apps after a password
 * reset, and telling the old address when the sign-in email changes.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { writeSettingsSection } from "../settings-store";
import { durableRateLimit, purgeExpiredAuthRows } from "../services/auth-store";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { maskEmail } from "./auth";

type App = ReturnType<typeof createTestApp>;
let t: App | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
  configureEmailBinding(null);
  vi.useRealTimers();
});

async function setup() {
  const deferred: Promise<unknown>[] = [];
  t = createTestApp({}, { defer: (p) => void deferred.push(p) });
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
});

describe("sign-in email change", () => {
  it("emails the previous address with the new one masked", async () => {
    const { t, sent, flush } = await setup();
    const res = await t.request("PUT", "/api/auth/profile", {
      email: "jordan.new@example.com",
      currentPassword: TEST_OWNER.password,
    });
    expect(res.status).toBe(200);
    await flush();
    const notice = sent.find((m) => m.subject.includes("sign-in email was changed"));
    expect(notice?.to).toEqual([TEST_OWNER.email]);
    expect(notice?.text).toContain("j***@example.com");
    expect(notice?.text).not.toContain("jordan.new@example.com");
  });

  it("masks addresses", () => {
    expect(maskEmail("jane@example.com")).toBe("j***@example.com");
    expect(maskEmail("bad")).toBe("***");
  });
});
