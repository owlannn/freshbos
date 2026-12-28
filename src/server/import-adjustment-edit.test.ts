/** Editing an imported invoice keeps the line that holds a difference in the source total out of the discount. */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { apiLineFromPaper, badDebtLines } from "../client/pages/documents/invoice-list";
import { copyLines } from "../client/pages/documents/line-taxes";
import { computeDocumentTotals } from "../client/pages/documents/totals";
import { mapRawLinesToPaperLines, paperDocToApiBody } from "../client/pages/forms";
import type { PaperDocumentData } from "../client/components/kit/PaperDocument";
import { importRecordBatch, recordSourceExport } from "../importers/records";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let app: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  app?.close();
  app = undefined;
});

const usd = (amount: string) => ({ amount, code: "USD" });

/** $100 of work less 10%, that the source says comes to $100: a $10 difference. */
async function imported() {
  const t = (app = createTestApp());
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  recordSourceExport(t.sqlite, { id: "x", createdAt: "2026-12-21T00:00:00.000Z" });
  const result = importRecordBatch(
    {
      sqlite: t.sqlite,
      importedAt: "2026-12-21T00:00:00.000Z",
      identity: {
        userSourceId: "1",
        businessSourceId: "1",
        accountSourceId: "1",
        baseCurrency: "USD",
        timezone: "UTC",
      },
    },
    { exportId: "x", mode: "merge" },
    "invoices",
    [
      {
        id: 21,
        invoiceid: 21,
        invoice_number: "I-21",
        create_date: "2026-06-01",
        due_date: "2026-07-01",
        currency_code: "USD",
        vis_state: 0,
        v3_status: "sent",
        status: 2,
        discount_value: "10",
        discount_total: usd("-10.00"),
        amount: usd("100.00"),
        outstanding: usd("100.00"),
        paid: usd("0.00"),
        lines: [
          {
            lineid: 1,
            type: 0,
            name: "Work",
            qty: "1",
            unit_cost: usd("100.00"),
            amount: usd("100.00"),
          },
        ],
      },
    ],
  );
  expect(result.failed ?? []).toEqual([]);
  const get = async () => (await t.request("GET", "/api/resources/invoices/21")).json.data;
  const put = async (body: unknown) => {
    const res = await t.request("PUT", "/api/resources/invoices/21", body);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
  };
  return { t, get, put };
}

describe("editing an imported invoice with an import difference line", () => {
  it("does not add the import difference to the catalog as a saleable item", async () => {
    const { t, get, put } = await imported();
    const lines = mapRawLinesToPaperLines((await get()).rawJson);
    await put({ lines: lines.map(apiLineFromPaper) });
    const items = await t.request("GET", "/api/resources/items");
    expect(items.json.data.map((item: { name: string }) => item.name)).toEqual(["Work"]);
  });

  it("keeps its total when the editor saves it, more than once", async () => {
    const { get, put } = await imported();
    for (let i = 0; i < 2; i++) {
      const before = await get();
      expect(before.amount).toBe("100.00");
      const lines = mapRawLinesToPaperLines(before.rawJson);
      expect(lines.map((l) => l.name)).toEqual(["Work", "Import difference"]);
      // The editor shows the total it saves.
      expect(computeDocumentTotals(lines, { discountPercent: 10, currency: "USD" }).total).toBe(
        100,
      );
      const body = paperDocToApiBody({
        type: "invoice",
        lines,
        currencyCode: "USD",
        discountPercent: 10,
        documentNumber: before.invoiceNumber,
        issueDate: before.createDate,
        dueDate: before.dueDate,
      } as unknown as PaperDocumentData);
      await put({ lines: body.lines, discountValue: 10, notes: `Edit ${i}` });
    }
    expect((await get()).amount).toBe("100.00");
  });

  it("keeps its total when the API sends the lines back without the mark, or only the discount", async () => {
    const { get, put } = await imported();
    await put({
      lines: [
        { name: "Work", qty: 1, unitCost: 100 },
        { name: "Import difference", qty: 1, unitCost: 10 },
      ],
      discountValue: 10,
    });
    expect((await get()).amount).toBe("100.00");
    await put({ discountValue: 20 });
    // 20% off the $100 of work, and the $10 difference as it was.
    expect((await get()).amount).toBe("90.00");
  });

  it("writes the whole balance off as bad debt", async () => {
    const { get, put } = await imported();
    const lines = mapRawLinesToPaperLines((await get()).rawJson);
    const badDebt = badDebtLines(lines, { discountPercent: 10, paid: 0, currency: "USD" })!;
    expect(badDebt.map((l) => l.rate)).toEqual([-100, -10]);
    await put({ lines: [...lines, ...badDebt].map(apiLineFromPaper) });
    expect((await get()).amount).toBe("0.00");
  });

  it("leaves the difference out of a duplicate, which bills the work only", async () => {
    const { t, get } = await imported();
    expect(copyLines((await get()).rawJson.lines).map((l) => l.name)).toEqual(["Work"]);
    const copy = await t.request("POST", "/api/resources/invoices/21/actions/duplicate", {});
    expect(copy.status, JSON.stringify(copy.json)).toBe(200);
    expect(copy.json.data.amount).toBe("90.00");
  });
});
