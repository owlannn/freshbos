/**
 * Invoices → Import Invoices, against the API (#1251): what the window sends (src/client/lib/
 * invoice-csv.ts) gives the invoices the file holds, and nobody hears about it.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { parseCsvRecords } from "../client/lib/csv";
import {
  guessInvoiceColumns,
  importedInvoiceBody,
  newClientBody,
  planInvoiceImport,
} from "../client/lib/invoice-csv";
import { addIsoDays } from "../shared/late-payments";
import { runRemindersStep } from "./reminders/reminders";
import { configureEmailBinding } from "./services/email-service";
import { writeSettingsSection } from "./settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
  configureEmailBinding(null);
});

async function setup() {
  const app = createTestApp();
  t = app;
  await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  const get = async (path: string) => (await app.request("GET", path)).json.data;
  const post = async (path: string, body: Record<string, unknown>) =>
    app.request("POST", path, body);

  /** Imports a file the way the window does, and answers with each response. */
  const importCsv = async (csv: string, status: "sent" | "draft" = "sent") => {
    const { rows, lines } = parseCsvRecords(csv);
    const mapping = guessInvoiceColumns(rows);
    const numbers = rows.map((r) => r[mapping.number]);
    const names = rows.map((r) => r[mapping.client]);
    const used = await get(
      `/api/invoices/list?anyStatus=1&numbers=${encodeURIComponent(JSON.stringify(numbers))}`,
    );
    const plan = planInvoiceImport(rows, {
      lines,
      mapping,
      dateOrder: null,
      defaultCurrency: "USD",
      locale: "en-US",
      clients: await get(
        `/api/clients/pick?includeArchived=1&names=${encodeURIComponent(JSON.stringify(names))}`,
      ),
      usedNumbers: new Set(used.rows.map((i: { invoiceNumber: string }) => i.invoiceNumber)),
    });
    const made = [];
    for (const inv of plan.filter((i) => !i.exists && !i.problem)) {
      const client =
        inv.client ?? (await post("/api/resources/clients", newClientBody(inv))).json.data;
      made.push(
        await post("/api/resources/invoices", importedInvoiceBody(inv, client.sourceId, status)),
      );
    }
    return { plan, made };
  };
  return { app, get, post, importCsv };
}

const HEAD =
  "Invoice Number,Invoice Date,Due Date,Customer,Quantity,Rate,Tax Name,Tax Rate,Total,Currency";

describe("importing invoices", () => {
  it("keeps numbers, dates, lines, taxes and totals, in 0 and 3 decimal currencies too", async () => {
    const { get, importCsv } = await setup();
    const { plan, made } = await importCsv(
      `${HEAD}
A-7,2025-03-01,2025-03-31,Acme Inc.,3,33.33,HST,13,168.99,USD
A-7,2025-03-01,2025-03-31,Acme Inc.,0.5,112,,,168.99,USD
A-8,2025-03-02,2025-04-01,Umbrella Labs,1,1234,VAT,18,1456,UGX
A-9,2025-03-03,2025-04-02,Umbrella Labs,1.25,10.1,,,12.625,KWD
`,
    );
    expect(plan.map((i) => i.differs)).toEqual([undefined, undefined, undefined]);
    expect(made.map((m) => m.status)).toEqual([201, 201, 201]);
    // What the window showed is what was stored.
    expect(made.map((m) => m.json.data.amount)).toEqual(plan.map((i) => i.total));
    const first = await get(`/api/resources/invoices/${made[0].json.data.sourceId}`);
    expect(first).toMatchObject({
      invoiceNumber: "A-7",
      createDate: "2025-03-01",
      dueDate: "2025-03-31",
      displayStatus: "sent",
      amount: "168.99",
    });
    expect(first.lines.map((l: { amount: string }) => l.amount)).toEqual(["99.99", "56.00"]);
  });

  it("finds a number again whether its invoice is active, archived or deleted", async () => {
    const { app, get, importCsv } = await setup();
    const csv = `${HEAD}
A-1,2025-03-01,,Acme Inc.,1,10,,,,USD
A-2,2025-03-02,,Acme Inc.,1,10,,,,USD
A-3,2025-03-03,,Acme Inc.,1,10,,,,USD
`;
    const { made } = await importCsv(csv);
    const id = (i: number) => made[i].json.data.sourceId;
    await app.request("POST", `/api/resources/invoices/${id(1)}/actions/archive`, {});
    await app.request("DELETE", `/api/resources/invoices/${id(2)}`);

    const again = await importCsv(csv);
    expect(again.plan.map((i) => i.exists)).toEqual([true, true, true]);
    expect(again.made).toEqual([]);
    // The payments import still gets active invoices only.
    const active = await get(
      `/api/invoices/list?numbers=${encodeURIComponent('["A-1","A-2","A-3"]')}`,
    );
    expect(active.rows.map((i: { invoiceNumber: string }) => i.invoiceNumber)).toEqual(["A-1"]);
  });

  it("emails nobody, adds no late fee and leaves the client's own settings alone", async () => {
    const { app, get, post, importCsv } = await setup();
    const send = vi.fn(async () => ({ messageId: "<m1@example.com>" }));
    configureEmailBinding({ send });
    writeSettingsSection(app.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
    const reminder = { enabled: true, delay: 1, when: "after" };
    const lateFee = { enabled: true, type: "flat", value: "25", days: 1 };
    // Both places a new invoice takes them from: the client's own, and Settings → Reminders.
    writeSettingsSection(app.db, "reminders", { reminders: [reminder], lateFee });
    const own = (
      await post("/api/resources/clients", {
        organization: "Acme Inc.",
        email: "jane@example.com",
        lateReminders: [reminder],
        lateFee,
      })
    ).json.data;
    const today = new Date().toISOString().slice(0, 10);
    const issued = addIsoDays(today, -30);
    const due = addIsoDays(today, -2);

    const { made } = await importCsv(
      `Invoice Number,Invoice Date,Due Date,Customer,Email,Amount
A-1,${issued},${due},Acme Inc.,,100
A-2,${issued},${due},Globex,sam@example.com,100
`,
    );
    const step = (day: string) =>
      runRemindersStep({
        db: app.db,
        sqlite: app.sqlite,
        appUrl: "https://books.example.com",
        recordEvent: vi.fn(),
        today: day,
      });
    for (const day of [addIsoDays(due, 1), today, addIsoDays(today, 1)]) await step(day);
    expect(send).not.toHaveBeenCalled();
    for (const m of made)
      expect(await get(`/api/resources/invoices/${m.json.data.sourceId}`)).toMatchObject({
        amount: "100.00",
      });
    const after = await get(`/api/resources/clients/${own.sourceId}`);
    expect(own.lateFeeJson).toMatchObject({ enabled: true, value: "25" });
    expect(after.lateFeeJson).toEqual(own.lateFeeJson);
    expect(after.lateRemindersJson).toEqual(own.lateRemindersJson);

    // The same invoice made by hand does get both: the check above isn't empty.
    await post("/api/resources/invoices", {
      clientSourceId: own.sourceId,
      createDate: issued,
      dueDate: due,
      status: "sent",
      lines: [{ name: "Work", qty: 1, unitCost: 100 }],
    });
    await step(today);
    expect(send).toHaveBeenCalled();
  });
});
