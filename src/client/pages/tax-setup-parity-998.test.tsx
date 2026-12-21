// #998: Client unit & render tests for catalogItemTax (two default taxes + compound rule),
// vendor default taxes on bill lines, and permission-gated inline "+ Create Tax".
import { describe, expect, it } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { catalogItemTax } from "./documents/catalog-tax";
import { applyVendorTaxesToBillLines, blankBillLine, vendorDefaultTaxes } from "./bill-lines";
import { OtherIncomeForm } from "./other-income-form";
import { useBillForm } from "./bill-form";
import { CREATE_TAX } from "../components/kit/paper-editor-modals";
import { SESSION_QUERY_KEY } from "../lib/session";
import { ROLE_DEFINITIONS } from "../../shared/roles";
import type { RoleName } from "../../shared/roles";
import { ToastProvider } from "../components/toast";

const taxRows = [
  {
    sourceId: "1",
    name: "GST",
    amount: "5",
    compound: false,
    rawJson: { name: "GST", amount: "5" },
  },
  {
    sourceId: "2",
    name: "PST",
    amount: "7",
    compound: false,
    rawJson: { name: "PST", amount: "7" },
  },
  {
    sourceId: "3",
    name: "QST",
    amount: "9.975",
    compound: true,
    rawJson: { name: "QST", amount: "9.975", compound: true },
  },
  {
    sourceId: "4",
    name: "Zero-Rated",
    amount: "0",
    compound: false,
    rawJson: { name: "Zero-Rated", amount: "0" },
  },
];

describe("catalogItemTax (#998)", () => {
  it("applies both default taxes from a saved item or service", () => {
    expect(
      catalogItemTax({ tax1: 1, tax2: 2 }, taxRows, { tax1SourceId: "1", tax2SourceId: "2" }),
    ).toEqual({
      taxName1: "GST",
      taxPercent1: 5,
      taxName2: "PST",
      taxPercent2: 7,
      compoundedTax: false,
    });
    // Services store tax1/tax2 directly in rawJson
    expect(catalogItemTax({ tax1: "1", tax2: "2" }, taxRows)).toEqual({
      taxName1: "GST",
      taxPercent1: 5,
      taxName2: "PST",
      taxPercent2: 7,
      compoundedTax: false,
    });
  });

  it("orders a compound default tax second and sets compoundedTax: true regardless of slot order", () => {
    // Primary first, compound second
    expect(catalogItemTax({ tax1: "1", tax2: "3" }, taxRows)).toEqual({
      taxName1: "GST",
      taxPercent1: 5,
      taxName2: "QST",
      taxPercent2: 9.975,
      compoundedTax: true,
    });
    // Compound first, primary second -> swapped so compound sits on top of primary
    expect(catalogItemTax({ tax1: "3", tax2: "1" }, taxRows)).toEqual({
      taxName1: "GST",
      taxPercent1: 5,
      taxName2: "QST",
      taxPercent2: 9.975,
      compoundedTax: true,
    });
  });

  it("promotes tax2 to slot 1 when tax1 is absent, deduplicates identical taxes, and supports 0% taxes", () => {
    expect(catalogItemTax({ tax1: 0, tax2: "2" }, taxRows)).toEqual({
      taxName1: "PST",
      taxPercent1: 7,
    });
    expect(catalogItemTax({ tax1: "1", tax2: "1" }, taxRows)).toEqual({
      taxName1: "GST",
      taxPercent1: 5,
    });
    expect(catalogItemTax({ tax1: "4" }, taxRows)).toEqual({
      taxName1: "Zero-Rated",
      taxPercent1: 0,
    });
  });
});

describe("vendor default taxes on bill lines (#998)", () => {
  const active = [
    { name: "GST", percent: "5" },
    { name: "PST", percent: "7" },
    { name: "HST", percent: "13" },
  ];

  it("extracts vendor default taxes and filters inactive ones when activeTaxes is supplied", () => {
    expect(vendorDefaultTaxes({ defaultTax1: "gst", defaultTax2: "pst" }, active)).toEqual({
      taxName: "GST",
      taxName2: "PST",
    });

    // Archived tax in slot 1 drops out and promotes active tax2 to slot 1
    expect(vendorDefaultTaxes({ defaultTax1: "DeletedTax", defaultTax2: "PST" }, active)).toEqual({
      taxName: "PST",
      taxName2: "",
    });
  });

  it("pre-fills blank lines, updates untouched vendor defaults on vendor switch, and preserves manual edits", () => {
    const l1 = blankBillLine();
    const l2 = { ...blankBillLine(), taxName: "HST" };
    const l3 = { ...blankBillLine(), taxName: "GST", taxAmount: "10.00" };

    // Picking Vendor A (GST + PST) fills l1, leaves manual l2 and typed l3 alone
    const afterA = applyVendorTaxesToBillLines([l1, l2, l3], { taxName: "GST", taxName2: "PST" });
    expect(afterA.map((l) => [l.taxName, l.taxName2])).toEqual([
      ["GST", "PST"],
      ["HST", ""],
      ["GST", ""],
    ]);

    // Switching to Vendor B (HST only) updates l1 (which still had Vendor A's untouched defaults)
    const afterB = applyVendorTaxesToBillLines(
      afterA,
      { taxName: "HST", taxName2: "" },
      { taxName: "GST", taxName2: "PST" },
    );
    expect(afterB.map((l) => [l.taxName, l.taxName2])).toEqual([
      ["HST", ""],
      ["HST", ""],
      ["GST", ""],
    ]);

    // New lines created with blankBillLine("", defaults) inherit the vendor's taxes
    const added = blankBillLine("", { taxName: "GST", taxName2: "PST" });
    expect([added.taxName, added.taxName2]).toEqual(["GST", "PST"]);
  });
});

function queryClientForRole(role: RoleName) {
  const qc = new QueryClient();
  qc.setQueryData(SESSION_QUERY_KEY, {
    authenticated: true,
    permissions: ROLE_DEFINITIONS[role],
  });
  qc.setQueryData(
    ["resources", "taxes", ""],
    [
      {
        sourceId: "1",
        name: "GST",
        title: "GST",
        amount: "5",
        rawJson: { name: "GST", amount: "5" },
      },
    ],
  );
  return qc;
}

function BillFormHarness() {
  const form = useBillForm({ onSaved: () => {} });
  return <>{form.fields}</>;
}

describe("inline + Create Tax permission gating (#998)", () => {
  it("shows + Create Tax in Other Income and Bill forms for owner, hides it for accountant", () => {
    const ownerOi = renderToStaticMarkup(
      <QueryClientProvider client={queryClientForRole("owner")}>
        <ToastProvider>
          <OtherIncomeForm row={null} past={[]} pastCategories={[]} onClose={() => {}} />
        </ToastProvider>
      </QueryClientProvider>,
    );
    expect(ownerOi).toContain(CREATE_TAX);
    expect(ownerOi).toContain("+ Create Tax");

    const accountantOi = renderToStaticMarkup(
      <QueryClientProvider client={queryClientForRole("accountant")}>
        <ToastProvider>
          <OtherIncomeForm row={null} past={[]} pastCategories={[]} onClose={() => {}} />
        </ToastProvider>
      </QueryClientProvider>,
    );
    expect(accountantOi).not.toContain(CREATE_TAX);

    const ownerBill = renderToStaticMarkup(
      <QueryClientProvider client={queryClientForRole("owner")}>
        <ToastProvider>
          <BillFormHarness />
        </ToastProvider>
      </QueryClientProvider>,
    );
    expect(ownerBill).toContain(CREATE_TAX);
    expect(ownerBill).toContain("+ Create Tax");

    const accountantBill = renderToStaticMarkup(
      <QueryClientProvider client={queryClientForRole("accountant")}>
        <ToastProvider>
          <BillFormHarness />
        </ToastProvider>
      </QueryClientProvider>,
    );
    expect(accountantBill).not.toContain(CREATE_TAX);
  });
});
