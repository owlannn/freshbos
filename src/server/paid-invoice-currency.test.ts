/**
 * An invoice with payments or applied credits keeps its currency, as a bill does: the payments stay
 * in theirs. Fictional data only.
 */
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { invoices, payments } from "../db/schema";
import { invoiceCurrencyLockedReason } from "../client/pages/forms";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp>;
let client: string;

const send = async (method: string, path: string, body?: Record<string, unknown>) => {
  const res = await t.request(method, `/api/resources/${path}`, body);
  return { status: res.status, error: res.json.error, data: res.json.data as Record<string, any> };
};
const create = async (resource: string, body: Record<string, unknown>) => {
  const made = await send("POST", resource, body);
  expect(made.status, JSON.stringify(made.error)).toBe(201);
  return String(made.data.sourceId);
};
const invoice = (extra: Record<string, unknown> = {}) =>
  create("invoices", {
    clientSourceId: client,
    currencyCode: "USD",
    createDate: "2026-03-01",
    status: "sent",
    lines: [{ name: "Design", qty: 1, unitCost: "100.40" }],
    ...extra,
  });
const pay = (invoiceSourceId: string, amount: string, extra: Record<string, unknown> = {}) =>
  create("payments", { invoiceSourceId, amount, date: "2026-03-10", type: "Check", ...extra });
const setCurrency = (id: string, currencyCode: string) =>
  send("PUT", `invoices/${id}`, { currencyCode });
const refused = {
  status: 400,
  error: expect.stringContaining("This invoice has payments in USD, so its currency can't change."),
};

beforeEach(async () => {
  t = createTestApp();
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  client = await create("clients", { organization: "Globex Ltd." });
});
afterEach(() => t.close());

it("refuses a new currency on a paid invoice and changes nothing", async () => {
  const id = await invoice();
  await pay(id, "100.40");
  const before = (await send("GET", `invoices/${id}`)).data;
  expect(await setCurrency(id, "JPY")).toMatchObject(refused);
  expect((await send("GET", `invoices/${id}`)).data).toEqual(before);
  expect((await send("GET", "creditNotes")).data).toEqual([]);
});

it("still saves everything else, with the same currency sent back", async () => {
  const id = await invoice();
  await pay(id, "40.00");
  const other = await create("clients", { organization: "Initech Europe", currencyCode: "EUR" });
  const saved = await send("PUT", `invoices/${id}`, {
    currencyCode: "usd",
    notes: "Thank you",
    lines: [{ name: "Design", qty: 2, unitCost: "100.40" }],
  });
  expect([saved.status, saved.data?.amount]).toEqual([200, "200.80"]);
  const moved = await send("PUT", `invoices/${id}`, { clientSourceId: other });
  expect([moved.status, moved.data?.currencyCode?.toUpperCase()]).toEqual([200, "USD"]);
});

it("counts an applied credit as a payment", async () => {
  const id = await invoice();
  const credit = await create("creditNotes", {
    clientSourceId: client,
    currencyCode: "USD",
    date: "2026-03-05",
    lines: [{ name: "Credit", qty: 1, unitCost: "40.00" }],
  });
  await pay(id, "40.00", { creditNoteSourceId: credit });
  expect(await setCurrency(id, "EUR")).toMatchObject(refused);
});

it("doesn't count a deposit that isn't paid, nor a deleted payment", async () => {
  const id = await invoice({ depositPercent: 50 });
  const payment = await pay(id, "50.20");
  expect(await setCurrency(id, "EUR")).toMatchObject(refused);
  expect((await send("DELETE", `payments/${payment}`)).status).toBe(200);
  expect((await setCurrency(id, "EUR")).status).toBe(200);
  // The payment can't come back to an invoice in another currency.
  const back = await send("PUT", `payments/${payment}`, { visibilityState: 0 });
  expect([back.status, back.error]).toEqual([
    400,
    expect.stringContaining("The invoice is in EUR"),
  ]);
});

it("counts an online payment that was refunded in full: past reports still show it", async () => {
  const id = await invoice();
  const payment = await pay(id, "100.40");
  t.db
    .update(payments)
    .set({
      gateway: "stripe",
      amount: "0.00",
      rawJson: { gateway: "stripe", refunded_amount: "100.40" },
    })
    .where(eq(payments.sourceId, payment))
    .run();
  const res = await setCurrency(id, "EUR");
  expect(res).toMatchObject(refused);
  expect(res.error).toContain("Online payments can't be deleted");
  expect(res.error).not.toContain("Delete the payments first");
});

it("lets an invoice that was changed before go back to its payments' currency", async () => {
  const id = await invoice();
  await pay(id, "40.00");
  t.db.update(invoices).set({ currencyCode: "JPY" }).where(eq(invoices.sourceId, id)).run();
  // Its other edits still save, with its own currency sent back.
  expect((await setCurrency(id, "JPY")).status).toBe(200);
  expect(await setCurrency(id, "EUR")).toMatchObject(refused);
  expect((await setCurrency(id, "USD")).status).toBe(200);
  expect((await send("GET", `invoices/${id}`)).data).toMatchObject({
    currencyCode: "USD",
    paidAmount: "40.00",
  });
});

it("matches payment and invoice currency case-insensitively and handles empty payment currency", async () => {
  const id = await invoice();
  await pay(id, "40.00", { currencyCode: "usd" });
  const invLowerPay = (await send("GET", `invoices/${id}`)).data;
  expect(invoiceCurrencyLockedReason(invLowerPay as any)).toBe(
    "An invoice with payments keeps its currency",
  );
  expect(await setCurrency(id, "EUR")).toMatchObject(refused);

  expect(
    invoiceCurrencyLockedReason({ currencyCode: "USD", payments: [{ currencyCode: "" }] }),
  ).toBe("An invoice with payments keeps its currency");
  expect(
    invoiceCurrencyLockedReason({ currencyCode: "usd", payments: [{ currencyCode: "USD" }] }),
  ).toBe("An invoice with payments keeps its currency");
  expect(
    invoiceCurrencyLockedReason({ currencyCode: null, payments: [{ currencyCode: null }] }),
  ).toBeUndefined();
});
