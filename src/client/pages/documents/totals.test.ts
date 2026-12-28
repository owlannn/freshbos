import { describe, expect, it } from "vite-plus/test";
import { storedDocumentTotals } from "../../../shared/stored-totals";
import { computeDocumentTotals } from "./totals";
import { editorTaxes } from "./editor-taxes";

it("shows an unnamed imported tax in the saved total like the PDF and ledger", () => {
  const totals = storedDocumentTotals(
    [{ amount: "20", taxName1: null, taxRate1: "5", taxAmount1: "1" }],
    { amount: "21" },
  );
  expect(totals.taxes).toMatchObject([{ name: "Tax", percent: 5, amount: 1 }]);
  expect(totals.subtotal + totals.taxTotal).toBe(totals.total);
});

describe("computeDocumentTotals", () => {
  it("keeps the deposit base within the total when crediting a prior late fee", () => {
    const totals = computeDocumentTotals([
      { name: "Consulting", rate: 1000, qty: 1 },
      { name: "Late Fee", rate: -200, qty: 1 },
    ]);
    expect(totals).toMatchObject({ total: 800, depositBase: 800 });
  });

  it("applies the discount before tax", () => {
    const t = computeDocumentTotals([{ rate: 100, qty: 1, taxName1: "VAT", taxPercent1: 20 }], {
      discountPercent: 10,
    });
    expect(t.subtotal).toBe(100);
    expect(t.discountAmount).toBe(10);
    expect(t.taxTotal).toBe(18);
    expect(t.total).toBe(108);
  });

  it("supports two taxes per line and rounds to the cent without float drift", () => {
    const t = computeDocumentTotals([
      { rate: 0.1, qty: 3, taxName1: "GST", taxPercent1: 5, taxName2: "PST", taxPercent2: 7 },
      { rate: 0.2, qty: 1 },
    ]);
    expect(t.subtotal).toBe(0.5);
    expect(t.taxes.map((x) => x.name)).toEqual(["GST", "PST"]);
    expect(t.total).toBe(0.54);
  });

  it("returns zero totals for an empty document", () => {
    const t = computeDocumentTotals([]);
    expect(t).toMatchObject({ subtotal: 0, discountAmount: 0, taxTotal: 0, total: 0, taxes: [] });
  });
});

import { copyLineTaxes, lineTaxPercent } from "./line-taxes";

describe("line taxes", () => {
  it("prefers the explicit percent and keeps the second tax when copying", () => {
    const line = {
      taxName1: "VAT",
      taxPercent1: 20,
      taxAmount1: "999",
      taxName2: "City",
      taxAmount2: "2.5",
    };
    expect(lineTaxPercent(line, 1)).toBe(20);
    expect(lineTaxPercent(line, 2)).toBe(2.5);
    expect(copyLineTaxes(line)).toMatchObject({
      taxName1: "VAT",
      taxRate1: 20,
      taxName2: "City",
      taxRate2: 2.5,
    });
  });
});

describe("computeDocumentTotals with compound taxes", () => {
  const isCompound = (name: string) => name === "PST";
  const line = { rate: 1000, qty: 1 };

  it("charges a compound second tax on the line plus the first, as the server saves it", () => {
    const t = computeDocumentTotals(
      [{ ...line, taxName1: "GST", taxPercent1: 5, taxName2: "PST", taxPercent2: 7 }],
      { isCompound, taxNumbers: { GST: "GST-0001" } },
    );
    expect(t.taxes).toEqual([
      { name: "GST", percent: 5, registrationNumber: "GST-0001", amount: 50 },
      { name: "PST", percent: 7, registrationNumber: undefined, amount: 73.5 },
    ]);
    expect(t.total).toBe(1123.5);
  });

  it("compounds a compound tax chosen first on top of the second", () => {
    const t = computeDocumentTotals(
      [{ ...line, taxName1: "PST", taxPercent1: 7, taxName2: "GST", taxPercent2: 5 }],
      { isCompound },
    );
    expect(t.total).toBe(1123.5);
  });

  it("follows a stored line's compounding when there is no tax list", () => {
    const stored = { ...line, taxName1: "GST", taxPercent1: 5, taxName2: "PST", taxPercent2: 7 };
    expect(computeDocumentTotals([{ ...stored, compoundedTax: true }]).total).toBe(1123.5);
    expect(computeDocumentTotals([stored]).total).toBe(1120);
  });

  it("still charges a deleted tax on top of the other one, as the server saves it", () => {
    const saved = [
      {
        ...line,
        taxName1: "GST",
        taxPercent1: 5,
        taxName2: "PST",
        taxPercent2: 7,
        compoundedTax: true,
      },
    ];
    const deleted = {
      id: 1,
      name: "PST",
      sourceId: "1",
      compound: true,
      visibilityState: 1,
      amount: "7",
      number: null,
    };
    expect(computeDocumentTotals(saved, editorTaxes([deleted])).total).toBe(1123.5);
    const active = {
      ...deleted,
      id: 2,
      sourceId: "2",
      name: "pst",
      compound: false,
      visibilityState: 0,
    };
    expect(computeDocumentTotals(saved, editorTaxes([deleted, active])).total).toBe(1120);
    // A renamed tax no longer matches the old name on the server.
    expect(computeDocumentTotals(saved, editorTaxes([{ ...active, name: "Other" }])).total).toBe(
      1120,
    );
  });
});
