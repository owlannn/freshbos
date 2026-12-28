/** A saved deposit is an amount its currency can hold, the one Checkout asks for. Fictional data only. */
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setup() {
  t = createTestApp();
  const app = t;
  await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  const send = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(method, `/api/resources/${path}`, body);
    expect(res.status, JSON.stringify(res.json)).toBeLessThan(300);
    return res.json.data;
  };
  const client = await send("POST", "clients", {
    organization: "Acme Inc.",
    email: "jane@example.com",
  });
  const make = (resource: string, currencyCode: string, unitCost: string, extra: object) =>
    send("POST", resource, {
      clientSourceId: client.sourceId,
      status: "sent",
      currencyCode,
      lines: [{ name: "Work", qty: 1, unitCost }],
      ...extra,
    });
  const deposit = async (resource: string, id: string) =>
    (await send("GET", `${resource}/${id}`)).rawJson.depositAmount;
  return { app, send, make, deposit };
}

describe("a saved deposit", () => {
  it.each(["invoices", "estimates"])(
    "keeps its percentage when saving the returned %s document",
    async (resource) => {
      const s = await setup();
      const doc = await s.make(resource, "USD", "1000", { depositPercent: 25 });
      const path = `${resource}/${doc.sourceId}`;
      await s.send("PUT", path, await s.send("GET", path));
      await s.send("PUT", path, { lines: [{ name: "Work", qty: 1, unitCost: 2000 }] });
      expect(await s.deposit(resource, doc.sourceId)).toBe(500);
      // Its amount changed in what was returned: the new amount counts, not the percentage beside it.
      await s.send("PUT", path, { ...(await s.send("GET", path)), depositAmount: "300" });
      const flat = await s.send("GET", path);
      expect([flat.depositAmount, flat.depositPercentage]).toEqual(["300.00", null]);
    },
  );

  it.each(["invoices", "estimates"])("is whole yen: half of ¥131 is ¥66 (%s)", async (resource) => {
    const s = await setup();
    const doc = await s.make(resource, "JPY", "131", { depositPercent: 50 });
    expect(await s.deposit(resource, doc.sourceId)).toBe(66);
    await s.send("PUT", `${resource}/${doc.sourceId}`, { notes: "Thanks" });
    expect(await s.deposit(resource, doc.sourceId)).toBe(66);
  });

  it.each(["invoices", "estimates"])(
    "of a fixed amount is rounded when the currency changes (%s)",
    async (resource) => {
      const s = await setup();
      const doc = await s.make(resource, "USD", "200", { depositAmount: 50.55 });
      const path = `${resource}/${doc.sourceId}`;
      await s.send("PUT", path, { notes: "Thanks" });
      expect(await s.deposit(resource, doc.sourceId)).toBe(50.55);
      await s.send("PUT", path, { currencyCode: "JPY" });
      expect(await s.deposit(resource, doc.sourceId)).toBe(51);
    },
  );

  it.each(["invoices", "estimates"])(
    "of a fixed amount is at most the total after its lines change (%s)",
    async (resource) => {
      const s = await setup();
      const doc = await s.make(resource, "USD", "200", { depositAmount: 150 });
      const path = `${resource}/${doc.sourceId}`;
      await s.send("PUT", path, { lines: [{ name: "Design", qty: 1, unitCost: "180" }] });
      expect(await s.deposit(resource, doc.sourceId)).toBe(150);
      await s.send("PUT", path, { lines: [{ name: "Design", qty: 1, unitCost: "40" }] });
      expect(await s.deposit(resource, doc.sourceId)).toBe(40);
    },
  );

  it("stays the same in dinars when only the notes change", async () => {
    const s = await setup();
    const inv = await s.make("invoices", "KWD", "10.005", { depositPercent: 50 });
    expect(await s.deposit("invoices", inv.sourceId)).toBe(5.003);
    await s.send("PUT", `invoices/${inv.sourceId}`, { notes: "Thanks" });
    expect(await s.deposit("invoices", inv.sourceId)).toBe(5.003);
  });

  it("rounds a stored flat deposit with extra decimals half away from zero", async () => {
    const s = await setup();
    const inv = await s.make("invoices", "USD", "100", { depositAmount: 1 });
    s.app.db
      .update(schema.invoices)
      .set({
        depositAmount: "1.005",
        rawJson: { ...inv.rawJson, depositAmount: 1.005 },
      })
      .where(eq(schema.invoices.sourceId, inv.sourceId))
      .run();
    await s.send("PUT", `invoices/${inv.sourceId}`, { notes: "Thanks" });
    expect(await s.deposit("invoices", inv.sourceId)).toBe(1.01);
  });
});

it("a payment schedule in dinars is checked against the invoice's own total", async () => {
  const s = await setup();
  const inv = await s.make("invoices", "KWD", "10.005", {});
  const saved = await s.send("PUT", `invoices/${inv.sourceId}`, {
    paymentSchedule: {
      mode: "amount",
      installments: [
        { value: "5.000", dueDate: "2027-01-01" },
        { value: "5.005", dueDate: "2027-02-01" },
      ],
    },
  });
  expect(saved.rawJson.paymentSchedule.installments).toHaveLength(2);
});
