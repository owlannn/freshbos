// #909: one Stripe charge pays several invoices in the client portal, and an invoice deleted while
// the client is in Checkout has its part kept as the client's credit. A refund of that charge comes
// off the credit first, then the invoices' payments, once. The client gets one email for it, with the
// whole amount and what it came off (#915). Fictional data only.
import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../db/schema";
import { deliverNotificationEmails } from "./notifications/notification-emails";
import { createTypedResource } from "./repositories/resources";
import { configureEmailBinding } from "./services/email-service";
import { writeSettingsSection } from "./settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

const WEBHOOK_SECRET = "whsec_shared_909";
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureEmailBinding(null);
  vi.unstubAllGlobals();
});

async function setup() {
  const t = createTestApp({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: WEBHOOK_SECRET });
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  writeSettingsSection(t.db, "payments", { stripe: true });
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
  const webhook = async (type: string, object: Record<string, unknown>) => {
    const event = { id: `evt_${++eventCount}`, type, data: { object } };
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET)
      .update(`${ts}.${JSON.stringify(event)}`)
      .digest("hex");
    const res = await t.request("POST", "/api/webhooks/stripe", event, {
      "Stripe-Signature": `t=${ts},v1=${sig}`,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    return res;
  };
  const refunds: Array<Record<string, any>> = [];
  const created = Math.floor(Date.now() / 1000);
  const addRefund = (amount: number, status = "succeeded", metadata = {}) => {
    const refund = {
      id: `re_${refunds.length + 1}`,
      object: "refund",
      amount,
      currency: "usd",
      payment_intent: "pi_1",
      status,
      reason: null,
      created: created + refunds.length,
      metadata,
    };
    refunds.push(refund);
    return refund;
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (new URL(String(url)).pathname !== "/v1/refunds")
        return Response.json({ error: { message: "Unexpected request" } }, { status: 400 });
      if (init?.method === "POST") {
        const params = new URLSearchParams(String(init.body));
        return Response.json(
          addRefund(Number(params.get("amount")), "succeeded", {
            bosbooks_payment_source_id: params.get("metadata[bosbooks_payment_source_id]"),
          }),
        );
      }
      return Response.json({ object: "list", has_more: false, data: [...refunds].reverse() });
    }),
  );
  /** Stripe's event for the charge, with the refunds made so far. */
  const chargeRefunded = () =>
    webhook("charge.refunded", { id: "ch_1", object: "charge", payment_intent: "pi_1" });
  const refundInStripe = (amount: number, status?: string) => {
    addRefund(amount, status);
    return chargeRefunded();
  };
  /** One charge for invoices of these amounts; the ones listed are deleted before it completes. */
  const payTogether = async (amounts: string[], deleted: number[]) => {
    const ids = amounts.map(invoice);
    for (const i of deleted)
      expect((await t.request("DELETE", `/api/resources/invoices/${ids[i]}`)).status).toBe(200);
    await webhook("checkout.session.completed", {
      id: "cs_1",
      payment_status: "paid",
      amount_total: amounts.reduce((sum, a) => sum + Math.round(Number(a) * 100), 0),
      currency: "usd",
      payment_intent: "pi_1",
      metadata: {
        bosbooks_kind: "portal_invoices",
        client_source_id: client.sourceId,
        invoice_count: String(amounts.length),
        ...Object.fromEntries(amounts.map((a, i) => [`inv_${i}`, `${a}:${ids[i]}`])),
      },
    });
    return ids;
  };
  const credits = () =>
    t.db
      .select()
      .from(schema.creditNotes)
      .orderBy(schema.creditNotes.id)
      .all()
      .map((c) => c.remainingAmount);
  const paymentOf = (invoiceSourceId: string) =>
    t.db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.invoiceSourceId, invoiceSourceId))
      .get()!;
  const outstanding = (sourceId: string) =>
    t.db.select().from(schema.invoices).where(eq(schema.invoices.sourceId, sourceId)).get()!
      .outstanding;
  const events = (type: string) =>
    t.db
      .select()
      .from(schema.appEvents)
      .all()
      .filter((e) => e.type === type)
      .map((e) => e.payloadJson as Record<string, unknown>);
  const useCredit = async (amount: string) => {
    const cn = t.db.select().from(schema.creditNotes).get()!;
    const res = await t.request(
      "POST",
      `/api/resources/invoices/${invoice(amount)}/actions/apply_credit`,
      { creditNoteSourceId: cn.sourceId, amount },
    );
    expect(res.status, JSON.stringify(res.json)).toBe(200);
  };
  /** Turns email on, and returns what is sent from then on. */
  const mailbox = async () => {
    const sent: Array<{ to: string; subject: string; text: string }> = [];
    configureEmailBinding({
      send: async (m) => {
        sent.push({ to: m.to.join(","), subject: m.subject, text: String(m.text ?? "") });
        return { messageId: `<m${sent.length}@example.com>` };
      },
    });
    writeSettingsSection(t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
    return async () => {
      await deliverNotificationEmails({ db: t.db, sqlite: t.sqlite });
      return sent;
    };
  };
  const numberOf = (sourceId: string) =>
    t.db.select().from(schema.invoices).where(eq(schema.invoices.sourceId, sourceId)).get()!
      .invoiceNumber!;
  const creditNumbers = () =>
    t.db
      .select()
      .from(schema.creditNotes)
      .orderBy(schema.creditNotes.id)
      .all()
      .map((c) => c.creditNumber!);
  return {
    t,
    client,
    mailbox,
    numberOf,
    creditNumbers,
    webhook,
    refunds,
    addRefund,
    chargeRefunded,
    refundInStripe,
    payTogether,
    credits,
    paymentOf,
    outstanding,
    events,
    useCredit,
  };
}

describe("a refund of one charge kept partly as the client's credit (#909)", () => {
  it("comes off the credit first, and leaves the invoice that was paid alone", async () => {
    const s = await setup();
    const [a] = await s.payTogether(["100.00", "50.00"], [1]);
    expect(s.credits()).toEqual(["50.00"]);
    await s.refundInStripe(3000);
    expect(s.credits()).toEqual(["20.00"]);
    expect(s.paymentOf(a).amount).toBe("100.00");
    expect(s.outstanding(a)).toBe("0.00");
    expect(s.events("payments.refunded")).toEqual([
      expect.objectContaining({ amount: 30, refundId: "re_1", source: "stripe" }),
    ]);
    expect(s.events("payments.refund_not_applied")).toHaveLength(0);
  });

  it("shares a full refund between the credit and the invoice, once", async () => {
    const s = await setup();
    const [a] = await s.payTogether(["100.00", "50.00"], [1]);
    await s.refundInStripe(15000);
    const check = () => {
      expect(s.credits()).toEqual(["0.00"]);
      expect(s.paymentOf(a).amount).toBe("0.00");
      expect(s.outstanding(a)).toBe("100.00");
      expect(s.events("payments.refunded")).toHaveLength(2);
      expect(s.events("payments.refund_not_applied")).toHaveLength(0);
    };
    check();
    // Stripe sends refund.updated for the same refund, and the charge again.
    await s.webhook("refund.updated", s.refunds[0]);
    await s.chargeRefunded();
    check();
  });

  it("takes a second refund from where the first one stopped", async () => {
    const s = await setup();
    const [a] = await s.payTogether(["100.00", "50.00"], [1]);
    await s.refundInStripe(3000);
    await s.refundInStripe(6000);
    expect(s.credits()).toEqual(["0.00"]);
    expect(s.paymentOf(a).amount).toBe("60.00");
    expect(s.outstanding(a)).toBe("40.00");
  });

  it("uses every credit the charge was kept as, in the order it paid the invoices", async () => {
    const s = await setup();
    const [, b] = await s.payTogether(["40.00", "100.00", "50.00"], [0, 2]);
    expect(s.credits()).toEqual(["40.00", "50.00"]);
    await s.refundInStripe(6000);
    expect(s.credits()).toEqual(["0.00", "30.00"]);
    expect(s.paymentOf(b).amount).toBe("100.00");
    expect(s.events("payments.refund_not_applied")).toHaveLength(0);
  });

  it("uses every credit when no invoice took the charge", async () => {
    const s = await setup();
    await s.payTogether(["40.00", "50.00"], [0, 1]);
    await s.refundInStripe(6000);
    expect(s.credits()).toEqual(["0.00", "30.00"]);
    await s.chargeRefunded();
    expect(s.credits()).toEqual(["0.00", "30.00"]);
    expect(s.events("payments.refund_not_applied")).toHaveLength(0);
  });

  it("gives the credit and the payment back when the refund fails afterwards", async () => {
    const s = await setup();
    const [a] = await s.payTogether(["100.00", "50.00"], [1]);
    await s.refundInStripe(8000);
    expect(s.credits()).toEqual(["0.00"]);
    expect(s.paymentOf(a).amount).toBe("70.00");
    s.refunds[0].status = "failed";
    await s.webhook("refund.failed", s.refunds[0]);
    await s.webhook("refund.updated", s.refunds[0]);
    expect(s.credits()).toEqual(["50.00"]);
    expect(s.paymentOf(a).amount).toBe("100.00");
    expect(s.outstanding(a)).toBe("0.00");
  });

  it("keeps a pending refund's split until it goes through", async () => {
    const s = await setup();
    const [a] = await s.payTogether(["100.00", "50.00"], [1]);
    await s.refundInStripe(8000, "pending");
    expect(s.credits()).toEqual(["50.00"]);
    expect(s.paymentOf(a).amount).toBe("100.00");
    // A second refund meanwhile: the credit is spoken for, so it comes off the invoice.
    await s.refundInStripe(1000);
    expect(s.credits()).toEqual(["50.00"]);
    expect(s.paymentOf(a).amount).toBe("90.00");
    s.refunds[0].status = "succeeded";
    await s.webhook("refund.updated", s.refunds[0]);
    expect(s.credits()).toEqual(["0.00"]);
    expect(s.paymentOf(a).amount).toBe("60.00");
    expect(s.events("payments.refund_not_applied")).toHaveLength(0);
  });

  it("frees the credit a pending refund held when that refund fails", async () => {
    const s = await setup();
    const [a] = await s.payTogether(["100.00", "50.00"], [1]);
    await s.refundInStripe(5000, "pending");
    s.refunds[0].status = "failed";
    await s.webhook("refund.failed", s.refunds[0]);
    await s.refundInStripe(2000);
    expect(s.credits()).toEqual(["30.00"]);
    expect(s.paymentOf(a).amount).toBe("100.00");
  });

  it("tells the owner when a pending refund's credit was used before it went through", async () => {
    const s = await setup();
    const [a] = await s.payTogether(["100.00", "50.00"], [1]);
    await s.refundInStripe(5000, "pending");
    await s.useCredit("30.00");
    s.refunds[0].status = "succeeded";
    await s.webhook("refund.updated", s.refunds[0]);
    expect(s.credits()).toEqual(["0.00"]);
    expect(s.paymentOf(a).amount).toBe("100.00");
    await s.chargeRefunded();
    const told = s.events("payments.refund_not_applied");
    expect(told).toHaveLength(1);
    expect(String(told[0].message)).toMatch(/30\.00 USD/);
  });

  it("tells the owner only about what neither the credit nor the invoice could take", async () => {
    const s = await setup();
    const [a] = await s.payTogether(["100.00", "50.00"], [1]);
    await s.useCredit("20.00");
    await s.refundInStripe(15000);
    expect(s.credits()).toEqual(["0.00"]);
    expect(s.paymentOf(a).amount).toBe("0.00");
    const told = s.events("payments.refund_not_applied");
    expect(told).toHaveLength(1);
    expect(String(told[0].message)).toMatch(/ 20\.00 USD/);
    await s.chargeRefunded();
    expect(s.events("payments.refund_not_applied")).toHaveLength(1);
  });

  it("leaves the credit alone when the invoice's payment is refunded in BosBooks", async () => {
    const s = await setup();
    const [a] = await s.payTogether(["100.00", "50.00"], [1]);
    const res = await s.t.request("POST", `/api/payments/${s.paymentOf(a).sourceId}/refund`, {
      amount: "70.00",
      requestId: "req-shared-909",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    await s.chargeRefunded();
    expect(s.credits()).toEqual(["50.00"]);
    expect(s.paymentOf(a).amount).toBe("30.00");
  });

  it("takes it off the credit too when the refund form sees it before the webhook", async () => {
    const s = await setup();
    const [a] = await s.payTogether(["100.00", "50.00"], [1]);
    s.addRefund(6000);
    const info = await s.t.request("GET", `/api/payments/${s.paymentOf(a).sourceId}/refund`);
    expect(info.json.data).toMatchObject({ refunded: "10.00", refundable: "90.00" });
    expect(s.credits()).toEqual(["0.00"]);
    await s.chargeRefunded();
    expect(s.credits()).toEqual(["0.00"]);
    expect(s.paymentOf(a).amount).toBe("90.00");
  });

  it("changes neither the credit nor the payment in locked books, and records it once unlocked", async () => {
    const s = await setup();
    const [a] = await s.payTogether(["100.00", "50.00"], [1]);
    writeSettingsSection(s.t.db, "accounting", { financialLockDate: "2999-12-31" });
    await s.refundInStripe(8000);
    expect(s.credits()).toEqual(["50.00"]);
    expect(s.paymentOf(a).amount).toBe("100.00");
    expect(s.events("payments.refunded")).toHaveLength(0);
    expect(s.events("payments.refund_not_applied")).toHaveLength(1);
    writeSettingsSection(s.t.db, "accounting", { financialLockDate: "" });
    await s.webhook("refund.updated", s.refunds[0]);
    expect(s.credits()).toEqual(["0.00"]);
    expect(s.paymentOf(a).amount).toBe("70.00");
  });

  it("skips a credit that was deleted", async () => {
    const s = await setup();
    const [a] = await s.payTogether(["100.00", "50.00"], [1]);
    const cn = s.t.db.select().from(schema.creditNotes).get()!;
    expect((await s.t.request("DELETE", `/api/resources/creditNotes/${cn.sourceId}`)).status).toBe(
      200,
    );
    await s.refundInStripe(3000);
    expect(s.paymentOf(a).amount).toBe("70.00");
  });
});

describe("the client's email about a refund that was split (#915)", () => {
  it("is one email with the whole amount, and what came off each invoice", async () => {
    const s = await setup();
    const ids = await s.payTogether(["100.00", "50.00"], []);
    const [a, b] = ids.map(s.numberOf);
    const sent = await s.mailbox();
    await s.refundInStripe(12000);
    await s.webhook("refund.updated", s.refunds[0]);
    await s.chargeRefunded();
    const emails = await sent();
    expect(emails).toHaveLength(1);
    expect(emails[0].to).toBe("ap@acme.example.com");
    expect(emails[0].subject).toBe(`${TEST_BUSINESS.name} has refunded $120.00`);
    expect(emails[0].text).toContain(
      `has refunded $120.00 of your payment for invoices ${a}, ${b} on`,
    );
    expect(emails[0].text).toContain(`Invoice #${a}: $100.00\nInvoice #${b}: $20.00\n`);
  });

  it("lists the credit it came off too", async () => {
    const s = await setup();
    const ids = await s.payTogether(["100.00", "50.00"], [1]);
    const [a, b] = ids.map(s.numberOf);
    const [credit] = s.creditNumbers();
    const sent = await s.mailbox();
    await s.refundInStripe(12000);
    const emails = await sent();
    expect(emails).toHaveLength(1);
    expect(emails[0].subject).toBe(`${TEST_BUSINESS.name} has refunded $120.00`);
    expect(emails[0].text).toContain(`$120.00 of your payment for invoices ${a}, ${b} on`);
    expect(emails[0].text).toContain(
      `Invoice #${a}: $70.00\nOverpayment credit #${credit}: $50.00\n`,
    );
  });

  it("lists every credit when no invoice took the charge", async () => {
    const s = await setup();
    await s.payTogether(["40.00", "50.00"], [0, 1]);
    const [first, second] = s.creditNumbers();
    const sent = await s.mailbox();
    await s.refundInStripe(6000);
    const emails = await sent();
    expect(emails).toHaveLength(1);
    expect(emails[0].subject).toBe(`${TEST_BUSINESS.name} has refunded $60.00`);
    expect(emails[0].text).toContain(
      `Overpayment credit #${first}: $40.00\nOverpayment credit #${second}: $20.00\n`,
    );
  });

  it("says the whole amount when part of it couldn't be taken off anything", async () => {
    const s = await setup();
    await s.payTogether(["100.00", "50.00"], [1]);
    await s.useCredit("50.00");
    const sent = await s.mailbox();
    await s.refundInStripe(15000);
    const emails = (await sent()).filter((m) => m.to === "ap@acme.example.com");
    expect(emails.map((m) => m.subject)).toEqual([`${TEST_BUSINESS.name} has refunded $150.00`]);
    expect(emails[0].text).not.toContain("Invoice #");
  });

  it("is sent once a pending refund goes through, with the whole amount", async () => {
    const s = await setup();
    await s.payTogether(["100.00", "50.00"], [1]);
    const sent = await s.mailbox();
    await s.refundInStripe(12000, "pending");
    expect(await sent()).toHaveLength(0);
    s.refunds[0].status = "succeeded";
    await s.webhook("refund.updated", s.refunds[0]);
    expect((await sent()).map((m) => m.subject)).toEqual([
      `${TEST_BUSINESS.name} has refunded $120.00`,
    ]);
  });

  it("lists nothing when the refund came off one invoice", async () => {
    const s = await setup();
    await s.payTogether(["100.00", "50.00"], []);
    const sent = await s.mailbox();
    await s.refundInStripe(3000);
    const emails = await sent();
    expect(emails.map((m) => m.subject)).toEqual([`${TEST_BUSINESS.name} has refunded $30.00`]);
    expect(emails[0].text).not.toContain("Invoice #");
  });

  it("is in the client's language", async () => {
    const s = await setup();
    const ids = await s.payTogether(["100.00", "50.00"], [1]);
    const [credit] = s.creditNumbers();
    const sent = await s.mailbox();
    s.t.db.update(schema.clients).set({ language: "fr" }).run();
    await s.refundInStripe(6000);
    expect((await sent())[0].text).toMatch(
      new RegExp(`Facture n° ${s.numberOf(ids[0])}.*10,00.*\\n.* n° ${credit}.*50,00`),
    );
  });

  it("fills the business's own template, and leaves the list out of it when there is none", async () => {
    const s = await setup();
    const ids = await s.payTogether(["100.00", "50.00"], [1]);
    const [credit] = s.creditNumbers();
    const sent = await s.mailbox();
    const emails = {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
      templates: {
        refund: {
          subject: "{{refund_amount}} back",
          body: "We refunded:\n{{refund_breakdown}}\nBye",
        },
      },
    };
    writeSettingsSection(s.t.db, "emails", emails);
    await s.refundInStripe(6000);
    await s.refundInStripe(3000);
    expect((await sent()).map((m) => [m.subject, m.text])).toEqual([
      [
        "$60.00 back",
        `We refunded:\nInvoice #${s.numberOf(ids[0])}: $10.00\nOverpayment credit #${credit}: $50.00\nBye`,
      ],
      ["$30.00 back", "We refunded:\nBye"],
    ]);
  });
});
