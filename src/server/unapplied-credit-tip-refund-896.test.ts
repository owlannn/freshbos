// #896: an invoice deleted (or put in another currency) while the client is in Checkout. The
// payment becomes the client's credit, its tip with it: the tip isn't Tips income on an invoice that
// no longer takes it. A refund of that charge in Stripe's dashboard comes off the credit, once, and
// what's more than is left of the credit is told to the owner. Fictional data only.
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../db/schema";
import { createTypedResource } from "./repositories/resources";
import { writeSettingsSection } from "./settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

const WEBHOOK_SECRET = "whsec_credit_896";
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  vi.unstubAllGlobals();
});

async function setup() {
  const t = createTestApp({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: WEBHOOK_SECRET });
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  writeSettingsSection(t.db, "payments", { stripe: true });
  writeSettingsSection(t.db, "payment-options", { allowTips: true });
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Acme Inc.",
      email: "ap@acme.example.com",
      currencyCode: "USD",
    })
  ).json.data;
  const invoice = (amount: string) =>
    String(
      (
        createTypedResource(t.db, "invoices", {
          clientSourceId: client.sourceId,
          currencyCode: "USD",
          status: "sent",
          createDate: "2026-01-01",
          dueDate: "2099-01-31",
          lines: [{ name: "Consulting", qty: 1, unitCost: amount }],
        }) as Record<string, unknown>
      ).sourceId,
    );
  let eventCount = 0;
  const webhook = (type: string, object: Record<string, unknown>) => {
    const event = { id: `evt_${++eventCount}`, type, data: { object } };
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET)
      .update(`${ts}.${JSON.stringify(event)}`)
      .digest("hex");
    return t.request("POST", "/api/webhooks/stripe", event, {
      "Stripe-Signature": `t=${ts},v1=${sig}`,
    });
  };
  const refunds: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL) => {
      const u = new URL(String(url));
      if (u.pathname === "/v1/refunds")
        return Response.json({ object: "list", has_more: false, data: [...refunds].reverse() });
      return Response.json({ error: { message: "Unexpected request" } }, { status: 400 });
    }),
  );
  const refundInStripe = async (amount: number, status = "succeeded") => {
    refunds.push({
      id: `re_${refunds.length + 1}`,
      object: "refund",
      amount,
      currency: "usd",
      payment_intent: "pi_1",
      status,
      reason: null,
      created: Math.floor(Date.now() / 1000),
      metadata: {},
    });
    const res = await webhook("charge.refunded", {
      id: "ch_1",
      object: "charge",
      payment_intent: "pi_1",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    return res;
  };
  const credit = () => t.db.select().from(schema.creditNotes).get()!;
  const tips = () => t.db.select().from(schema.otherIncomes).all();
  const events = (type: string) =>
    t.db
      .select()
      .from(schema.appEvents)
      .all()
      .filter((e) => e.type === type)
      .map((e) => e.payloadJson as Record<string, unknown>);
  return { t, client, invoice, webhook, refunds, refundInStripe, credit, tips, events };
}

/** A $100.00 invoice paid in Checkout with a $10.00 tip, deleted before Checkout completed. */
async function paidAfterDelete(s: Awaited<ReturnType<typeof setup>>) {
  const inv = s.invoice("100.00");
  expect((await s.t.request("DELETE", `/api/resources/invoices/${inv}`)).status).toBe(200);
  const paid = await s.webhook("checkout.session.completed", {
    id: "cs_1",
    payment_status: "paid",
    amount_total: 11000,
    currency: "usd",
    payment_intent: "pi_1",
    metadata: {
      freshbos_kind: "invoice",
      freshbos_business: "primary",
      invoice_source_id: inv,
      tip_amount: "10.00",
    },
  });
  expect(paid.status, JSON.stringify(paid.json)).toBe(200);
  return inv;
}

describe("a Checkout payment kept as the client's credit (#896)", () => {
  it("keeps its tip in the credit, not as Tips income on the deleted invoice", async () => {
    const s = await setup();
    await paidAfterDelete(s);
    expect(s.tips()).toHaveLength(0);
    expect(s.credit()).toMatchObject({ amount: "110.00", remainingAmount: "110.00" });
    expect(s.events("payments.recorded_as_credit")[0]).toMatchObject({ amount: "110.00" });
  });

  it("still books the tip as Tips income when the invoice takes the payment", async () => {
    const s = await setup();
    const inv = s.invoice("100.00");
    const paid = await s.webhook("checkout.session.completed", {
      id: "cs_1",
      payment_status: "paid",
      amount_total: 11000,
      currency: "usd",
      payment_intent: "pi_1",
      metadata: {
        freshbos_kind: "invoice",
        freshbos_business: "primary",
        invoice_source_id: inv,
        tip_amount: "10.00",
      },
    });
    expect(paid.status).toBe(200);
    expect(s.tips().map((r) => r.amount)).toEqual(["10.00"]);
    expect(s.t.db.select().from(schema.payments).get()).toMatchObject({ amount: "100.00" });
    expect(s.t.db.select().from(schema.creditNotes).all()).toHaveLength(0);
  });

  it("takes a refund made in Stripe off the credit, once", async () => {
    const s = await setup();
    await paidAfterDelete(s);
    await s.refundInStripe(4000);
    expect(s.credit()).toMatchObject({ amount: "110.00", remainingAmount: "70.00" });
    // Stripe sends refund.updated and the event again: still once.
    expect((await s.webhook("refund.updated", s.refunds[0])).status).toBe(200);
    await s.webhook("charge.refunded", { id: "ch_1", object: "charge", payment_intent: "pi_1" });
    expect(s.credit()).toMatchObject({ remainingAmount: "70.00" });
    expect(s.events("payments.refunded")).toHaveLength(1);
    expect(s.events("payments.refunded")[0]).toMatchObject({
      amount: 40,
      creditNoteSourceId: s.credit().sourceId,
      source: "stripe",
    });
  });

  it("gives the credit back when Stripe's refund fails afterwards", async () => {
    const s = await setup();
    await paidAfterDelete(s);
    await s.refundInStripe(4000);
    expect(s.credit()).toMatchObject({ remainingAmount: "70.00" });
    s.refunds[0].status = "failed";
    await s.webhook("refund.failed", s.refunds[0]);
    expect(s.credit()).toMatchObject({ remainingAmount: "110.00" });
  });

  it("tells the owner about what's more than is left of the credit", async () => {
    const s = await setup();
    await paidAfterDelete(s);
    // 100.00 of the credit pays another invoice.
    const other = s.invoice("100.00");
    const applied = await s.t.request(
      "POST",
      `/api/resources/invoices/${other}/actions/apply_credit`,
      { creditNoteSourceId: s.credit().sourceId, amount: "100.00" },
    );
    expect(applied.status, JSON.stringify(applied.json)).toBe(200);
    await s.refundInStripe(4000);
    expect(s.credit()).toMatchObject({ remainingAmount: "0.00" });
    const told = s.events("payments.refund_not_applied");
    expect(told).toHaveLength(1);
    expect(String(told[0].message)).toMatch(/30\.00 USD/);
    // Delivered again: told once.
    await s.webhook("charge.refunded", { id: "ch_1", object: "charge", payment_intent: "pi_1" });
    expect(s.events("payments.refund_not_applied")).toHaveLength(1);
  });
});
