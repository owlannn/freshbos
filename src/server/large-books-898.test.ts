/**
 * Large books (#898): "Select all N matching" and the CSV exports ask a list page op for every
 * matching row (`all`), which used to come back in one Durable Object result (at most 32 MiB). The
 * object now streams that answer. And the streamed contacts list keeps every client's imported
 * primary contact, though they all have the source id `primary`.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { streamListResult } from "./streamed-result";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function books() {
  t = createTestApp();
  const r = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(r.status).toBe(200);
  return t;
}

const KiB = 1024;

describe("Select all and export past the RPC limit (#898)", () => {
  it("streams every matching invoice and expense in one ordered answer", async () => {
    const app = await books();
    const invoice = app.sqlite.prepare(
      `INSERT INTO invoices (source_id, invoice_number, status, create_date, amount, outstanding,
         currency_code, raw_json) VALUES (?, ?, 'sent', ?, '100.00', '100.00', 'USD', '{}')`,
    );
    const expense = app.sqlite.prepare(
      `INSERT INTO expenses (source_id, vendor, amount, currency_code, date, raw_json)
       VALUES (?, ?, '10.00', 'USD', ?, '{}')`,
    );
    for (let i = 0; i < 1500; i++) {
      const day = `2026-0${(i % 9) + 1}-${String((i % 28) + 1).padStart(2, "0")}`;
      invoice.run(`inv-${i}`, `INV-${String(i).padStart(5, "0")}`, day);
      expense.run(`exp-${i}`, `Vendor ${i}`, day);
    }
    // Far less than every row as one result: only a stream gets them all through.
    app.backend.rpcLimitBytes = 64 * KiB;
    const before = app.backend.streamedCalls ?? 0;

    const invoices = await app.request("GET", "/api/invoices/list?all=1");
    expect(invoices.status).toBe(200);
    expect(invoices.json.data.total).toBe(1500);
    const rows = invoices.json.data.rows as Array<{ sourceId: string; createDate: string }>;
    expect(new Set(rows.map((r) => r.sourceId)).size).toBe(1500);
    // The list's own order (newest first), one selection.
    const dates = rows.map((r) => r.createDate);
    expect([...dates].sort((a, b) => b.localeCompare(a))).toEqual(dates);

    const expenses = await app.request("GET", "/api/expenses/page?all=1&sort=date&dir=asc");
    expect(expenses.status).toBe(200);
    expect(expenses.json.data.total).toBe(1500);
    expect(new Set(expenses.json.data.rows.map((r: { sourceId: string }) => r.sourceId)).size).toBe(
      1500,
    );
    expect(app.backend.streamedCalls).toBe(before + 2);

    // A page is still one ordinary call, and it fits.
    const page = await app.request("GET", "/api/invoices/list?limit=30");
    expect(page.json.data.rows).toHaveLength(30);
    expect(page.json.data.total).toBe(1500);
    expect(app.backend.streamedCalls).toBe(before + 2);
  });

  it("streams the other list pages' select all, and errors still answer as JSON", async () => {
    const app = await books();
    app.backend.rpcLimitBytes = 64 * KiB;
    for (const path of [
      "/api/clients/list?all=1&full=1",
      "/api/payments/list?all=1",
      "/api/online-payments/list?all=1",
      "/api/estimates/list?all=1",
      "/api/bills/list?all=1",
      "/api/time-entries/list?all=1",
      "/api/credit-notes/list?all=1",
      "/api/other-income/list?all=1",
    ]) {
      const r = await app.request("GET", path);
      expect(r.status, path).toBe(200);
      expect(Array.isArray(r.json.data.rows), path).toBe(true);
      expect(r.json.data.total, path).toBe(0);
    }
    // A bad filter is the op's 400, not a stream.
    const bad = await app.request("GET", "/api/invoices/list?all=1&from=yesterday");
    expect(bad.status).toBe(400);
    expect(bad.json.ok).toBe(false);
  });
});

describe("streamListResult", () => {
  const read = async (body: ReadableStream<Uint8Array>) => {
    const chunks: string[] = [];
    const decoder = new TextDecoder();
    for await (const chunk of body as unknown as AsyncIterable<Uint8Array>)
      chunks.push(decoder.decode(chunk));
    return chunks;
  };

  it("sends the same JSON as the data, a bounded chunk of rows at a time", async () => {
    const data = {
      data: {
        rows: [{ n: 1 }, { n: "é" }, null, { n: 4 }, { n: 5 }],
        total: 5,
        counts: { a: 1 },
      },
    };
    const result = streamListResult({ ok: true, status: 200, data, headers: [] }, 2);
    expect(result.ok && result.data).toBe(null);
    const chunks = await read(result.body!);
    expect(chunks.length).toBe(3);
    expect(chunks.join("")).toBe(JSON.stringify(data));
  });

  it("streams an empty list, and leaves anything else as it is", async () => {
    const empty = streamListResult({ ok: true, status: 200, data: { rows: [] }, headers: [] });
    expect(JSON.parse((await read(empty.body!)).join(""))).toEqual({ rows: [] });
    const plain = { ok: true as const, status: 200, data: { data: { total: 1 } }, headers: [] };
    expect(streamListResult(plain)).toBe(plain);
    const failed = { ok: false as const, status: 400, error: "No", headers: [] };
    expect(streamListResult(failed)).toBe(failed);
  });
});

describe("GET /api/resources/clientContacts past one page (#898)", () => {
  it("keeps every client's imported primary contact", async () => {
    const app = await books();
    const contact = app.sqlite.prepare(
      `INSERT INTO client_contacts (client_source_id, source_id, email, is_primary, raw_json)
       VALUES (?, 'primary', ?, 1, '{}')`,
    );
    for (let i = 0; i < 1200; i++) contact.run(`client-${i}`, `contact${i}@example.com`);
    // Two contacts of one client stay two rows.
    app.sqlite
      .prepare(
        `INSERT INTO client_contacts (client_source_id, source_id, email, raw_json)
         VALUES ('client-0', 'c-2', 'second@example.com', '{}')`,
      )
      .run();

    const all = await app.request("GET", "/api/resources/clientContacts");
    expect(all.status).toBe(200);
    const rows = all.json.data as Array<{ clientSourceId: string; sourceId: string }>;
    expect(rows).toHaveLength(1201);
    expect(rows.filter((r) => r.sourceId === "primary")).toHaveLength(1200);
    expect(new Set(rows.map((r) => r.clientSourceId)).size).toBe(1200);
  });
});
