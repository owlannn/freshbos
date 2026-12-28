/**
 * GET /api/clients/list: the Clients list filtered, sorted, paged and totalled on the server
 * (src/shared/client-list.ts), each client with its balances, and the Sent Emails tab paged too.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { runReport } from "../repositories/reports";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

type Row = {
  sourceId: string;
  organization: string;
  balances: Record<string, Record<string, number>>;
};

describe("Clients list on the server", () => {
  it("pages, searches, filters by balance and sorts by what is owed", async () => {
    t = createTestApp();
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const app = t;
    const ids: string[] = [];
    for (const name of ["Acme Inc.", "Globex Corp.", "Initech", "Umbrella Co.", "Hooli"]) {
      const c = await app.request("POST", "/api/resources/clients", {
        organization: name,
        email: `${name.split(" ")[0].toLowerCase()}@example.com`,
      });
      ids.push(c.json.data.sourceId);
    }
    const invoice = async (client: string, amount: number, status: string, due: string) =>
      app.request("POST", "/api/resources/invoices", {
        clientSourceId: client,
        status,
        createDate: "2020-01-01",
        dueDate: due,
        lines: [{ name: "Work", qty: 1, unitCost: amount }],
      });
    // Acme: 300 overdue. Globex: 100 not yet due. Initech: a 50 draft. Umbrella: a 25 credit.
    await invoice(ids[0], 300, "sent", "2020-02-01");
    await invoice(ids[1], 100, "sent", "2999-01-01");
    await invoice(ids[2], 50, "draft", "2999-01-01");
    await app.request("POST", "/api/resources/creditNotes", {
      clientSourceId: ids[3],
      amount: "25.00",
      date: "2020-01-01",
      credit_type: "prepayment",
    });
    // Hooli is archived.
    await app.request("PUT", `/api/resources/clients/${ids[4]}`, { visibilityState: 2 });

    const list = async (qs: string) =>
      (await app.request("GET", `/api/clients/list?${qs}`)).json.data;
    const page = await list("limit=2&sort=name&dir=asc");
    expect(page.total).toBe(4);
    expect(page.rows.map((r: Row) => r.organization)).toEqual(["Acme Inc.", "Globex Corp."]);
    expect(page.rows[0].contacts).toEqual(expect.any(Array));
    expect(page.rows[0].balances.outstanding).toEqual({ USD: 300000 });
    expect(page.rows[0].balances.overdue).toEqual({ USD: 300000 });
    expect(page.invoiceCounts[ids[0]]).toBe(1);
    expect(page.kpis).toMatchObject({ overdue: 300, outstanding: 400, draft: 50 });
    expect(page.recent).toHaveLength(4);

    expect((await list("q=globex")).rows.map((r: Row) => r.sourceId)).toEqual([ids[1]]);
    expect((await list("email=initech@")).total).toBe(1);
    expect((await list("balanceStatus=overdue")).rows.map((r: Row) => r.sourceId)).toEqual([
      ids[0],
    ]);
    expect((await list("balanceStatus=credit")).rows.map((r: Row) => r.sourceId)).toEqual([ids[3]]);
    expect((await list("balanceStatus=draft")).total).toBe(1);
    expect((await list("balanceStatus=zero")).total).toBe(2);
    expect((await list("view=archived")).rows.map((r: Row) => r.sourceId)).toEqual([ids[4]]);

    const owed = await list("sort=outstanding&dir=desc&limit=2");
    expect(owed.rows.map((r: Row) => r.sourceId)).toEqual([ids[0], ids[1]]);

    const every = await list("all=1");
    expect(every.total).toBe(4);
    expect(every.rows[0]).toMatchObject({ sourceId: expect.any(String), currency: "USD" });
    const whole = await list("all=1&full=1");
    expect(whole.rows[0]).toMatchObject({ rawJson: expect.anything() });
  });

  it("agrees with the balances stored on the client, archived and deleted invoices included", async () => {
    t = createTestApp();
    const app = t;
    await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const id = (await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." }))
      .json.data.sourceId as string;
    const invoice = async (amount: number, status: string, extra: Record<string, unknown> = {}) =>
      (
        await app.request("POST", "/api/resources/invoices", {
          clientSourceId: id,
          status,
          createDate: "2020-01-01",
          dueDate: "2999-01-01",
          lines: [{ name: "Work", qty: 1, unitCost: amount }],
          ...extra,
        })
      ).json.data.sourceId as string;
    const archive = async (invoiceId: string) =>
      expect(
        (await app.request("POST", `/api/resources/invoices/${invoiceId}/actions/archive`, {}))
          .status,
      ).toBe(200);
    await invoice(100, "sent");
    await invoice(7, "draft");
    await invoice(15, "sent", { currencyCode: "EUR" });
    await app.request("POST", "/api/resources/creditNotes", { clientSourceId: id, amount: "5" });
    await archive(await invoice(40, "sent", { dueDate: "2020-02-01" }));
    await archive(await invoice(9, "draft"));
    await app.request("DELETE", `/api/resources/invoices/${await invoice(1000, "sent")}`);

    const [listed] = (await app.request("GET", "/api/clients/list?limit=50")).json.data.rows;
    const stored = (await app.request("GET", `/api/resources/clients/${id}`)).json.data;
    const thousandths = (column: string) =>
      Object.fromEntries(
        (stored[column] as Array<{ amount: { amount: string; code: string } }>).map((b) => [
          b.amount.code,
          Number(b.amount.amount) * 1000,
        ]),
      );
    expect(listed.balances).toEqual({
      outstanding: { USD: 140000, EUR: 15000 },
      overdue: { USD: 40000 },
      draft: { USD: 7000 },
      credit: { USD: 5000 },
      billed: { USD: 140000, EUR: 15000 },
    });
    expect({
      outstanding: thousandths("outstandingBalanceJson"),
      overdue: thousandths("overdueBalanceJson"),
      draft: thousandths("draftBalanceJson"),
      credit: thousandths("creditBalanceJson"),
      billed: thousandths("grandTotalBalanceJson"),
    }).toEqual(listed.balances);
  });

  it("keeps archived credits in client balances, Clients list, Balance Sheet and statement", async () => {
    t = createTestApp();
    const app = t;
    await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const id = (
      await app.request("POST", "/api/resources/clients", {
        organization: "Northwind Co.",
        email: "ap@northwind.example.com",
      })
    ).json.data.sourceId as string;
    const kept = (
      await app.request("POST", "/api/resources/creditNotes", {
        clientSourceId: id,
        currencyCode: "USD",
        date: "2026-02-01",
        lines: [{ name: "Goodwill", qty: 1, unitCost: 100 }],
      })
    ).json.data.sourceId as string;
    const deleted = (
      await app.request("POST", "/api/resources/creditNotes", {
        clientSourceId: id,
        currencyCode: "USD",
        date: "2026-02-02",
        lines: [{ name: "Removed", qty: 1, unitCost: 50 }],
      })
    ).json.data.sourceId as string;

    expect(
      (await app.request("POST", `/api/resources/creditNotes/${kept}/actions/archive`, {})).status,
    ).toBe(200);
    expect((await app.request("DELETE", `/api/resources/creditNotes/${deleted}`)).status).toBe(200);

    const bs = runReport(app.db, "balance-sheet", { asOf: "2026-02-28" });
    expect(bs.rows.find((r) => r.label.includes("Client Credits"))?.cells[0]).toBe(100);

    const stmt = (await app.request("GET", `/api/clients/${id}/statement?format=json`)).json.data;
    expect(stmt.creditBalanceMinor).toBe(10000);

    const stored = (await app.request("GET", `/api/resources/clients/${id}`)).json.data;
    expect(stored.creditBalanceJson?.[0]?.amount).toEqual({ amount: "100.00", code: "USD" });

    const list = (await app.request("GET", "/api/clients/list?limit=50")).json.data;
    expect(list.rows[0].balances.credit).toEqual({ USD: 100000 });

    const filtered = (await app.request("GET", "/api/clients/list?balanceStatus=credit")).json.data;
    expect(filtered.rows.map((r: Row) => r.sourceId)).toEqual([id]);
  });

  it("pages the Sent Emails tab", async () => {
    t = createTestApp();
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const client = (
      await t.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data;
    const insert = t.sqlite.prepare(
      `INSERT INTO sent_emails (source_id, client_source_id, entity_type, entity_source_id, to_email,
         subject, body, status, sent_at, raw_json)
       VALUES (?, ?, ?, 'x', 'jane@example.com', ?, 'Hello', 'sent', ?, '{}')`,
    );
    for (let i = 0; i < 5; i += 1)
      insert.run(
        `email-${i}`,
        client.sourceId,
        i === 4 ? "estimate" : "invoice",
        `Document ${i}`,
        `2025-01-0${i + 1}T12:00:00.000Z`,
      );
    const list = async (qs: string) =>
      (await t!.request("GET", `/api/clients/list?tab=emails&${qs}`)).json.data;
    const page = await list("limit=2");
    expect(page.total).toBe(5);
    expect(page.rows).toHaveLength(2);
    // Newest first, with the client's name and the body of the page's emails.
    expect(page.rows[0]).toMatchObject({
      id: "email-4",
      clientName: "Acme Inc.",
      type: "Estimate",
      body: "Hello",
    });
    expect((await list("q=document 2")).total).toBe(1);
    const bySubject = await list("sort=subject&dir=asc&limit=1");
    expect(bySubject.rows[0].subject).toBe("Document 0");
  });
});
