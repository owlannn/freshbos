/**
 * An update that sends only a currency, a flat discount or an amount (the API and the MCP server; the
 * app always sends the lines): the lines and the totals of an invoice or estimate stay in step.
 * Fictional data only.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { runReport } from "./repositories/reports";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const send = async (method: string, path: string, body?: Record<string, unknown>) => {
  const res = await t!.request(method, `/api/resources/${path}`, body);
  return { status: res.status, error: res.json.error, data: res.json.data as Record<string, any> };
};

/** 100.55 + 5% GST (5.03) and 3 × 33.35 (100.05): 205.63 USD. */
async function document(resource: string, extra: Record<string, unknown> = {}) {
  t = createTestApp();
  const setup = await t.request("POST", "/api/setup", {
    business: TEST_BUSINESS,
    owner: TEST_OWNER,
  });
  expect(setup.status).toBe(200);
  const client = await send("POST", "clients", { organization: "Globex Ltd." });
  const made = await send("POST", resource, {
    clientSourceId: client.data.sourceId,
    currencyCode: "USD",
    createDate: "2026-03-01",
    status: "sent",
    lines: [
      { name: "Design", qty: 1, unitCost: "100.55", taxName1: "GST", taxPercent1: 5 },
      { name: "Build", qty: 3, unitCost: "33.35" },
    ],
    ...extra,
  });
  expect(made.status, JSON.stringify(made.error)).toBe(201);
  return `${resource}/${made.data.sourceId}`;
}

const stored = async (path: string) => {
  const { data } = await send("GET", path);
  return {
    currency: data.currencyCode,
    amount: data.amount,
    discount: [data.discountValue, data.discountTotal].map(Number),
    lines: data.lines.map((l: Record<string, unknown>) => [
      l.currencyCode,
      l.amount,
      Number(l.taxAmount1),
    ]),
  };
};

describe.each(["invoices", "estimates"])("updating part of one of the %s", (resource) => {
  it("reworks the lines in a new currency", async () => {
    const path = await document(resource);
    expect((await send("PUT", path, { currencyCode: "JPY" })).status).toBe(200);
    expect(await stored(path)).toEqual({
      currency: "JPY",
      amount: "206.00",
      discount: [0, 0],
      lines: [
        ["JPY", "101.00", 5],
        ["JPY", "100.00", 0],
      ],
    });
  });

  it("keeps a percentage discount in a new currency, also with its old total sent back", async () => {
    const path = await document(resource, { discountValue: 10 });
    const { discountTotal } = (await send("GET", path)).data;
    expect(Number(discountTotal)).toBe(-20.06);
    expect((await send("PUT", path, { currencyCode: "JPY", discountTotal })).status).toBe(200);
    expect((await stored(path)).discount).toEqual([10, -20]);
  });

  it("takes a flat discount sent alone", async () => {
    const path = await document(resource, { discountValue: 10 });
    expect((await send("PUT", path, { discountTotal: "20.06" })).status).toBe(200);
    // The stored total: still 10%.
    expect((await stored(path)).discount).toEqual([10, -20.06]);
    expect((await send("PUT", path, { discountTotal: "25.005" })).status).toBe(400);
    expect((await send("PUT", path, { discountValue: 0, discountTotal: "25.005" })).status).toBe(
      400,
    );
    expect(
      (await send("PUT", path, { currencyCode: "JPY", discountValue: 0, discountTotal: "25.5" }))
        .status,
    ).toBe(400);
    expect((await send("PUT", path, { discountTotal: "50.15" })).status).toBe(200);
    // A quarter off both lines, so a quarter off the tax: 200.60 − 50.15 + 3.77.
    expect(await stored(path)).toEqual({
      currency: "USD",
      amount: "154.22",
      discount: [0, -50.15],
      lines: [
        ["USD", "100.55", 3.77],
        ["USD", "100.05", 0],
      ],
    });
  });

  it("refuses another amount without lines, and takes the one it has", async () => {
    const path = await document(resource);
    const before = await stored(path);
    const refused = await send("PUT", path, { amount: "500.00", notes: "Thanks" });
    expect(refused.status).toBe(400);
    expect(refused.error).toContain("Send the lines with the new amounts instead.");
    expect((await send("GET", path)).data.notes).not.toBe("Thanks");
    // The whole record sent back with one field changed.
    const same = await send("PUT", path, { amount: before.amount, notes: "Thanks" });
    expect(same.status).toBe(200);
    expect(same.data.notes).toBe("Thanks");
    expect(await stored(path)).toEqual(before);
    // The amount the new discount makes.
    const both = await send("PUT", path, { amount: "154.22", discountTotal: "50.15" });
    expect(both.status, JSON.stringify(both.error)).toBe(200);
  });
});

it("moves an invoice's income and tax to the new currency's reports", async () => {
  const path = await document("invoices");
  expect((await send("PUT", path, { currencyCode: "JPY" })).status).toBe(200);
  const total = (kind: string, currency: string, label: RegExp) =>
    Number(
      runReport(t!.db, kind, {
        start: "2026-01-01",
        end: "2026-12-31",
        asOf: "2026-12-31",
        currency,
        method: "accrual",
      }).summaryCards?.find((c) => label.test(c.label))?.value,
    );
  expect(total("profit-loss", "JPY", /^Net Profit/)).toBe(201);
  expect(total("profit-loss", "USD", /^Net Profit/)).toBe(0);
});
