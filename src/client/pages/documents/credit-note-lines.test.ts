import { describe, expect, it } from "vite-plus/test";
import {
  clearInvalidCreditLineProjects,
  creditDraftProblem,
  creditDraftsFromInvoice,
  creditDraftToApiLines,
  creditDraftTotals,
  creditLineProjectId,
  creditNotePreviewLines,
  creditNoteProjectChoices,
  creditNoteToDrafts,
  emptyCreditLine,
} from "./credit-note-lines";

const line = (over: Partial<ReturnType<typeof emptyCreditLine>> = {}) => ({
  ...emptyCreditLine("l1"),
  name: "Design refund",
  rate: "200",
  taxName1: "GST",
  taxPercent1: 5,
  taxName2: "PST",
  taxPercent2: 7,
  ...over,
});

describe("New Credit Note lines", () => {
  it("adds each line's taxes like an invoice (200 + GST 10 + PST 14 = 224)", () => {
    const totals = creditDraftTotals([line()]);
    expect(totals.subtotal).toBe(200);
    expect(totals.taxes.map((t) => [t.name, t.amount])).toEqual([
      ["GST", 10],
      ["PST", 14],
    ]);
    expect(totals.total).toBe(224);
  });

  it("compounds a compound second tax on the line plus the first", () => {
    const totals = creditDraftTotals(
      [line({ rate: "2000", taxName2: "QST", taxPercent2: 9.975 })],
      (n) => n === "QST",
    );
    expect(totals.total).toBe(2309.48);
  });

  it("sends lines with names and percents the API taxes", () => {
    const [api] = creditDraftToApiLines([line(), emptyCreditLine("blank")], "USD");
    expect(creditDraftToApiLines([line(), emptyCreditLine("blank")], "USD")).toHaveLength(1);
    expect(api).toMatchObject({
      name: "Design refund",
      qty: 1,
      unitCost: 200,
      taxName1: "GST",
      taxPercent1: 5,
      taxName2: "PST",
      taxPercent2: 7,
    });
  });

  it("validates the displayed credit when a return leaves one cent", () => {
    const lines = ["10.09", "10.09", "-20.17"].map((rate) => line({ rate, taxName2: "" }));
    const draft = creditDraftTotals(lines, undefined, "CAD", true);
    expect(draft.total).toBe(0.01);
    expect(creditDraftProblem(lines, "CAD", draft.total)).toBeNull();
  });

  it("refuses an empty credit, a zero rate and the same tax twice", () => {
    expect(creditDraftProblem([emptyCreditLine("x")])).toMatch(/Add a line/);
    expect(creditDraftProblem([line({ rate: "0" })])).toMatch(/rate/);
    expect(creditDraftProblem([line({ rate: "-10" })])).toMatch(/more than zero/);
    expect(creditDraftProblem([line({ taxName2: "gst", taxPercent2: 5 })])).toMatch(/same tax/);
    expect(creditDraftProblem([line()])).toBeNull();
  });
});

describe("credit note preview lines", () => {
  const fallback = { name: "Prepayment / Credit Note", description: "Credit" };

  it("keeps imported lines and rates when tax was rounded once on the credit", () => {
    const raw = { unit_cost: { amount: "10.10" }, taxName1: "GST", taxAmount1: "5" };
    const note = {
      amount: "21.21",
      linesJson: [raw, raw],
      lines: ["0.50", "0.51"].map((taxAmount1) => ({
        amount: "10.10",
        taxName1: "GST",
        taxAmount1,
        rawJson: raw,
      })),
    };
    const { totals } = creditNotePreviewLines(note, fallback);
    expect(totals.taxes).toMatchObject([{ name: "GST", percent: 5, amount: 1.01 }]);
    expect(totals.total).toBe(21.21);
    expect(creditNoteToDrafts(note).map((l) => l.taxPercent1)).toEqual([5, 5]);
  });

  it("shows the stored lines and taxes when they make the credit's amount", () => {
    const { lines, totals } = creditNotePreviewLines(
      {
        amount: "224.00",
        linesJson: [
          {
            name: "Design refund",
            qty: 1,
            unitCost: 200,
            taxName1: "GST",
            taxRate1: 5,
            taxName2: "PST",
            taxRate2: 7,
          },
        ],
      },
      fallback,
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ name: "Design refund", taxPercent1: 5, taxPercent2: 7 });
    expect(totals.subtotal).toBe(200);
    expect(totals.taxes.map((t) => t.amount)).toEqual([10, 14]);
    expect(totals.total).toBe(224);
  });

  it("falls back to one line for the amount when there's no line detail", () => {
    const { lines, totals } = creditNotePreviewLines({ amount: "190.52", linesJson: [] }, fallback);
    expect(lines).toEqual([expect.objectContaining({ name: fallback.name, rate: 190.52 })]);
    expect(totals).toEqual({ subtotal: 190.52, taxes: [], total: 190.52 });
  });
});

describe("editing a saved credit note", () => {
  it("turns its stored lines back into form lines with their taxes", () => {
    const drafts = creditNoteToDrafts({
      amount: "112.00",
      linesJson: [
        {
          name: "Credit",
          qty: 1,
          unitCost: 100,
          taxName1: "GST",
          taxPercent1: 5,
          taxName2: "PST",
          taxPercent2: 7,
        },
      ],
    });
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      name: "Credit",
      qty: "1",
      rate: "100",
      taxName1: "GST",
      taxPercent1: 5,
      taxName2: "PST",
      taxPercent2: 7,
    });
    expect(creditDraftTotals(drafts).total).toBe(112);
  });

  it("makes one line for a credit without line detail", () => {
    const drafts = creditNoteToDrafts({ amount: "40.00", description: "Imported credit" });
    expect(drafts.map((d) => [d.rate, d.taxName1])).toEqual([["40", ""]]);
  });

  it("keeps each line's assigned project across API payload, preview, and edit drafts", () => {
    const [api] = creditDraftToApiLines([line({ projectSourceId: "p-1" })], "USD");
    expect(api).toMatchObject({ projectSourceId: "p-1", project_id: "p-1" });

    const [noProj] = creditDraftToApiLines([line({ projectSourceId: "" })], "USD");
    expect(noProj).not.toHaveProperty("project_id");
    expect(noProj).not.toHaveProperty("projectSourceId");

    const { lines } = creditNotePreviewLines(
      {
        amount: "224.00",
        linesJson: [
          {
            name: "Design refund",
            qty: 1,
            unitCost: 200,
            taxName1: "GST",
            taxRate1: 5,
            taxName2: "PST",
            taxRate2: 7,
            project_id: "p-1",
          },
        ],
      },
      { name: "Credit", description: "" },
    );
    expect(lines[0]?.projectSourceId).toBe("p-1");

    const drafts = creditNoteToDrafts({
      amount: "100.00",
      lines: [
        {
          name: "Refund",
          rawJson: { name: "Refund", qty: 1, unitCost: 100, project_id: "p-2" },
        },
      ],
    });
    expect(drafts[0]?.projectSourceId).toBe("p-2");
    expect(creditLineProjectId({ rawJson: { project_id: "p-3" } })).toBe("p-3");
  });
});

describe("credit note line project picker (#1006)", () => {
  const projects = [
    { sourceId: "p-acme-1", clientSourceId: "c-acme", title: "Website", visibilityState: 0 },
    { sourceId: "p-acme-arch", clientSourceId: "c-acme", title: "Legacy", visibilityState: 2 },
    { sourceId: "p-acme-del", clientSourceId: "c-acme", title: "Removed", visibilityState: 1 },
    { sourceId: "p-internal", clientSourceId: null, title: "Internal", internal: true },
    { sourceId: "p-other", clientSourceId: "c-other", title: "Other Site", visibilityState: 0 },
  ];

  it("offers only the selected client's non-deleted projects matching the credit note currency", () => {
    const usd = creditNoteProjectChoices(projects, {
      clientSourceId: "c-acme",
      creditCurrency: "USD",
      clientCurrency: "USD",
      businessCurrency: "USD",
    });
    expect(usd.map((p) => p.sourceId)).toEqual(["p-acme-1", "p-acme-arch"]);

    // Credit note in EUR for a USD client: none of the client's USD projects are offered.
    const eur = creditNoteProjectChoices(projects, {
      clientSourceId: "c-acme",
      creditCurrency: "EUR",
      clientCurrency: "USD",
      businessCurrency: "USD",
    });
    expect(eur).toEqual([]);

    // Editing a credit note keeps an already-assigned project offered.
    const kept = creditNoteProjectChoices(projects, {
      clientSourceId: "c-acme",
      creditCurrency: "EUR",
      clientCurrency: "USD",
      businessCurrency: "USD",
      keepIds: new Set(["p-acme-1"]),
    });
    expect(kept.map((p) => p.sourceId)).toEqual(["p-acme-1"]);
  });

  it("clears invalid project selections when client or currency changes", () => {
    const initial = [line({ id: "l1", projectSourceId: "p-acme-1" }), line({ id: "l2" })];
    const unchanged = clearInvalidCreditLineProjects(initial, new Set(["p-acme-1"]));
    expect(unchanged).toBe(initial);

    const cleared = clearInvalidCreditLineProjects(initial, new Set(["p-other"]));
    expect(cleared.map((l) => l.projectSourceId)).toEqual(["", ""]);
  });

  it("defaults each credit note line's project when copying from an invoice", () => {
    const drafts = creditDraftsFromInvoice(
      {
        projectSourceId: "p-fallback",
        lines: [
          {
            name: "Design",
            description: "Sprint 1",
            quantity: "2",
            unitCostAmount: "150",
            taxName1: "GST",
            taxRate1: "5",
            rawJson: { project_id: "p-1" },
          },
          {
            name: "Support",
            quantity: "1",
            unitCostAmount: "50",
            rawJson: {},
          },
        ],
      },
      new Set(["p-1", "p-fallback"]),
    );
    expect(
      drafts.map((d) => [d.name, d.qty, d.rate, d.taxName1, d.taxPercent1, d.projectSourceId]),
    ).toEqual([
      ["Design", "2", "150", "GST", 5, "p-1"],
      ["Support", "1", "50", "", null, "p-fallback"],
    ]);

    // Drops projects that aren't valid for the credit note's currency.
    const filtered = creditDraftsFromInvoice(
      {
        lines: [
          { name: "Design", quantity: "1", unitCostAmount: "100", rawJson: { project_id: "p-1" } },
        ],
      },
      new Set(),
    );
    expect(filtered[0]?.projectSourceId).toBe("");
  });
});
