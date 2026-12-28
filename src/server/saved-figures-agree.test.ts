/**
 * A saved record's money reads the same wherever it is shown: the page, the client's link, the printed
 * page and the PDF of an invoice or an estimate, and an expense's tax in the list and its CSV.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { expTaxAmount } from "../client/pages/expenses";
import { importRecordBatch, recordSourceExport } from "../importers/records";
import { storedMoney } from "../shared/money";
import { storedDocumentTotals } from "../shared/stored-totals";
import { pdfTextBoxes } from "./pdf-test-text";
import {
  generateEstimatePdfBuffer,
  generateInvoicePdfBuffer,
  renderEstimatePdfHtml,
  renderInvoicePdfHtml,
} from "./services/pdf-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

const app = createTestApp();
const importedAt = "2026-06-01T00:00:00.000Z";
const ctx = {
  sqlite: app.sqlite,
  importedAt,
  identity: {
    userSourceId: "1",
    businessSourceId: "1",
    accountSourceId: "1",
    baseCurrency: "USD",
    timezone: "UTC",
  },
};
const imported = (kind: string, raw: Record<string, unknown>) =>
  expect(importRecordBatch(ctx, { exportId: "x", mode: "merge" }, kind, [raw]).imported).toBe(1);
async function api(method: string, path: string, body?: unknown) {
  const { status, json } = await app.request(method, `/api/${path}`, body);
  expect(status, `${path} ${json.error}`).toBeLessThan(300);
  return json.data ?? json;
}

let clientSourceId: string;
beforeAll(async () => {
  await api("POST", "setup", {
    business: { ...TEST_BUSINESS, locale: "en-US", currency: "USD" },
    owner: TEST_OWNER,
  });
  recordSourceExport(app.sqlite, { id: "x", createdAt: importedAt });
  clientSourceId = (await api("POST", "resources/clients", { organization: "Acme Inc." })).sourceId;
});
afterAll(() => app.close());

const taxed = { taxName1: "Tax A", taxPercent1: 10 };
const work = { name: "Work", qty: 1, unitCost: 100 };

describe.each([
  ["invoices", renderInvoicePdfHtml, generateInvoicePdfBuffer],
  ["estimates", renderEstimatePdfHtml, generateEstimatePdfBuffer],
] as const)("%s", (kind, html, pdf) => {
  it("adds imported lines at the currency's precision before showing the subtotal", async () => {
    const price = { amount: "10.005", code: "USD" };
    imported(kind, {
      id: 502,
      invoiceid: 502,
      estimateid: 502,
      create_date: "2026-06-01",
      currency_code: "USD",
      amount: { amount: "20.02", code: "USD" },
      vis_state: 0,
      lines: [1, 2].map((lineid) => ({ lineid, qty: "1", unit_cost: price, amount: price })),
    });
    const { token } = await api("GET", `${kind}/502/share-link`);
    const { totals } = await api("GET", `public/${kind}/${token}`);
    expect(totals.subtotal).toBe("20.02");
    expect(html(app.db, "502")).toMatch(/Subtotal<\/td>\s*<td class="val">\$20\.02/);
    const text = pdfTextBoxes(new Uint8Array(pdf(app.db, "502")!)).map((b) => b.text);
    expect(text[text.indexOf("Subtotal") + 1]).toBe("$20.02");
  });

  it.each([
    [
      "with tax",
      { lines: [{ ...work, ...taxed }] },
      { subtotal: "100.00", tax: "10.00", total: "110.00", row: "$10.00" },
    ],
    [
      "with a taxed return on an untaxed sale",
      { lines: [work, { name: "Return", qty: 1, unitCost: -10, ...taxed }] },
      { subtotal: "90.00", tax: "-1.00", total: "89.00", row: "-$1.00" },
    ],
    [
      "with a taxed sale and its full return",
      { lines: [work, { ...work, ...taxed }, { ...work, ...taxed, unitCost: -100 }] },
      { subtotal: "100.00", tax: "0.00", total: "100.00", row: null },
    ],
    [
      "discounted by 100%",
      { lines: [work], discountPercent: 100 },
      { subtotal: "100.00", tax: "0.00", total: "0.00", row: null },
    ],
  ])("%s", async (_, body, want) => {
    const doc = await api("POST", `resources/${kind}`, {
      clientSourceId,
      currencyCode: "USD",
      ...body,
    });
    expect(doc.amount).toBe(want.total);

    const page = storedDocumentTotals(doc.lines, doc);
    expect(storedMoney(page.subtotal, "USD")).toBe(want.subtotal);
    expect(storedMoney(page.taxTotal, "USD")).toBe(want.tax);
    expect(storedMoney(page.total, "USD")).toBe(want.total);

    const { token } = await api("GET", `${kind}/${doc.sourceId}/share-link`);
    expect((await api("GET", `public/${kind}/${token}`)).totals).toMatchObject({
      subtotal: want.subtotal,
      taxTotal: want.tax,
      total: want.total,
    });

    const text = pdfTextBoxes(new Uint8Array(pdf(app.db, doc.sourceId)!))
      .map((b) => b.text)
      .join(" ");
    const printed = html(app.db, doc.sourceId)!;
    for (const shown of [printed, text]) {
      expect(shown).toContain(want.subtotal);
      expect(shown).toContain(want.total);
      if (want.row) {
        expect(shown).toContain("Tax A (10%)");
        expect(shown).toContain(want.row);
      } else expect(shown).not.toContain("Tax A");
    }
  });
});

it.each(["invoices", "estimates"] as const)(
  "charges a compound tax the same way on %s that have only their raw copy",
  async (kind) => {
    const doc = await api("POST", `resources/${kind}`, {
      clientSourceId,
      currencyCode: "USD",
      lines: [{ ...work, ...taxed, taxName2: "Tax B", taxPercent2: 5, compoundedTax: true }],
    });
    const [line] = doc.lines;
    app.sqlite.exec(
      kind === "invoices" ? "DELETE FROM invoice_lines" : "DELETE FROM estimate_lines",
    );
    app.sqlite.prepare(`UPDATE ${kind} SET raw_json = ? WHERE source_id = ?`).run(
      JSON.stringify({
        lines: [
          {
            lineid: 1,
            name: "Work",
            qty: "1",
            unit_cost: { amount: "100.00", code: "USD" },
            amount: { amount: "100.00", code: "USD" },
            taxName1: "Tax A",
            taxAmount1: "10",
            taxName2: "Tax B",
            taxAmount2: "5",
            compounded_tax: true,
          },
        ],
      }),
      doc.sourceId,
    );
    const [raw] = (await api("GET", `resources/${kind}/${doc.sourceId}`)).lines;
    expect([raw.amount, raw.taxAmount1, raw.taxAmount2]).toEqual(["100.00", "10.00", "5.50"]);
    const print = kind === "invoices" ? renderInvoicePdfHtml : renderEstimatePdfHtml;
    expect(print(app.db, doc.sourceId)).toContain("$5.50");
    expect(line.amount).toBe("100.00");
  },
);

it("does not give an unnamed imported tax the registration of a tax called Tax", async () => {
  await api("POST", "resources/taxes", { name: "Tax", amount: "5", number: "REG-123" });
  const amount = { amount: "10.00", code: "USD" };
  imported("invoices", {
    id: 750,
    invoiceid: 750,
    create_date: "2026-06-01",
    currency_code: "USD",
    amount: { amount: "11.00", code: "USD" },
    vis_state: 0,
    lines: [{ lineid: 1, qty: "1", unit_cost: amount, amount, taxAmount1: "10" }],
  });
  const html = renderInvoicePdfHtml(app.db, "750")!;
  expect(html.match(/Tax \([^)]+\)/)?.[0]).toBe("Tax (10%)");
});

it("keeps the tax of an imported estimate that was rounded once, as an invoice's is", async () => {
  // 0.05 at 8.875% and 9.975% is 0.00 and 0.00 a line, and 0.01 and 0.01 on the two lines together.
  const line = {
    amount: { amount: "0.05", code: "USD" },
    unit_cost: { amount: "0.05", code: "USD" },
    qty: "1",
    taxName1: "Tax A",
    taxAmount1: "8.875",
    taxName2: "Tax B",
    taxAmount2: "9.975",
  };
  for (const kind of ["invoices", "estimates"]) {
    imported(kind, {
      id: 501,
      invoiceid: 501,
      estimateid: 501,
      create_date: "2026-06-01",
      currency_code: "USD",
      amount: { amount: "0.12", code: "USD" },
      vis_state: 0,
      lines: [1, 2].map((lineid) => ({ ...line, lineid })),
    });
    const doc = await api("GET", `resources/${kind}/501`);
    expect(doc.amount).toBe("0.12");
    expect(doc.taxTotal, kind).toBe("0.02");
  }
});

it("shows an imported expense's tax in the list when FreshBooks sent only its rates", async () => {
  imported("expenses", {
    id: 801,
    expenseid: 801,
    vis_state: 0,
    vendor: "Paper Co.",
    date: "2026-06-01",
    amount: { amount: "115.50", code: "USD" },
    taxName1: "Tax A",
    taxPercent1: "10",
    taxName2: "Tax B",
    taxPercent2: "5",
    compounded_tax: true,
  });
  const detail = await api("GET", "expenses/801");
  expect(detail.taxes.map((t: { tax_amount: string }) => t.tax_amount)).toEqual(["10.00", "5.50"]);
  const page = (await api("GET", "expenses/page?q=Paper")).rows;
  const exported = await api("GET", "expenses?includeArchived=true&q=Paper");
  for (const rows of [page, exported]) {
    expect(rows).toHaveLength(1);
    expect(expTaxAmount(rows[0])).toBe(15.5);
  }
});
