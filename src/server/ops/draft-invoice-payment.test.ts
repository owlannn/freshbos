/**
 * A payment on a draft invoice is refused (#1018): as in FreshBooks, a draft has no Add a Payment,
 * Mark as Paid or Apply Credit; it is sent, or marked sent, first. Deposits are requested on sent
 * invoices, so no deposit flow needs a payment on a draft.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setup(status: "draft" | "sent") {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const client = (await t.request("POST", "/api/resources/clients", { organization: "Acme Inc." }))
    .json.data;
  const invoice = (
    await t.request("POST", "/api/resources/invoices", {
      clientSourceId: client.sourceId,
      status,
      lines: [{ name: "Work", qty: 1, unitCost: 7 }],
    })
  ).json.data;
  const pay = (body: Record<string, unknown> = {}) =>
    t!.request("POST", "/api/resources/payments", {
      invoiceSourceId: invoice.sourceId,
      amount: "7.00",
      type: "Bank Transfer",
      ...body,
    });
  const get = async () =>
    (await t!.request("GET", `/api/resources/invoices/${invoice.sourceId}`)).json.data;
  return { t, client, invoice, pay, get };
}

describe("payments on a draft invoice (#1018)", () => {
  it("are refused with what to do instead", async () => {
    const { pay, get } = await setup("draft");
    const res = await pay();
    expect(res.status).toBe(409);
    expect(res.json.error).toMatch(/Send or mark the invoice as sent first/);
    const inv = await get();
    expect(inv.outstanding).toBe("7.00");
    expect(inv.v3Status).toBe("draft");
    const payments = (await t!.request("GET", "/api/resources/payments")).json.data as unknown[];
    expect(payments).toHaveLength(0);
  });

  it("are recorded once the draft is marked sent", async () => {
    const { t, invoice, pay, get } = await setup("draft");
    expect(
      (
        await t.request("PUT", `/api/resources/invoices/${invoice.sourceId}`, {
          status: "sent",
        })
      ).status,
    ).toBe(200);
    expect((await pay()).status).toBe(201);
    expect((await get()).paymentStatus).toBe("paid");
  });

  it("Mark as Paid twice records one payment: the second sees the balance is gone", async () => {
    const { pay, get } = await setup("sent");
    expect((await pay({ expectedOutstanding: "7.00" })).status).toBe(201);
    const again = await pay({ expectedOutstanding: "7.00" });
    expect(again.status).toBe(409);
    expect(again.json.code).toBe("balance_changed");
    expect(again.json.outstanding).toBe("0.00");
    expect((await get()).outstanding).toBe("0.00");
  });

  it("refuses apply_credit on a draft invoice via invoice action, credit note action, and MCP", async () => {
    const { t, client, invoice, get } = await setup("draft");
    const cn = (
      await t.request("POST", "/api/resources/creditNotes", {
        clientSourceId: client.sourceId,
        amount: "10.00",
      })
    ).json.data;

    // 1. Invoice apply_credit action
    const viaInvoice = await t.request(
      "POST",
      `/api/resources/invoices/${invoice.sourceId}/actions/apply_credit`,
      { creditNoteSourceId: cn.sourceId },
    );
    expect(viaInvoice.status).toBe(409);
    expect(viaInvoice.json.code).toBe("invoice_draft");

    // 2. Credit note apply_credit action
    const viaCredit = await t.request(
      "POST",
      `/api/resources/creditNotes/${cn.sourceId}/actions/apply_credit`,
      { invoiceSourceId: invoice.sourceId },
    );
    expect(viaCredit.status).toBe(409);
    expect(viaCredit.json.code).toBe("invoice_draft");

    // 3. MCP invoice_action
    const { token } = (await t.request("POST", "/api/auth/tokens", { name: "Full Access" })).json;
    const viaMcp = await t.request(
      "POST",
      "/api/mcp",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "invoice_action",
          arguments: {
            sourceId: invoice.sourceId,
            action: "apply_credit",
            data: { creditNoteSourceId: cn.sourceId },
          },
        },
      },
      { Authorization: `Bearer ${token}` },
    );
    expect(viaMcp.json.result.isError).toBe(true);
    expect(viaMcp.json.result.content[0].text).toMatch(/draft/i);

    // Draft and credit note are untouched.
    const inv = await get();
    expect(inv.v3Status).toBe("draft");
    expect(inv.outstanding).toBe("7.00");
    const cnAfter = (await t.request("GET", `/api/resources/creditNotes/${cn.sourceId}`)).json.data;
    expect(cnAfter.remainingAmount).toBe("10.00");

    // Once marked sent, apply_credit succeeds.
    expect(
      (await t.request("PUT", `/api/resources/invoices/${invoice.sourceId}`, { status: "sent" }))
        .status,
    ).toBe(200);
    const ok = await t.request(
      "POST",
      `/api/resources/invoices/${invoice.sourceId}/actions/apply_credit`,
      { creditNoteSourceId: cn.sourceId },
    );
    expect(ok.status).toBe(200);
    expect((await get()).outstanding).toBe("0.00");
  });

  it("refuses moving an existing payment onto a draft invoice via PUT /api/resources/payments/:id", async () => {
    const { t, client, invoice: draft, get } = await setup("draft");
    const sent = (
      await t.request("POST", "/api/resources/invoices", {
        clientSourceId: client.sourceId,
        status: "sent",
        lines: [{ name: "Work", qty: 1, unitCost: 7 }],
      })
    ).json.data;
    const sent2 = (
      await t.request("POST", "/api/resources/invoices", {
        clientSourceId: client.sourceId,
        status: "sent",
        lines: [{ name: "Work", qty: 1, unitCost: 7 }],
      })
    ).json.data;
    const payment = (
      await t.request("POST", "/api/resources/payments", {
        invoiceSourceId: sent.sourceId,
        amount: "7.00",
        type: "Bank Transfer",
      })
    ).json.data;

    // Moving onto a draft is refused with 409 invoice_draft.
    const movedToDraft = await t.request("PUT", `/api/resources/payments/${payment.sourceId}`, {
      invoiceSourceId: draft.sourceId,
    });
    expect(movedToDraft.status).toBe(409);
    expect(movedToDraft.json.code).toBe("invoice_draft");
    expect((await get()).v3Status).toBe("draft");
    expect((await get()).outstanding).toBe("7.00");
    const paymentAfter = (await t.request("GET", `/api/resources/payments/${payment.sourceId}`))
      .json.data;
    expect(paymentAfter.invoiceSourceId).toBe(sent.sourceId);

    // Moving onto another sent invoice still works.
    const movedToSent = await t.request("PUT", `/api/resources/payments/${payment.sourceId}`, {
      invoiceSourceId: sent2.sourceId,
    });
    expect(movedToSent.status).toBe(200);
    expect(movedToSent.json.data.invoiceSourceId).toBe(sent2.sourceId);
  });
});
