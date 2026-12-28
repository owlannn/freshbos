// Regression tests for #212, contributed by the issue reporter (GitHub: ApicVir): a later
// overpayment must not rewrite an earlier date's receivables, client credits or aging. Each
// payment's excess moves from Accounts Receivable to Client Credits on that payment's own date,
// and Accounts Aging as of a date counts only the payments made by then, so it equals AR.
// The first block is the issue's reproduction as written; the rest cover an exact payment, a
// one-cent excess, and a later refund or credit application leaving earlier snapshots alone.
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";

let app: ReturnType<typeof createTestApp>;
const nov = "2026-11-30",
  dec = "2026-12-01";
beforeEach(async () => {
  app = createTestApp(
    {},
    {
      fetch: async () => {
        throw Error("Offline");
      },
    },
  );
  await api("POST", "setup", {
    business: {
      name: "Example Trading",
      country: "CA",
      currency: "CAD",
      province: "British Columbia",
      timezone: "America/Vancouver",
      locale: "en-CA",
    },
    owner: TEST_OWNER,
  });
});
afterEach(() => app.close());
async function api(method: string, path: string, body?: unknown) {
  const r = await app.request(method, "/api/" + path, body);
  if (r.status < 200 || r.status >= 300) throw Error(path + " " + r.status + " " + r.json.error);
  return r.json.data;
}
const add = (kind: string, body: unknown) => api("POST", "resources/" + kind, body);
const report = (kind: string, end: string, method = "accrual", start = "2026-11-01") =>
  runReport(app.db, kind, { currency: "CAD", start, end, asOf: end, method });
function cents(value: unknown) {
  if (value == null || !Number.isFinite(Number(value))) throw Error("Missing report value");
  return Math.round(100 * Number(value)) || 0;
}
const card = (r: ReturnType<typeof runReport>, label: string) =>
  cents(r.summaryCards?.find((c) => c.label === label)?.value);
function balance(end: string, name: string) {
  return report("trial-balance", end)
    .rows.filter((r) => r.label.startsWith(name + " ("))
    .reduce((n, r) => n + cents(r.cells[1]) - cents(r.cells[2]), 0);
}

function view(end: string) {
  return {
    cash: balance(end, "Cash"),
    ar: balance(end, "Accounts Receivable"),
    credit: 0 - balance(end, "Client Credits"),
    aging: card(report("accounts-aging", end), "Total Outstanding"),
    assets: card(report("balance-sheet", end), "Total Assets"),
    liabilities: card(report("balance-sheet", end), "Total Liabilities"),
  };
}
/** The expected figures after `paidCents` of receipts on a 100.00 invoice. */
const at = (paidCents: number) => {
  const ar = Math.max(10000 - paidCents, 0),
    credit = Math.max(paidCents - 10000, 0);
  return { cash: paidCents, ar, credit, aging: ar, assets: paidCents + ar, liabilities: credit };
};
async function invoice(currencyCode = "CAD") {
  const client = await add("clients", { organization: "Example Buyer", currencyCode });
  const inv = await add("invoices", {
    clientSourceId: client.sourceId,
    currencyCode,
    createDate: "2026-11-01",
    dueDate: nov,
    status: "sent",
    lines: [{ name: "Work", qty: 1, unitCost: 100 }],
  });
  const pay = (amount: number, date: string) =>
    add("payments", { invoiceSourceId: inv.sourceId, date, amount, type: "Bank Transfer" });
  return { inv, client, pay };
}
const overpaymentCredit = async () => {
  const data = await api("GET", "resources/creditNotes");
  const list = (Array.isArray(data) ? data : (data.items ?? data.rows ?? [])) as Array<{
    sourceId: string;
    creditType?: string | null;
  }>;
  return list.find((c) => c.creditType === "overpayment")!;
};

for (const [first, second, reverse] of [
  [60, 40, false],
  [60, 60, false],
  [110, 20, false],
  [110, 20, true],
  [100, 0.01, false],
  [100, 0.01, true],
  [99.99, 0.01, false],
  [99.99, 0.01, true],
] as const) {
  it(`November ${first} December ${second} reverse ${reverse} (#212, ApicVir)`, async () => {
    const { pay } = await invoice();
    const firstCents = Math.round(first * 100),
      secondCents = Math.round(second * 100);
    if (reverse) {
      await pay(second, dec);
      await pay(first, nov);
    } else {
      await pay(first, nov);
      await api("PUT", "settings/accounting", { financialLockDate: nov });
      expect(view(nov)).toEqual(at(firstCents));
      await pay(second, dec);
    }
    const actual = { nov: view(nov), dec: view(dec) };
    const expected = { nov: at(firstCents), dec: at(firstCents + secondCents) };
    expect(actual, JSON.stringify({ actual, expected })).toEqual(expected);
  });
}

it("a later refund of the credit leaves the earlier snapshots alone", async () => {
  const { pay } = await invoice();
  await pay(110, nov);
  await pay(20, dec);
  const before = { nov: view(nov), dec: view(dec) };
  const cn = await overpaymentCredit();
  await api("POST", "resources/creditNotes/" + cn.sourceId + "/actions/refund_credit", {
    amount: 30,
    date: "2026-12-15",
  });
  expect({ nov: view(nov), dec: view(dec) }).toEqual(before);
  expect(view("2026-12-31")).toEqual(at(10000));
});

it("a later credit application leaves the earlier snapshots alone", async () => {
  const { pay, client } = await invoice();
  await pay(110, nov);
  await pay(20, dec);
  const before = { nov: view(nov), dec: view(dec) };
  const other = await add("invoices", {
    clientSourceId: client.sourceId,
    currencyCode: "CAD",
    createDate: "2026-12-10",
    status: "sent",
    lines: [{ name: "More work", qty: 1, unitCost: 30 }],
  });
  const cn = await overpaymentCredit();
  await add("payments", {
    invoiceSourceId: other.sourceId,
    creditNoteSourceId: cn.sourceId,
    date: "2026-12-15",
    amount: 30,
    type: "Credit",
  });
  expect({ nov: view(nov), dec: view(dec) }).toEqual(before);
  const end = view("2026-12-31");
  expect({ ar: end.ar, credit: end.credit, aging: end.aging, cash: end.cash }).toEqual({
    ar: 0,
    credit: 0,
    aging: 0,
    cash: 13000,
  });
});

it("deleting the later payment brings the credit back to the earlier excess", async () => {
  const { pay } = await invoice();
  await pay(110, nov);
  const later = await pay(20, dec);
  await api("DELETE", "resources/payments/" + later.sourceId);
  expect({ nov: view(nov), dec: view(dec) }).toEqual({ nov: at(11000), dec: at(11000) });
});

it("refuses moving an overpayment's payment date after a refund or application of the credit", async () => {
  const { pay, client } = await invoice();
  const payment = await pay(140, "2026-11-02");
  const cn = await overpaymentCredit();
  await api("POST", `resources/creditNotes/${cn.sourceId}/actions/refund_credit`, {
    date: "2026-11-03",
    amount: 40,
  });

  // Moving the payment past the refund would leave -$40 in Client Credits at month end.
  const movedAfter = await app.request("PUT", `/api/resources/payments/${payment.sourceId}`, {
    date: "2026-12-01",
  });
  expect(movedAfter.status).toBe(409);
  expect(movedAfter.json.error).toMatch(/first used on 2026-11-03: it can't be dated after that/);
  expect(view(nov).liabilities).toBe(0);

  // Moving it to the same day as the refund is fine.
  const movedSameDay = await app.request("PUT", `/api/resources/payments/${payment.sourceId}`, {
    date: "2026-11-03",
  });
  expect(movedSameDay.status).toBe(200);
  expect(view(nov).liabilities).toBe(0);

  // The same check applies when the overpayment credit was applied to another invoice.
  const inv2 = await add("invoices", {
    clientSourceId: client.sourceId,
    currencyCode: "CAD",
    createDate: "2026-11-01",
    dueDate: nov,
    status: "sent",
    lines: [{ name: "Work", qty: 1, unitCost: 100 }],
  });
  const pay2 = await add("payments", {
    invoiceSourceId: inv2.sourceId,
    date: "2026-11-02",
    amount: 140,
    type: "Bank Transfer",
  });
  const target = await add("invoices", {
    clientSourceId: client.sourceId,
    currencyCode: "CAD",
    createDate: "2026-11-01",
    dueDate: nov,
    status: "sent",
    lines: [{ name: "Target", qty: 1, unitCost: 50 }],
  });
  const credits = (await api("GET", "resources/creditNotes")) as Array<{
    sourceId: string;
    creditType?: string | null;
    remainingAmount?: string;
  }>;
  const cn2 = credits.find((c) => c.creditType === "overpayment" && Number(c.remainingAmount) > 0)!;
  await api("POST", `resources/invoices/${target.sourceId}/actions/apply_credit`, {
    creditNoteSourceId: cn2.sourceId,
    date: "2026-11-03",
    amount: 40,
  });
  const movedApplied = await app.request("PUT", `/api/resources/payments/${pay2.sourceId}`, {
    date: "2026-12-01",
  });
  expect(movedApplied.status).toBe(409);
  expect(movedApplied.json.error).toMatch(/first used on 2026-11-03: it can't be dated after that/);
  expect(view(nov).liabilities).toBe(0);
});

it("refuses moving a second overpayment payment forward when an earlier refund depends on it", async () => {
  const { pay } = await invoice();
  await pay(110, "2026-11-02");
  const second = await pay(30, "2026-11-02");
  const cn = await overpaymentCredit();
  await api("POST", `resources/creditNotes/${cn.sourceId}/actions/refund_credit`, {
    date: "2026-11-03",
    amount: 40,
  });

  // Only $10 of overpayment would exist on Nov 3 if the $30 payment moved to Dec 1.
  const moved = await app.request("PUT", `/api/resources/payments/${second.sourceId}`, {
    date: "2026-12-01",
  });
  expect(moved.status).toBe(409);
  expect(moved.json.error).toContain("2026-11-03");
  expect(view(nov).liabilities).toBe(0);
});

it.each([
  ["CAD", 0.01],
  ["JPY", 1],
  ["KWD", 0.001],
] as const)(
  "cannot spend a December overpayment in November by backdating its refund or application (%s)",
  async (currencyCode, unit) => {
    const { pay, client } = await invoice(currencyCode);
    await pay(110, nov);
    await pay(30, dec);
    const cn = await overpaymentCredit();
    const refund = (amount: number) =>
      app.request("POST", `/api/resources/creditNotes/${cn.sourceId}/actions/refund_credit`, {
        date: nov,
        amount,
      });
    expect((await refund(10)).status).toBe(200);
    const target = await add("invoices", {
      clientSourceId: client.sourceId,
      currencyCode,
      createDate: "2026-11-01",
      status: "sent",
      lines: [{ name: "Work", qty: 1, unitCost: 30 }],
    });
    const applied = await add("payments", {
      invoiceSourceId: target.sourceId,
      creditNoteSourceId: cn.sourceId,
      date: dec,
      amount: 20,
      type: "Credit",
    });
    const moved = await app.request("PUT", "/api/resources/payments/" + applied.sourceId, {
      date: nov,
    });
    expect(moved.status).toBe(409);
    expect((await refund(unit)).status).toBe(409);
    const early = await app.request(
      "POST",
      `/api/resources/invoices/${target.sourceId}/actions/apply_credit`,
      {
        date: nov,
        creditNoteSourceId: cn.sourceId,
        amount: unit,
      },
    );
    expect(early.status).toBe(409);
    expect(early.json.error).toContain(nov);
    if (currencyCode === "CAD") expect(view(nov).liabilities).toBe(0);
    expect((await refund(10)).status).toBe(409);
    expect(Number((await api("GET", "resources/creditNotes/" + cn.sourceId)).remainingAmount)).toBe(
      10,
    );
  },
);

it("refuses moving a prepayment credit's date after its refund", async () => {
  const client = await add("clients", { organization: "Example Prepay", currencyCode: "CAD" });
  const prepay = await add("creditNotes", {
    clientSourceId: client.sourceId,
    amount: 40,
    currencyCode: "CAD",
    date: "2026-11-02",
    description: "Deposit",
    credit_type: "prepayment",
  });
  await api("POST", `resources/creditNotes/${prepay.sourceId}/actions/refund_credit`, {
    date: "2026-11-03",
    amount: 40,
  });
  const moved = await app.request("PUT", `/api/resources/creditNotes/${prepay.sourceId}`, {
    date: "2026-12-01",
  });
  expect(moved.status).toBe(409);
  expect(moved.json.error).toMatch(/first used on 2026-11-03: it can't be dated after that/);
  expect(view(nov).liabilities).toBe(0);
});
