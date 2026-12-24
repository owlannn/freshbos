/**
 * A Checkout payment made by bank debit is recorded as ACH or Bank Transfer, not Credit Card (#1224).
 */
import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { refundMethodOf } from "../ops/payment-refunds";
import { runReport } from "../repositories/reports";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

const WEBHOOK_SECRET = "whsec_test";
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  vi.unstubAllGlobals();
});

type FakeIntent = {
  chargeType?: string;
  pmType?: string;
  types?: string[];
  status?: number;
};

/** Stripe's PaymentIntents, as far as recording a Checkout payment reads them. */
function fakeStripe(intent: FakeIntent) {
  const calls: Array<{ method: string; path: string }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const method = init?.method ?? "GET";
      calls.push({ method, path: u.pathname });
      const pi = u.pathname.match(/^\/v1\/payment_intents\/([^/]+)$/);
      if (method === "GET" && pi) {
        if (intent.status) {
          return Response.json({ error: { message: "Stripe is down" } }, { status: intent.status });
        }
        const type = intent.chargeType ?? intent.pmType ?? "card";
        return Response.json({
          id: pi[1],
          customer: "cus_1",
          payment_method: { id: "pm_1", type: intent.pmType ?? type },
          payment_method_types: intent.types ?? [type],
          ...(intent.chargeType === undefined
            ? {}
            : {
                latest_charge: {
                  id: "ch_1",
                  payment_method_details: { type: intent.chargeType },
                },
              }),
        });
      }
      return Response.json({ error: { message: "Unexpected request" } }, { status: 400 });
    }),
  );
  return { calls };
}

async function setup() {
  const t = createTestApp({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: WEBHOOK_SECRET });
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  writeSettingsSection(t.db, "payments", { stripe: true });
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Globex",
      email: "jane@example.com",
    })
  ).json.data;
  const invoice = async () =>
    (
      await t.request("POST", "/api/resources/invoices", {
        clientSourceId: client.sourceId,
        status: "sent",
        createDate: "2027-01-01",
        dueDate: "2099-01-31",
        lines: [{ name: "Consulting", qty: 1, unitCost: 1000 }],
      })
    ).json.data;
  const webhook = async (event: Record<string, unknown>) => {
    const raw = JSON.stringify(event);
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${raw}`).digest("hex");
    const res = await t.request("POST", "/api/webhooks/stripe", event, {
      "Stripe-Signature": `t=${ts},v1=${sig}`,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
  };
  const paymentsOf = (invoiceSourceId: string) =>
    t.db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.invoiceSourceId, invoiceSourceId))
      .all()
      .filter((p) => p.visibilityState === 0);
  return { t, client, invoice, webhook, paymentsOf };
}

/** The `checkout.session.completed` event for an invoice Checkout. */
function invoicePaid(
  invoiceSourceId: string,
  opts: { methods?: string[]; paymentIntent?: string; tip?: number } = {},
) {
  return {
    id: `evt_${invoiceSourceId}`,
    type: "checkout.session.completed",
    data: {
      object: {
        id: `cs_${invoiceSourceId}`,
        payment_status: "paid",
        amount_total: 100000 + (opts.tip ?? 0) * 100,
        currency: "usd",
        payment_intent: opts.paymentIntent ?? `pi_${invoiceSourceId}`,
        ...(opts.methods ? { payment_method_types: opts.methods } : {}),
        metadata: {
          bosbooks_kind: "invoice",
          bosbooks_business: "primary",
          invoice_source_id: invoiceSourceId,
          ...(opts.tip ? { tip_amount: opts.tip.toFixed(2) } : {}),
        },
      },
    },
  };
}

describe("Checkout bank debits are recorded as bank payments (#1224)", () => {
  it("records an ACSS pre-authorized debit as Bank Transfer", async () => {
    const s = await setup();
    const stripe = fakeStripe({ chargeType: "acss_debit", types: ["card", "acss_debit"] });
    const inv = await s.invoice();
    await s.webhook(invoicePaid(inv.sourceId, { methods: ["card", "acss_debit"] }));
    const [payment] = s.paymentsOf(inv.sourceId);
    expect(payment.type).toBe("Bank Transfer");
    expect(refundMethodOf(payment, [])).toBe("bank");
    expect(stripe.calls).toContainEqual({
      method: "GET",
      path: `/v1/payment_intents/pi_${inv.sourceId}`,
    });
  });

  it("records an ACH debit as ACH", async () => {
    const s = await setup();
    fakeStripe({ chargeType: "us_bank_account", types: ["us_bank_account"] });
    const inv = await s.invoice();
    await s.webhook(invoicePaid(inv.sourceId, { methods: ["us_bank_account"] }));
    expect(s.paymentsOf(inv.sourceId)[0].type).toBe("ACH");
  });

  it.each([
    ["us_bank_account", "ACH"],
    ["acss_debit", "Bank Transfer"],
    ["card", "Credit Card"],
  ])("records the tip on a %s payment as %s too", async (method, type) => {
    const s = await setup();
    fakeStripe({ chargeType: method, types: [method] });
    const inv = await s.invoice();
    await s.webhook(invoicePaid(inv.sourceId, { methods: [method], tip: 10 }));
    expect(s.paymentsOf(inv.sourceId)[0].type).toBe(type);
    expect(s.t.db.select().from(schema.otherIncomes).all()).toMatchObject([
      { categoryName: "Tips", paymentType: type },
    ]);
    const report = runReport(s.t.db, "payments-collected", {
      start: "2000-01-01",
      end: "2099-12-31",
      paymentMethod: type,
    });
    const amounts = report.rows.filter((row) => row.kind === "line").map((row) => row.cells[5]);
    expect(amounts).toHaveLength(2);
    expect(amounts).toEqual(expect.arrayContaining([1000, 10]));
  });

  it("reads the PaymentIntent's method when the charge isn't there yet", async () => {
    const s = await setup();
    fakeStripe({ pmType: "acss_debit", types: ["card", "acss_debit"] });
    const inv = await s.invoice();
    await s.webhook(invoicePaid(inv.sourceId, { methods: ["card", "acss_debit"] }));
    expect(s.paymentsOf(inv.sourceId)[0].type).toBe("Bank Transfer");
  });

  it("keeps a card payment as Credit Card without asking Stripe for the PaymentIntent", async () => {
    const s = await setup();
    const stripe = fakeStripe({ chargeType: "card", types: ["card"] });
    const inv = await s.invoice();
    await s.webhook(invoicePaid(inv.sourceId, { methods: ["card"] }));
    expect(s.paymentsOf(inv.sourceId)[0].type).toBe("Credit Card");
    expect(stripe.calls).toEqual([]);
  });

  it("still records the payment as Credit Card when the PaymentIntent lookup fails", async () => {
    const s = await setup();
    fakeStripe({ status: 500 });
    const inv = await s.invoice();
    await s.webhook(invoicePaid(inv.sourceId, { methods: ["card", "acss_debit"] }));
    expect(s.paymentsOf(inv.sourceId)[0].type).toBe("Credit Card");
  });

  it("records a portal Checkout paid by ACH as ACH", async () => {
    const s = await setup();
    fakeStripe({ chargeType: "us_bank_account", types: ["card", "us_bank_account"] });
    const inv = await s.invoice();
    await s.webhook({
      id: "evt_portal",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_portal",
          payment_status: "paid",
          amount_total: 100000,
          currency: "usd",
          payment_intent: "pi_portal",
          payment_method_types: ["card", "us_bank_account"],
          metadata: {
            bosbooks_kind: "portal_invoices",
            bosbooks_business: "primary",
            client_source_id: s.client.sourceId,
            invoice_count: "1",
            inv_0: `1000.00:${inv.sourceId}`,
          },
        },
      },
    });
    expect(s.paymentsOf(inv.sourceId)[0].type).toBe("ACH");
  });

  it("records a checkout link paid by ACSS debit as Bank Transfer", async () => {
    const s = await setup();
    fakeStripe({ chargeType: "acss_debit", types: ["card", "acss_debit"] });
    s.t.db
      .insert(schema.checkoutLinks)
      .values({
        sourceId: "cl1",
        name: "Workshop",
        amount: "40.00",
        totalCollected: "0",
        paymentsCount: 0,
        rawJson: {},
      })
      .run();
    await s.webhook({
      id: "evt_link",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_link",
          payment_status: "paid",
          amount_total: 4000,
          currency: "usd",
          payment_intent: "pi_link",
          payment_method_types: ["card", "acss_debit"],
          customer_details: { email: "sam@example.com", name: "Sam Lee" },
          metadata: {
            bosbooks_kind: "checkout_link",
            bosbooks_business: "primary",
            checkout_link_source_id: "cl1",
            base_amount: "40.00",
            tip_amount: "0",
          },
        },
      },
    });
    const payments = s.t.db
      .select()
      .from(schema.payments)
      .all()
      .filter((p) => p.visibilityState === 0);
    expect(payments.map((p) => p.type)).toEqual(["Bank Transfer"]);
  });
});
