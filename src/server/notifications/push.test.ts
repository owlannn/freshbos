import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTypedResource } from "../repositories/resources";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { deliverPushNotifications, pushesPendingAt } from "./push";
import { base64UrlDecode, base64UrlEncode } from "./web-push";

const WEBHOOK_SECRET = "whsec_test";
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
});

type Push = { url: string; headers: Record<string, string>; body: Uint8Array };

async function deviceKeys() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  return {
    p256dh: base64UrlEncode(raw),
    auth: base64UrlEncode(crypto.getRandomValues(new Uint8Array(16))),
  };
}

async function setup(opts: { status?: number } = {}) {
  const pushes: Push[] = [];
  let status = opts.status ?? 201;
  const t = createTestApp(
    { stripeSecretKey: "sk_test_x", stripeWebhookSecret: WEBHOOK_SECRET },
    {
      fetch: async (url, init) => {
        pushes.push({
          url,
          headers: init!.headers as Record<string, string>,
          body: init!.body as Uint8Array,
        });
        return new Response(null, { status });
      },
    },
  );
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  writeSettingsSection(t.db, "payments", { stripe: true });
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Globex",
      email: "ap@example.com",
    })
  ).json.data as { sourceId: string };
  const invoice = (amount: number) =>
    String(
      (
        createTypedResource(t.db, "invoices", {
          clientSourceId: client.sourceId,
          status: "sent",
          createDate: "2027-01-01",
          dueDate: "2027-01-31",
          lines: [{ name: "Consulting", qty: 1, unitCost: amount }],
        }) as Record<string, unknown>
      ).sourceId,
    );
  const paidOnline = async (invoiceId: string, cents: number, id = "cs_1") => {
    const body = JSON.stringify({
      id: `evt_${id}`,
      type: "checkout.session.completed",
      data: {
        object: {
          id,
          payment_status: "paid",
          amount_total: cents,
          currency: "usd",
          payment_intent: `pi_${id}`,
          metadata: {
            freshbos_kind: "invoice",
            freshbos_business: "primary",
            invoice_source_id: invoiceId,
          },
        },
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${body}`).digest("hex");
    return t.request("POST", "/api/webhooks/stripe", JSON.parse(body), {
      "Stripe-Signature": `t=${ts},v1=${sig}`,
    });
  };
  const subscribe = async (endpoint = "https://fcm.googleapis.com/fcm/send/device-1") =>
    t.request("POST", "/api/auth/push", {
      endpoint,
      keys: await deviceKeys(),
      deviceLabel: "Phone",
    });
  const deliver = () =>
    deliverPushNotifications({
      db: t.db,
      sqlite: t.sqlite,
      appUrl: "https://books.example.com",
      fetch: async (url, init) => {
        pushes.push({
          url,
          headers: init!.headers as Record<string, string>,
          body: init!.body as Uint8Array,
        });
        return new Response(null, { status });
      },
    });
  const queued = () => t.db.select().from(schema.notificationPushes).all();
  return {
    t,
    pushes,
    invoice,
    paidOnline,
    subscribe,
    deliver,
    queued,
    setStatus: (s: number) => (status = s),
  };
}

describe("push subscriptions (Your account)", () => {
  it("makes the VAPID key pair once and keeps it", async () => {
    const s = await setup();
    const first = (await s.t.request("GET", "/api/auth/push")).json as { publicKey: string };
    expect(base64UrlDecode(first.publicKey)).toHaveLength(65);
    const second = (await s.t.request("GET", "/api/auth/push")).json as { publicKey: string };
    expect(second.publicKey).toBe(first.publicKey);
    expect(s.t.db.select().from(schema.webPushKeys).all()).toHaveLength(1);
  });

  it("adds, lists and removes this user's devices", async () => {
    const s = await setup();
    const res = await s.subscribe();
    expect(res.status).toBe(200);
    // The browser re-sends the same subscription: still one device.
    await s.subscribe();
    const list = (await s.t.request("GET", "/api/auth/push")).json as {
      receivesEvents: boolean;
      subscriptions: Array<{ id: string; deviceLabel: string; service: string }>;
    };
    expect(list.receivesEvents).toBe(true);
    expect(list.subscriptions).toEqual([
      expect.objectContaining({ deviceLabel: "Phone", service: "fcm.googleapis.com" }),
    ]);
    const id = list.subscriptions[0].id;
    expect((await s.t.request("DELETE", `/api/auth/push/${id}`)).status).toBe(200);
    expect((await s.t.request("DELETE", `/api/auth/push/${id}`)).status).toBe(404);
  });

  it("refuses endpoints that aren't a browser push service, and bad keys", async () => {
    const s = await setup();
    expect((await s.subscribe("https://169.254.169.254/latest/meta-data")).status).toBe(400);
    const bad = await s.t.request("POST", "/api/auth/push", {
      endpoint: "https://fcm.googleapis.com/fcm/send/x",
      keys: { p256dh: "abc", auth: "def" },
    });
    expect(bad.status).toBe(400);
  });

  it("sends a test push to the user's devices", async () => {
    const s = await setup();
    await s.subscribe();
    const res = await s.t.request("POST", "/api/auth/push/test", {});
    expect(res.json).toMatchObject({ ok: true, results: [{ ok: true }] });
    expect(s.pushes).toHaveLength(1);
    expect(s.pushes[0].url).toBe("https://fcm.googleapis.com/fcm/send/device-1");
    expect(s.pushes[0].headers["Content-Encoding"]).toBe("aes128gcm");
    expect(s.pushes[0].headers.Authorization).toMatch(/^vapid t=/);
  });

  it("removes a device the push service says is gone", async () => {
    const s = await setup({ status: 410 });
    await s.subscribe();
    const res = await s.t.request("POST", "/api/auth/push/test", {});
    expect(res.json).toMatchObject({ ok: false, results: [{ removed: true }] });
    expect(s.t.db.select().from(schema.pushSubscriptions).all()).toHaveLength(0);
  });
});

describe("owner notification events as push", () => {
  it("queues an online payment for each owner device and sends it once, without email set up", async () => {
    const s = await setup();
    await s.subscribe();
    await s.subscribe("https://updates.push.services.mozilla.com/wpush/v2/device-2");
    const inv = s.invoice(100);
    expect((await s.paidOnline(inv, 4000)).status).toBe(200);
    // Stripe retries the event: nothing new is queued.
    await s.paidOnline(inv, 4000);
    const rows = s.queued();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      kind: "payment_received",
      title: expect.stringMatching(/^Globex made a partial payment on invoice /),
      body: "Paid online: $40.00. Amount outstanding: $60.00",
      url: `/invoices/${inv}`,
      status: "pending",
    });
    expect(pushesPendingAt(s.t.db)).not.toBeNull();

    await s.deliver();
    await s.deliver();
    expect(s.pushes).toHaveLength(2);
    expect(s.queued().every((r) => r.status === "sent")).toBe(true);
    expect(pushesPendingAt(s.t.db)).toBeNull();
    // No email provider: no notification emails were queued.
    expect(s.t.db.select().from(schema.notificationEmails).all()).toHaveLength(0);
  });

  it("follows the event's switch in Settings → Notifications", async () => {
    const s = await setup();
    await s.subscribe();
    writeSettingsSection(s.t.db, "notifications", { invoicePaid: false });
    await s.paidOnline(s.invoice(100), 4000);
    expect(s.queued()).toHaveLength(0);
  });

  it("queues nothing when no device is subscribed", async () => {
    const s = await setup();
    await s.paidOnline(s.invoice(100), 4000);
    expect(s.queued()).toHaveLength(0);
  });

  it("retries a busy push service, then gives up", async () => {
    const s = await setup({ status: 503 });
    await s.subscribe();
    await s.paidOnline(s.invoice(100), 4000);
    await s.deliver();
    expect(s.queued()[0]).toMatchObject({ status: "pending", attempts: 1 });
    expect(s.queued()[0].lastError).toContain("503");
  });
});

describe("push subscription lifecycle", () => {
  it("removes the browser's push subscription on sign-out and leaves other devices alone", async () => {
    const s = await setup();
    const device1 = "https://fcm.googleapis.com/fcm/send/device-1";
    const device2 = "https://updates.push.services.mozilla.com/wpush/v2/device-2";
    expect((await s.subscribe(device1)).status).toBe(200);
    expect((await s.subscribe(device2)).status).toBe(200);

    // An unauthenticated logout with someone else's endpoint does not touch their subscription.
    const ownerCookie = s.t.getCookie();
    s.t.setCookie("");
    expect((await s.t.request("POST", "/api/auth/logout", { pushEndpoint: device1 })).status).toBe(
      200,
    );
    expect(s.t.db.select().from(schema.pushSubscriptions).all()).toHaveLength(2);

    // Signing out with device-1 removes only device-1.
    s.t.setCookie(ownerCookie);
    const out = await s.t.request("POST", "/api/auth/logout", { pushEndpoint: device1 });
    expect(out.status).toBe(200);
    expect(out.json).toEqual({ ok: true, authenticated: false });
    const remaining = s.t.db.select().from(schema.pushSubscriptions).all();
    expect(remaining.map((r) => r.endpoint)).toEqual([device2]);

    // Subsequent owner event queues only for device-2.
    await s.paidOnline(s.invoice(100), 4000);
    expect(s.queued()).toHaveLength(1);
    expect(s.queued()[0].subscriptionId).toBe(remaining[0].id);

    // Signing in again and signing out with device-2 removes the last device, so no pushes queue.
    expect(
      (
        await s.t.request("POST", "/api/auth/login", {
          identifier: TEST_OWNER.email,
          password: TEST_OWNER.password,
        })
      ).status,
    ).toBe(200);
    expect((await s.t.request("POST", "/api/auth/logout", { pushEndpoint: device2 })).status).toBe(
      200,
    );
    expect(s.t.db.select().from(schema.pushSubscriptions).all()).toHaveLength(0);
    await s.paidOnline(s.invoice(100), 4000, "cs_2");
    expect(s.queued()).toHaveLength(0);
  });

  it("clears push subscriptions when a team member is archived, suspended or deleted", async () => {
    for (const action of ["archive", "suspend", "delete"] as const) {
      const s = await setup();
      const ownerCookie = s.t.getCookie();
      const invited = await s.t.request("POST", "/api/team-members", {
        firstName: "Sam",
        lastName: "Example",
        email: "sam@example.com",
        role: "admin",
      });
      expect(invited.status).toBe(201);
      const memberId = invited.json.data.userSourceId as string;
      const token = new URL(invited.json.inviteUrl as string).searchParams.get("reset")!;
      s.t.setCookie("");
      expect(
        (
          await s.t.request("POST", "/api/auth/reset-password", {
            token,
            password: "SamsPassword123!",
          })
        ).status,
      ).toBe(200);

      const endpoint = `https://fcm.googleapis.com/fcm/send/sam-${action}`;
      expect((await s.subscribe(endpoint)).status).toBe(200);
      expect(s.t.db.select().from(schema.pushSubscriptions).all()).toHaveLength(1);

      s.t.setCookie(ownerCookie);
      if (action === "delete") {
        expect((await s.t.request("DELETE", `/api/team-members/${memberId}`)).status).toBe(200);
      } else {
        expect(
          (
            await s.t.request("PUT", `/api/team-members/${memberId}`, {
              status: action === "archive" ? "Archived" : "Suspended",
              ...(action === "archive" ? { visibilityState: 1 } : {}),
            })
          ).status,
        ).toBe(200);
      }
      expect(s.t.db.select().from(schema.pushSubscriptions).all()).toHaveLength(0);

      // Restoring/undeleting does not resume old device pushes.
      expect(
        (
          await s.t.request("PUT", `/api/team-members/${memberId}`, {
            status: "Active",
            visibilityState: 0,
          })
        ).status,
      ).toBe(200);
      await s.paidOnline(s.invoice(100), 4000, `cs_${action}`);
      expect(s.queued()).toHaveLength(0);
    }
  });

  it("clears push subscriptions on password reset, change-password, profile password update, and admin set-password", async () => {
    const adminToken = "test-admin-seed-token";
    const t = createTestApp({}, { adminToken });
    apps.push(t);
    expect(
      (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);

    const addSub = async (label: string) =>
      t.request("POST", "/api/auth/push", {
        endpoint: `https://fcm.googleapis.com/fcm/send/${label}`,
        keys: await deviceKeys(),
        deviceLabel: label,
      });

    // reset-password clears push subscriptions.
    expect((await addSub("reset-pw")).status).toBe(200);
    expect(t.db.select().from(schema.pushSubscriptions).all()).toHaveLength(1);
    const ownerId = (
      t.sqlite.prepare("SELECT source_id FROM users WHERE email = ?").get(TEST_OWNER.email) as {
        source_id: string;
      }
    ).source_id;
    const { token: resetToken } = await t.world.directory.client.createUserToken(ownerId, "reset");
    const pw1 = "reset-password-zero-000";
    expect(
      (await t.request("POST", "/api/auth/reset-password", { token: resetToken, password: pw1 }))
        .status,
    ).toBe(200);
    expect(t.db.select().from(schema.pushSubscriptions).all()).toHaveLength(0);

    // change-password clears push subscriptions.
    expect((await addSub("change-pw")).status).toBe(200);
    expect(t.db.select().from(schema.pushSubscriptions).all()).toHaveLength(1);
    const pw2 = "updated-password-one-123";
    expect(
      (
        await t.request("POST", "/api/auth/change-password", {
          currentPassword: pw1,
          newPassword: pw2,
        })
      ).status,
    ).toBe(200);
    expect(t.db.select().from(schema.pushSubscriptions).all()).toHaveLength(0);

    // profile password update clears push subscriptions.
    expect((await addSub("profile-pw")).status).toBe(200);
    expect(t.db.select().from(schema.pushSubscriptions).all()).toHaveLength(1);
    const pw3 = "updated-password-two-456";
    expect(
      (
        await t.request("PUT", "/api/auth/profile", {
          currentPassword: pw2,
          newPassword: pw3,
        })
      ).status,
    ).toBe(200);
    expect(t.db.select().from(schema.pushSubscriptions).all()).toHaveLength(0);

    // admin set-password clears push subscriptions.
    expect((await addSub("admin-pw")).status).toBe(200);
    expect(t.db.select().from(schema.pushSubscriptions).all()).toHaveLength(1);
    expect(
      (
        await t.request(
          "POST",
          "/api/admin/set-password",
          { identifier: TEST_OWNER.email, password: "updated-password-three-789" },
          { Authorization: `Bearer ${adminToken}` },
        )
      ).status,
    ).toBe(200);
    expect(t.db.select().from(schema.pushSubscriptions).all()).toHaveLength(0);
  });
});
