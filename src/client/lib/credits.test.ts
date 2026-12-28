import { afterEach, expect, it, vi } from "vite-plus/test";
import type { GenericRow } from "./api";
import { applyCreditsToInvoice } from "./credits";

afterEach(() => vi.unstubAllGlobals());

it("sends each credit under the same id when Apply is pressed again after a lost answer", async () => {
  const sent: Array<Record<string, unknown>> = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    if (sent.length === 2) throw new TypeError("network lost");
    return Response.json({ ok: true });
  });
  const credit = (sourceId: string) =>
    ({ sourceId, amount: "10.00", remainingAmount: "10.00" }) as unknown as GenericRow;
  const [a, b] = [credit("a"), credit("b")];

  await expect(applyCreditsToInvoice("inv", [a, b], 20_000, "form-1")).rejects.toThrow();
  await applyCreditsToInvoice("inv", [a, b], 20_000, "form-1");
  const ids = sent.map((s) => [s.creditNoteSourceId, s.requestId]);
  expect(ids.slice(2)).toEqual(ids.slice(0, 2));
  expect(ids[0][1]).not.toBe(ids[1][1]);

  // The list was read again and the first credit is used up: the second keeps its own id.
  sent.length = 2;
  await applyCreditsToInvoice("inv", [b], 10_000, "form-1");
  expect([sent[2].creditNoteSourceId, sent[2].requestId]).toEqual(ids[1]);
});
