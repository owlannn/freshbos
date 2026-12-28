/** A credit made from an invoice comes to what the invoice charged, discount and taxes included. */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  creditDraftProblem,
  creditDraftsFromInvoice,
  creditDraftToApiLines,
  creditDraftTotals,
  creditNoteToDrafts,
} from "../client/pages/documents/credit-note-lines";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let app: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
});
afterEach(() => app.close());

async function api(method: string, path: string, body?: unknown) {
  const r = await app.request(method, `/api/${path}`, body);
  if (r.status < 200 || r.status >= 300) throw Error(`${path} ${r.status} ${r.json.error}`);
  return r.json.data;
}

const gst = { taxName1: "GST", taxPercent1: 5 };
const qst = { taxName2: "QST", taxPercent2: 9.975 };
const CASES: Array<[string, Record<string, unknown>, string]> = [
  [
    "a negative bad debt line",
    {
      discountValue: 10,
      lines: [
        { name: "Work", qty: 1, unitCost: 100, ...gst },
        { name: "Bad Debt", qty: 1, unitCost: -40, ...gst },
      ],
    },
    "56.70",
  ],
  [
    "a returned item",
    {
      discountValue: 10,
      lines: [
        { name: "Work", qty: 1, unitCost: 100 },
        { name: "Return", qty: -1, unitCost: 20 },
      ],
    },
    "72.00",
  ],
  [
    "a line discounted to zero",
    {
      discountValue: 60,
      lines: [
        { name: "Work", qty: 1, unitCost: 100 },
        { name: "Extra", qty: 1, unitCost: 0.01 },
      ],
    },
    "40.00",
  ],
  [
    "a discounted rate that cannot be expressed in four decimals",
    { discountTotal: 0.01, lines: [{ name: "Labels", qty: 300, unitCost: 1 }] },
    "299.99",
  ],
  [
    "stored compound tax after the tax settings change",
    {
      discountValue: 10,
      lines: [{ name: "Work", qty: 1, unitCost: 100, ...gst, ...qst, compoundedTax: true }],
    },
    "103.93",
  ],
  [
    "10% off, with a tax",
    {
      discountValue: 10,
      lines: [{ name: "Work", qty: 1, unitCost: 100, taxName1: "VAT", taxPercent1: 10 }],
    },
    "99.00",
  ],
  [
    "10% off, a quantity that keeps its rate",
    { discountValue: 10, lines: [{ name: "Work", qty: 2, unitCost: 50 }] },
    "90.00",
  ],
  [
    "an awkward percent over several lines and taxes",
    {
      discountValue: 7.5,
      lines: [
        { name: "A", qty: 3, unitCost: 33.33, ...gst, ...qst },
        { name: "B", qty: 0.333333, unitCost: 100, ...gst },
        { name: "C", qty: 1, unitCost: 0.07 },
      ],
    },
    "",
  ],
  [
    "a fixed discount",
    {
      discountTotal: 10,
      lines: [
        { name: "A", qty: 3, unitCost: 11.11, ...gst },
        { name: "B", qty: 1, unitCost: 20 },
      ],
    },
    "",
  ],
  [
    "yen",
    {
      currencyCode: "JPY",
      discountValue: 10,
      lines: [
        { name: "A", qty: 3, unitCost: 333, ...gst },
        { name: "B", qty: 1, unitCost: 55 },
      ],
    },
    "",
  ],
  [
    "dinar",
    {
      currencyCode: "KWD",
      discountValue: 10,
      lines: [
        { name: "A", qty: 3, unitCost: 1.115, ...gst },
        { name: "B", qty: 1, unitCost: 0.555 },
      ],
    },
    "",
  ],
  ["no discount", { lines: [{ name: "A", qty: 0.333333, unitCost: 100.1234, ...gst }] }, ""],
];

describe("a credit made from an invoice", () => {
  it.each(CASES)("equals the invoice: %s", async (_name, body, total) => {
    const client = await api("POST", "resources/clients", { organization: "Acme Inc." });
    const { sourceId } = await api("POST", "resources/invoices", {
      clientSourceId: client.sourceId,
      status: "sent",
      ...body,
    });
    const invoice = await api("GET", `resources/invoices/${sourceId}`);
    if (total) expect(invoice.amount).toBe(total);

    // The API's copy.
    const copy = await api("POST", "resources/creditNotes", { invoiceSourceId: sourceId });
    expect(copy.amount).toBe(invoice.amount);

    // The credit form's copy: what it shows, and what it saves.
    const drafts = creditDraftsFromInvoice(invoice);
    const currency = invoice.currencyCode;
    expect(creditDraftProblem(drafts, currency)).toBeNull();
    expect(creditDraftTotals(drafts, () => false, currency).total).toBe(Number(invoice.amount));
    const saved = await api("POST", "resources/creditNotes", {
      clientSourceId: client.sourceId,
      currencyCode: currency,
      lines: creditDraftToApiLines(drafts, currency),
    });
    expect(saved.amount).toBe(invoice.amount);
    const reopened = creditNoteToDrafts(saved);
    expect(creditDraftTotals(reopened, () => false, currency).total).toBe(Number(invoice.amount));
    expect(creditDraftProblem(creditNoteToDrafts(copy), currency)).toBeNull();
  });

  it("keeps the quantity when the rate after the discount is exact", async () => {
    const { sourceId } = await api("POST", "resources/invoices", {
      status: "sent",
      discountValue: 10,
      lines: [
        { name: "Work", qty: 2, unitCost: 50 },
        { name: "Not billed", qty: 0, unitCost: 50 },
      ],
    });
    const drafts = creditDraftsFromInvoice(await api("GET", `resources/invoices/${sourceId}`));
    expect(drafts.map((l) => [l.name, l.qty, l.rate])).toEqual([["Work", "2", "45"]]);
    const copy = await api("POST", "resources/creditNotes", { invoiceSourceId: sourceId });
    expect(creditNoteToDrafts(copy).map((l) => [l.name, l.qty, l.rate])).toEqual([
      ["Work", "2", "45"],
    ]);
  });

  it("leaves a late fee out, and gives it none of the discount", async () => {
    const { sourceId } = await api("POST", "resources/invoices", {
      status: "sent",
      discountValue: 10,
      lines: [
        { name: "Work", qty: 1, unitCost: 100 },
        { name: "Late Fee", qty: 1, unitCost: 25, lateFee: true },
      ],
    });
    const invoice = await api("GET", `resources/invoices/${sourceId}`);
    expect(invoice.amount).toBe("115.00");
    const copy = await api("POST", "resources/creditNotes", { invoiceSourceId: sourceId });
    expect(copy.amount).toBe("90.00");
    const [listed] = await api("GET", "resources/invoices");
    expect(creditDraftTotals(creditDraftsFromInvoice(listed)).total).toBe(90);
  });
});
