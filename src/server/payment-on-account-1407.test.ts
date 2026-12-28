/**
 * A payment recorded through the API for a client with no invoice (#1407) becomes the client's
 * credit, as an overpayment does: Apply Credit can use it, and the statement, the invoice and the
 * credit agree.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setup() {
  t = createTestApp();
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  const app = t;
  const client = (
    await app.request("POST", "/api/resources/clients", {
      organization: "Acme Inc.",
      currencyCode: "USD",
    })
  ).json.data.sourceId as string;
  const inv = await app.request("POST", "/api/resources/invoices", {
    clientSourceId: client,
    status: "sent",
    createDate: "2026-02-01",
    currencyCode: "USD",
    lines: [{ name: "Work", qty: 1, unitCost: 100 }],
  });
  expect(inv.status).toBe(201);
  const statement = async () =>
    (await app.request("GET", `/api/clients/${client}/statement?format=json`)).json.data;
  return { app, client, invoice: inv.json.data.sourceId as string, statement };
}

describe("a payment with no invoice (#1407)", () => {
  it("refuses to detach a payment without changing what is owed or creating credit", async () => {
    const { app, invoice, statement } = await setup();
    const payment = await app.request("POST", "/api/resources/payments", {
      invoiceSourceId: invoice,
      amount: 40,
      date: "2026-02-10",
    });
    expect(payment.status).toBe(201);
    const path = `/api/resources/payments/${payment.json.data.sourceId}`;
    for (const body of [{ invoiceSourceId: null }, { invoiceSourceId: "" }, { invoiceid: null }]) {
      const res = await app.request("PUT", path, body);
      expect(res.status).toBe(400);
      expect(res.json.error).toMatch(/record it again.*without an invoice/i);
    }
    expect((await app.request("GET", path)).json.data.invoiceSourceId).toBe(invoice);
    const inv = await app.request("GET", `/api/resources/invoices/${invoice}`);
    expect(Number(inv.json.data.outstanding)).toBe(60);
    expect((await statement()).creditBalanceMinor).toBe(0);
  });

  it("becomes credit the client can apply, and the statement stays consistent", async () => {
    const { app, client, invoice, statement } = await setup();
    const res = await app.request("POST", "/api/resources/payments", {
      clientSourceId: client,
      amount: 10,
      date: "2026-02-10",
      type: "Check",
      currencyCode: "USD",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    expect(res.json.recordedAs).toBe("credit");
    const credit = res.json.data;
    expect(credit).toMatchObject({ clientSourceId: client, creditType: "overpayment" });
    expect(Number(credit.amount)).toBe(10);

    // The issue's table: the statement owes $90, the invoice is still $100, and there's $10 to apply.
    let st = await statement();
    expect(st.closingMinor).toBe(9000);
    expect(st.creditBalanceMinor).toBe(1000);
    const row = st.rows.find((r: { kind: string }) => r.kind === "payment");
    expect(row).toMatchObject({ creditMinor: 1000, method: "Check" });
    const inv = (await app.request("GET", `/api/resources/invoices/${invoice}`)).json.data;
    expect(Number(inv.outstanding)).toBe(100);
    // No payment row: the money is the credit, so it isn't counted twice.
    const pays = (await app.request("GET", "/api/resources/payments")).json.data;
    expect(pays).toHaveLength(0);

    const applied = await app.request(
      "POST",
      `/api/resources/invoices/${invoice}/actions/apply_credit`,
      { creditNoteSourceId: credit.sourceId, amount: 10, date: "2026-02-11" },
    );
    expect(applied.status, JSON.stringify(applied.json)).toBe(200);
    const after = (await app.request("GET", `/api/resources/invoices/${invoice}`)).json.data;
    expect(Number(after.outstanding)).toBe(90);
    st = await statement();
    expect(st.closingMinor).toBe(9000);
    expect(st.creditBalanceMinor).toBe(0);
  }, 30_000);

  it("still refuses a payment for a client that doesn't exist, or with no client", async () => {
    const { app } = await setup();
    const missing = await app.request("POST", "/api/resources/payments", {
      clientSourceId: "999999",
      amount: 10,
      currencyCode: "USD",
    });
    expect(missing.status).toBe(404);
    const none = await app.request("POST", "/api/resources/payments", {
      amount: 10,
      currencyCode: "USD",
    });
    expect(none.status).toBe(400);
    const zero = await app.request("POST", "/api/resources/payments", {
      clientSourceId: "999999",
      amount: 0,
    });
    expect(zero.status).toBe(400);
    const credits = (await app.request("GET", "/api/resources/creditNotes")).json.data;
    expect(credits).toHaveLength(0);
  }, 30_000);
});
