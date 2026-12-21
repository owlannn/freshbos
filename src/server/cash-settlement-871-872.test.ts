// #871, #872 (reported by ApicVir): once a document is settled, by cash and/or an applied sales
// credit, its cash-basis net and each signed tax equal its accrual amounts. Exchanges with a
// negative return line, zero-total exchanges and credits applied across tax rates all reconcile.
// Adapted from the issues' reproductions; all amounts are fictional CAD.
import { describe, expect, it } from "vite-plus/test";
import { invoices } from "../db/schema";
import { runReport } from "./repositories/reports";
import { createTestApp, TEST_OWNER } from "./test-utils";

type Line = { name: string; unitCost: number; qty: number } & Record<string, unknown>;

async function books(run: (h: Helpers) => Promise<void>) {
  const app = createTestApp(
    {},
    {
      fetch: async () => {
        throw new Error("offline");
      },
    },
  );
  try {
    const post = async (path: string, body: unknown) => {
      const { status, json } = await app.request("POST", "/api/" + path, body);
      if (status < 200 || status >= 300) throw Error(`${path} ${status} ${json.error}`);
      return json.data;
    };
    await post("setup", {
      business: {
        name: "Test",
        currency: "CAD",
        country: "CA",
        province: "British Columbia",
        timezone: "America/Vancouver",
        locale: "en-CA",
      },
      owner: TEST_OWNER,
    });
    const add = (key: string, body: unknown) => post("resources/" + key, body);
    await add("taxes", { name: "GST", amount: "5", recoverable: true });
    await add("taxes", { name: "PST", amount: "7", recoverable: false });
    const buyer = await add("clients", { organization: "Acme Inc.", currencyCode: "CAD" });
    const doc = { clientSourceId: buyer.sourceId, currencyCode: "CAD" };
    const h: Helpers = {
      post,
      add,
      doc,
      line: (name, unitCost, rate) => ({
        name,
        unitCost,
        qty: 1,
        ...(rate ? { taxName1: "GST", taxPercent1: 5 } : {}),
        ...(rate === 12 ? { taxName2: "PST", taxPercent2: 7 } : {}),
      }),
      invoice: (date, lines) =>
        add("invoices", { ...doc, createDate: date, dueDate: date, status: "sent", lines }),
      pay: (invoiceSourceId, amount, date) =>
        add("payments", { invoiceSourceId, amount, date, type: "Bank Transfer" }),
    };
    await run(h);
    expect(
      app.db
        .select()
        .from(invoices)
        .all()
        .map((i) => Number(i.outstanding)),
    ).toEqual(
      app.db
        .select()
        .from(invoices)
        .all()
        .map(() => 0),
    );
    const owing = (method: string) =>
      Number(
        runReport(app.db, "tax-summary", {
          currency: "CAD",
          start: "2026-10-01",
          end: "2026-12-31",
          asOf: "2026-12-31",
          method,
        }).summaryCards?.find((c) => c.label === "Balance Owing")?.value,
      );
    const tb = runReport(app.db, "trial-balance", { asOf: "2026-12-31" });
    const payableLine = tb.rows.find(
      (row) => /Sales Taxes Payable/.test(row.label) && row.kind !== "section",
    );
    result = {
      cash: reports(app, "cash"),
      accrual: reports(app, "accrual"),
      owing: { cash: owing("cash"), accrual: owing("accrual") },
      // Trial balance cells: type, debit, credit.
      payable: payableLine
        ? Number(payableLine.cells[2] || 0) - Number(payableLine.cells[1] || 0)
        : 0,
    };
  } finally {
    app.close();
  }
  return result!;
}
let result:
  | {
      cash: Totals;
      accrual: Totals;
      owing: { cash: number; accrual: number };
      payable: number;
    }
  | undefined;

type Helpers = {
  post: (path: string, body: unknown) => Promise<any>;
  add: (key: string, body: unknown) => Promise<any>;
  doc: Record<string, unknown>;
  line: (name: string, unitCost: number, rate: number) => Line;
  invoice: (date: string, lines: Line[]) => Promise<any>;
  pay: (invoiceSourceId: string, amount: number, date: string) => Promise<any>;
};
type Totals = { profit: number; gst: number; pst: number; netTax: number; gross: number };

function reports(app: ReturnType<typeof createTestApp>, method: string): Totals {
  const opts = {
    currency: "CAD",
    start: "2026-10-01",
    end: "2026-12-31",
    asOf: "2026-12-31",
    method,
  };
  const pl = runReport(app.db, "profit-loss", opts);
  const tx = runReport(app.db, "tax-summary", opts);
  const tax = (name: string) => Number(tx.rows.find((r) => r.label === name)?.cells[5] ?? 0);
  return {
    profit: Number(pl.summaryCards?.find((c) => c.label.startsWith("Net Profit"))?.value),
    gst: tax("GST"),
    pst: tax("PST"),
    netTax: Number(tx.summaryCards?.find((c) => c.label === "Net Tax Owing")?.value),
    gross: Number(
      tx.summaryCards?.find(
        (c) => c.label === (method === "cash" ? "Total Collected" : "Total Invoiced"),
      )?.value,
    ),
  };
}

const first = "2026-10-02";
const next = "2026-11-04";

describe("#872: a full exchange on one invoice reconciles once settled", () => {
  for (const [kind, profit, gst] of [
    ["control", 12000, 600],
    ["mixed", 30000, 1500],
    ["untaxed", 12000, 0],
    ["even", 10500, 0],
  ] as const) {
    it(kind, async () => {
      const oldRate = kind === "mixed" ? 12 : 5;
      const newRate = kind === "mixed" || kind === "control" ? 5 : 0;
      const price = kind === "mixed" ? 30000 : kind === "even" ? 10500 : 12000;
      const { cash, accrual } = await books(async (h) => {
        const original = await h.invoice(first, [h.line("Original", 10000, oldRate)]);
        const paid = 10000 + 100 * oldRate;
        await h.pay(original.sourceId, paid, first);
        const replacement = await h.invoice(next, [
          h.line("Replacement", price, newRate),
          h.line("Return", -10000, oldRate),
        ]);
        const due = price + (price * newRate) / 100 - paid;
        expect(Number(replacement.amount)).toBe(due);
        if (due) await h.pay(replacement.sourceId, due, next);
      });
      const expected = { profit, gst, pst: 0, netTax: gst, gross: profit + gst };
      expect(accrual).toEqual(expected);
      expect(cash, JSON.stringify(cash)).toEqual(expected);
    });
  }
});

describe("#871: a sales credit applied across tax rates reconciles", () => {
  for (const kind of ["refund", "apply", "apply-cash-first"]) {
    it(kind, async () => {
      const { cash, accrual } = await books(async (h) => {
        const old = h.line("Original", 10500, 0);
        const original = await h.invoice(first, [old]);
        await h.pay(original.sourceId, 10500, first);
        const note = await h.add("creditNotes", {
          ...h.doc,
          lines: [old],
          date: next,
          description: "Full return",
        });
        const replacement = await h.invoice(next, [h.line("Replacement", 20000, 5)]);
        expect(Number(replacement.amount)).toBe(21000);
        const apply = () =>
          h.post(`resources/invoices/${replacement.sourceId}/actions/apply_credit`, {
            creditNoteSourceId: note.sourceId,
            amount: 10500,
            date: next,
          });
        if (kind === "refund") {
          await h.post(`resources/creditNotes/${note.sourceId}/actions/refund_credit`, {
            amount: 10500,
            date: next,
          });
          await h.pay(replacement.sourceId, 21000, "2026-11-05");
        } else if (kind === "apply") {
          await apply();
          await h.pay(replacement.sourceId, 10500, "2026-11-05");
        } else {
          await h.pay(replacement.sourceId, 10500, "2026-11-03");
          await apply();
        }
      });
      const expected = { profit: 20000, gst: 1000, pst: 0, netTax: 1000, gross: 21000 };
      expect(accrual).toEqual(expected);
      expect(cash, JSON.stringify(cash)).toEqual(expected);
    });
  }

  it("a same-rate credit applied still reconciles", async () => {
    const { cash, accrual } = await books(async (h) => {
      const sale = h.line("Original", 10000, 5);
      const original = await h.invoice(first, [sale]);
      await h.pay(original.sourceId, 10500, first);
      const note = await h.add("creditNotes", { ...h.doc, lines: [sale], date: next });
      const replacement = await h.invoice(next, [h.line("Replacement", 20000, 5)]);
      await h.post(`resources/invoices/${replacement.sourceId}/actions/apply_credit`, {
        creditNoteSourceId: note.sourceId,
        amount: 10500,
        date: next,
      });
      await h.pay(replacement.sourceId, 10500, "2026-11-05");
    });
    expect(cash).toEqual(accrual);
    expect(cash).toMatchObject({ profit: 20000, gst: 1000 });
  });
});

describe("every fully settled document: cash totals equal accrual (property test)", () => {
  const rng = (seed: number) => () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  for (let seed = 1; seed <= 12; seed++) {
    it(`random exchange, credit and payment split #${seed}`, async () => {
      const r = rng(seed * 7919);
      const int = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
      const rate = () => [0, 5, 12][int(0, 2)];
      const { cash, accrual } = await books(async (h) => {
        // A sale with up to four lines at mixed rates, maybe one negative (a taxed return).
        const lines = Array.from({ length: int(1, 4) }, (_, i) =>
          h.line(`Item ${i}`, int(100, 40_000) / 100, rate()),
        );
        if (r() < 0.5) lines.push(h.line("Return", -int(100, 9_000) / 100, rate()));
        const inv = await h.invoice("2026-10-01", lines);
        let dueMinor = Math.round(Number(inv.amount) * 100);
        if (dueMinor <= 0) return;
        // Maybe a sales credit at its own rate, applied in full.
        if (r() < 0.6) {
          const creditLine = h.line("Credit", int(100, 6_000) / 100, rate());
          const note = await h.add("creditNotes", {
            ...h.doc,
            lines: [creditLine],
            date: "2026-10-15",
          });
          const creditMinor = Math.round(Number(note.amount) * 100);
          if (creditMinor < dueMinor) {
            await h.post(`resources/invoices/${inv.sourceId}/actions/apply_credit`, {
              creditNoteSourceId: note.sourceId,
              amount: creditMinor / 100,
              date: ["2026-10-15", "2026-11-20"][int(0, 1)],
            });
            dueMinor -= creditMinor;
          } else {
            await h.post(`resources/creditNotes/${note.sourceId}/actions/refund_credit`, {
              amount: creditMinor / 100,
              date: "2026-10-16",
            });
          }
        }
        // The rest in one to three payments over the quarter.
        const parts = int(1, 3);
        for (let i = 0; i < parts && dueMinor > 0; i++) {
          const amt = i === parts - 1 ? dueMinor : int(1, dueMinor);
          await h.pay(inv.sourceId, amt / 100, `2026-1${i}-2${i}`);
          dueMinor -= amt;
        }
      });
      expect(cash, JSON.stringify({ cash, accrual })).toEqual(accrual);
    });
  }
});

// Suggested by ApicVir on #873: a return against the original invoice through an applied credit
// note, with no exchange or replacement invoice.
describe("a return credited against the original invoice reconciles (#873)", () => {
  for (const [returned, gst, profit] of [
    ["taxable", 0, 14000],
    ["untaxed", 500, 13500],
  ] as const) {
    for (const variant of ["credit first", "payment first", "split payment"]) {
      it(`${returned} item returned, ${variant}`, async () => {
        const { cash, accrual } = await books(async (h) => {
          const untaxed = h.line("Untaxed item", 10500, 0);
          const taxable = h.line("Taxable item", 10000, 5);
          const a = await h.invoice(first, [untaxed, taxable]);
          expect(Number(a.amount)).toBe(21000);
          const b = await h.invoice(first, [h.line("Other sale", 3500, 0)]);
          const note = await h.add("creditNotes", {
            ...h.doc,
            lines: [returned === "taxable" ? taxable : untaxed],
            date: next,
            description: "Returned item",
          });
          expect(Number(note.amount)).toBe(10500);
          const apply = () =>
            h.post(`resources/invoices/${a.sourceId}/actions/apply_credit`, {
              creditNoteSourceId: note.sourceId,
              amount: 10500,
              date: next,
            });
          if (variant === "credit first") {
            await apply();
            await h.pay(a.sourceId, 10500, "2026-11-05");
          } else if (variant === "payment first") {
            await h.pay(a.sourceId, 10500, "2026-10-20");
            await apply();
          } else {
            await apply();
            await h.pay(a.sourceId, 4000, "2026-11-05");
            await h.pay(a.sourceId, 6500, "2026-12-05");
          }
          await h.pay(b.sourceId, 3500, "2026-10-20");
        });
        const expected = { profit, gst, pst: 0, netTax: gst, gross: profit + gst };
        expect(accrual).toEqual(expected);
        expect(cash, JSON.stringify(cash)).toEqual(expected);
      });
    }
  }
});

describe("a GST payment leaves the rest payable on both bases (#873)", () => {
  it("pays $500 of the $1,000 GST from the #871 exchange", async () => {
    const r = await books(async (h) => {
      const old = h.line("Original", 10500, 0);
      const original = await h.invoice(first, [old]);
      await h.pay(original.sourceId, 10500, first);
      const note = await h.add("creditNotes", { ...h.doc, lines: [old], date: next });
      const replacement = await h.invoice(next, [h.line("Replacement", 20000, 5)]);
      await h.post(`resources/invoices/${replacement.sourceId}/actions/apply_credit`, {
        creditNoteSourceId: note.sourceId,
        amount: 10500,
        date: next,
      });
      await h.pay(replacement.sourceId, 10500, "2026-11-05");
      await h.post("tax-payments", { taxName: "GST", date: "2026-12-15", amount: "500.00" });
    });
    expect(r.cash.gst).toBe(1000);
    expect(r.owing).toEqual({ cash: 500, accrual: 500 });
    expect(r.payable).toBe(500);
  });
});
