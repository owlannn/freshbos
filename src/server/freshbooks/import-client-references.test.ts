/**
 * The FreshBooks import never files records under a client (or against an invoice) created in
 * BosBooks that happens to share FreshBooks' id, and doesn't undo the contacts kept here:
 * - A FreshBooks client skipped because a local client has its id takes its invoices, estimates,
 *   payments, time and contacts with it: none land on the local client.
 * - In the default mode, a client imported earlier keeps its contacts as they are here: a removed
 *   contact doesn't come back with a new invoice, and a contact kept out of the portal stays out.
 * Records from the fake FreshBooks API (fake-freshbooks.ts). All data is fictional.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { ImportContext, JsonRecord } from "../../importers/context";
import { importRecordBatch, recordSourceExport } from "../../importers/records";
import type { ImportMode } from "../../importers/records";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { createFakeFreshBooks } from "./fake-freshbooks";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setup() {
  t = createTestApp();
  const app = t;
  expect(
    (await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
      .status,
  ).toBe(200);
  const { data } = createFakeFreshBooks();
  const ctx: ImportContext = {
    sqlite: app.sqlite,
    importedAt: "2026-01-01T00:00:00.000Z",
    identity: {
      userSourceId: "4242",
      businessSourceId: "9001",
      accountSourceId: "AcmeAcct1",
      baseCurrency: "USD",
      timezone: null,
    },
    db: app.db,
  };
  const run = (
    runId: string,
    endpointId: string,
    records: unknown[],
    mode: ImportMode = "merge",
  ) => {
    recordSourceExport(app.sqlite, { id: runId, createdAt: ctx.importedAt });
    const result = importRecordBatch(ctx, { exportId: runId, mode }, endpointId, records);
    expect(result.failed ?? []).toEqual([]);
    return result;
  };
  const contactsOf = (clientSourceId: string) =>
    (
      app.sqlite
        .prepare(
          "SELECT source_id AS id, email, raw_json AS raw FROM client_contacts WHERE client_source_id = ? ORDER BY source_id",
        )
        .all(clientSourceId) as Array<{ id: string; email: string | null; raw: string }>
    ).map((c) => ({ ...c, raw: JSON.parse(c.raw) as JsonRecord }));
  const count = (table: string, where: string, ...args: unknown[]) =>
    (
      app.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...args) as {
        n: number;
      }
    ).n;
  return { app, data, run, contactsOf, count };
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

describe("a FreshBooks id that a record created in BosBooks already has", () => {
  it("nothing of the skipped client is filed under the local one", async () => {
    const { app, data, run, contactsOf, count } = await setup();
    // Created in BosBooks with the id FreshBooks gives another client, with its own primary contact.
    app.sqlite
      .prepare(
        "INSERT INTO clients (source_id, organization, email, currency_code, raw_json) VALUES ('6101', 'Hooli', 'hooli@example.com', 'USD', '{}')",
      )
      .run();
    app.sqlite
      .prepare(
        "INSERT INTO client_contacts (client_source_id, source_id, email, is_primary, raw_json) VALUES ('6101', 'primary', 'hooli@example.com', 1, '{}')",
      )
      .run();
    // And an invoice with an id FreshBooks uses too.
    app.sqlite
      .prepare(
        `INSERT INTO invoices (source_id, invoice_number, client_source_id, status, currency_code,
           amount, outstanding, paid_amount, raw_json)
         VALUES ('73004', 'LOCAL-1', '6101', 'sent', 'USD', '10.00', '10.00', '0', '{}')`,
      )
      .run();

    const client = data.clients.find((c) => String(c.id) === "6101")!;
    expect(run("r1", "clients", [client]).conflicts).toEqual(["6101"]);

    const invoices = data.invoices.filter((i) => String(i.customerid) === "6101");
    expect(invoices.length).toBeGreaterThan(0);
    const result = run("r1", "invoices", invoices);
    // 73004 is the local invoice's own id; the others point at the local client.
    expect(result.conflicts.sort()).toEqual(invoices.map((i) => String(i.id)).sort());
    expect(count("invoices", "client_source_id = '6101' AND source_id != '73004'")).toBe(0);

    const payments = data.payments.filter((p) => String(p.clientid) === "6101");
    expect(run("r1", "payments", payments).conflicts.length).toBe(payments.length);
    expect(count("payments", "client_source_id = '6101' OR invoice_source_id = '73004'")).toBe(0);

    const time = data.timeEntries.filter((e) => String(e.client_id) === "6101");
    expect(time.length).toBeGreaterThan(0);
    expect(run("r1", "timeEntries", time).conflicts.length).toBe(time.length);
    expect(count("time_entries", "client_source_id = '6101'")).toBe(0);

    // Hooli keeps its own contact, and only it.
    expect(contactsOf("6101").map((c) => [c.id, c.email])).toEqual([
      ["primary", "hooli@example.com"],
    ]);
  });
});

describe("a FreshBooks project id that a project created in BosBooks already has", () => {
  it("its time and expenses aren't filed under the local project", async () => {
    const { app, data, run, count } = await setup();
    const time = data.timeEntries.find((e) => e.project_id)!;
    const projectId = String(time.project_id);
    app.sqlite
      .prepare(
        "INSERT INTO projects (source_id, title, raw_json) VALUES (?, 'Local project', '{}')",
      )
      .run(projectId);
    const entry = { ...clone(time), client_id: null };
    expect(run("r1", "timeEntries", [entry]).conflicts).toEqual([String(time.id)]);
    const expense = { ...clone(data.expenses[0]!), projectid: Number(projectId), clientid: 0 };
    expect(run("r1", "expenses", [expense]).conflicts).toEqual([String(expense.expenseid)]);
    expect(count("time_entries", "project_source_id = ?", projectId)).toBe(0);
    expect(count("expenses", "project_source_id = ?", projectId)).toBe(0);
  });
});

describe("contacts of a client imported earlier", () => {
  it("a removed contact doesn't come back, and a contact kept out of the portal stays out", async () => {
    const { app, data, run, contactsOf } = await setup();
    const client = data.clients.find((c) => String(c.id) === "6102")!;
    const first = clone(data.invoices.find((i) => String(i.customerid) === "6102")!) as JsonRecord;
    const extra = { contactid: 55, email: "second@example.com", fname: "Sam", lname: "Example" };
    first.contacts = [...(first.contacts as JsonRecord[]), extra];
    expect(run("r1", "clients", [client]).imported).toBe(1);
    expect(run("r1", "invoices", [first]).imported).toBe(1);
    expect(contactsOf("6102").map((c) => c.id)).toContain("55");

    // Removed here; the primary contact's email changed here.
    app.sqlite
      .prepare("DELETE FROM client_contacts WHERE client_source_id = '6102' AND source_id = '55'")
      .run();
    app.sqlite
      .prepare(
        "UPDATE client_contacts SET email = 'changed@example.com' WHERE client_source_id = '6102' AND source_id = 'primary'",
      )
      .run();

    // A later import (default mode) brings a new invoice that still lists both.
    const second = clone(first);
    second.id = 79999;
    second.invoiceid = 79999;
    second.invoice_number = "FB-9999";
    expect(run("r2", "clients", [client]).skipped).toBe(1);
    expect(run("r2", "invoices", [second]).imported).toBe(1);
    const after = contactsOf("6102");
    expect(after.map((c) => c.id)).not.toContain("55");
    expect(after.find((c) => c.id === "primary")?.email).toBe("changed@example.com");

    // Overwriting takes FreshBooks' contacts again, but one kept out of the portal stays out.
    app.sqlite
      .prepare(
        "UPDATE client_contacts SET raw_json = json_set(raw_json, '$.portalRestricted', json('true')) WHERE client_source_id = '6102' AND source_id = 'primary'",
      )
      .run();
    expect(run("r3", "invoices", [second], "refresh").imported).toBe(1);
    const refreshed = contactsOf("6102");
    expect(refreshed.map((c) => c.id)).toContain("55");
    expect(refreshed.find((c) => c.id === "primary")?.raw.portalRestricted).toBe(true);
  });
});
