import { describe, expect, it } from "vite-plus/test";
import { ApiError } from "./api";
import { markInvoicePaid, recordBulkPayment } from "./mark-paid";

describe("mark-paid clientRequestId", () => {
  it("sends one clientRequestId per markInvoicePaid call and reuses it across a balance_changed retry", async () => {
    const sent: Array<Record<string, unknown>> = [];
    let calls = 0;
    const send = async (_path: string, _method: string, body: unknown) => {
      sent.push(body as Record<string, unknown>);
      calls += 1;
      if (calls === 1)
        throw new ApiError(409, "balance changed", {
          code: "balance_changed",
          outstanding: "60.00",
        });
      return { ok: true };
    };

    const result = await markInvoicePaid(
      send,
      { sourceId: "inv-1", clientSourceId: "c-1", currencyCode: "USD", outstanding: "100.00" },
      { date: "2026-02-10", type: "Check", note: "Marked as paid", clientRequestId: "mp-1" },
    );
    expect(result).toEqual({ status: "paid", amount: "60.00" });
    expect(sent).toHaveLength(2);
    expect(sent[0].clientRequestId).toBe("mp-1");
    expect(sent[1].clientRequestId).toBe("mp-1");
    expect(sent[1].amount).toBe("60.00");
  });

  it("sends the provided clientRequestId on recordBulkPayment", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const send = async (_path: string, _method: string, body: unknown) => {
      sent.push(body as Record<string, unknown>);
      return { ok: true };
    };

    const result = await recordBulkPayment(
      send,
      { sourceId: "inv-2", clientSourceId: "c-1", currencyCode: "USD", outstanding: "100.00" },
      {
        date: "2026-02-10",
        type: "Check",
        note: "Partial",
        amount: "40.00",
        clientRequestId: "bulk-2",
      },
    );
    expect(result).toEqual({ status: "paid", amount: "40.00" });
    expect(sent).toHaveLength(1);
    expect(sent[0].clientRequestId).toBe("bulk-2");
  });
});
