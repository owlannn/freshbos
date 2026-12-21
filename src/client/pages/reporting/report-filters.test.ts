import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import {
  applyQuickFilter,
  fieldParam,
  isQuickFilterActive,
  MultiSelectField,
  ReportFilterFieldView,
  reportFilters,
} from "./report-filters";
import { joinEncodedValues, splitEncodedValues } from "../../../shared/report-multi-value";

// Quick filters on Profit and Loss and Revenue by Client (#964).
const quick = (label: string) =>
  reportFilters("profit-loss").quickFilters.find((q) => q.label === label)!;

describe("quick filters (#964)", () => {
  it("% of Income turns on and off without touching the period or comparison", () => {
    const search = { preset: "lastQuarter", compare: "previous-year" as const };
    const on = applyQuickFilter(search, quick("% of Income"));
    expect(on).toEqual({ ...search, percentOfIncome: "show" });
    expect(isQuickFilterActive(on, quick("% of Income"))).toBe(true);
    expect(applyQuickFilter(on, quick("% of Income"))).toEqual(search);
  });

  it("a period chip sets the period and comparison and keeps the rest", () => {
    const next = applyQuickFilter(
      { preset: "lastQuarter", compare: "previous-year", percentOfIncome: "show", clients: "c1" },
      quick("This Year"),
    );
    expect(next).toEqual({ preset: "thisYear", percentOfIncome: "show", clients: "c1" });
    expect(applyQuickFilter({}, quick("This Year vs Last Year"))).toEqual({
      preset: "thisYear",
      compare: "previous-year",
    });
  });

  it("This Year is active on the default period", () => {
    expect(isQuickFilterActive({}, quick("This Year"))).toBe(true);
    expect(isQuickFilterActive({ compare: "previous-year" }, quick("This Year vs Last Year"))).toBe(
      true,
    );
    expect(isQuickFilterActive({ preset: "lastQuarter" }, quick("This Year"))).toBe(false);
    expect(
      isQuickFilterActive({ start: "2026-01-01", end: "2026-02-01" }, quick("This Year")),
    ).toBe(false);
  });
});

describe("multiSelect report filters (#996, #1002)", () => {
  it("wires multiSelect fields for Payments Collected, Item Sales and Invoice Details", () => {
    const pcMethod = reportFilters("payments-collected").fields.find(
      (f) => fieldParam(f) === "paymentMethod",
    );
    expect(pcMethod?.kind).toBe("multiSelect");

    const itemSalesItems = reportFilters("item-sales").fields.find(
      (f) => fieldParam(f) === "items",
    );
    expect(itemSalesItems?.kind).toBe("multiSelect");

    const invStatus = reportFilters("invoice-details").fields.find(
      (f) => fieldParam(f) === "invoiceStatus",
    );
    expect(invStatus?.kind).toBe("multiSelect");
  });

  it("round-trips item names containing commas and percent signs", () => {
    const names = ["Design, Print", "50% Deposit, Rush", "Hosting"];
    const encoded = joinEncodedValues(names);
    expect(encoded).toBe("Design%2C Print,50%25 Deposit%2C Rush,Hosting");
    expect(splitEncodedValues(encoded)).toEqual(names);
    expect(splitEncodedValues("Design,Hosting")).toEqual(["Design", "Hosting"]);
  });

  it("renders All state when empty, chips with remove buttons and remaining options when chosen", () => {
    const options = [
      { value: "paid", label: "Paid" },
      { value: "overdue", label: "Overdue" },
      { value: "sent", label: "Sent" },
    ];
    const emptyHtml = renderToStaticMarkup(
      createElement(MultiSelectField, {
        id: "report-invoiceStatus",
        label: "Invoice Status",
        value: "",
        onChange: () => {},
        options,
        allLabel: "All Statuses (except Draft)",
        addLabel: "Add another status…",
      }),
    );
    expect(emptyHtml).toContain("All Statuses (except Draft)");
    expect(emptyHtml).not.toContain('aria-label="Chosen invoice status"');

    const chosenHtml = renderToStaticMarkup(
      createElement(MultiSelectField, {
        id: "report-invoiceStatus",
        label: "Invoice Status",
        value: "paid,overdue",
        onChange: () => {},
        options,
        allLabel: "All Statuses (except Draft)",
        addLabel: "Add another status…",
      }),
    );
    expect(chosenHtml).toContain('aria-label="Chosen invoice status"');
    expect(chosenHtml).toContain('aria-label="Remove Paid"');
    expect(chosenHtml).toContain('aria-label="Remove Overdue"');
    expect(chosenHtml).toContain("Add another status…");
    expect(chosenHtml).toContain('<option value="sent">Sent</option>');
    expect(chosenHtml).not.toContain('<option value="paid">');
  });
});

describe("Profitability Details Show team members filter (#1007)", () => {
  it("declares Show team members as an optional Yes/No select", () => {
    const field = reportFilters("profitability-details").fields.find(
      (f) => fieldParam(f) === "showTeamMembers",
    );
    expect(field).toEqual({
      kind: "select",
      param: "showTeamMembers",
      label: "Show team members",
      allLabel: "No",
      options: [{ value: "yes", label: "Yes" }],
    });
  });
});

describe("Profit and Loss Breakdown filter (#1003)", () => {
  it("declares Breakdown as By Account (default) / By Transaction type", () => {
    const field = reportFilters("profit-loss").fields.find((f) => fieldParam(f) === "breakdown");
    expect(field).toEqual({
      kind: "select",
      param: "breakdown",
      label: "Breakdown",
      allLabel: "By Account",
      options: [{ value: "transactionType", label: "By Transaction type" }],
    });
  });
});

describe("Expense Report Exclude Personal Expenses filter (#1008)", () => {
  it("declares excludePersonal as a checkbox field and renders checked/unchecked", () => {
    const field = reportFilters("expense-report").fields.find(
      (f) => fieldParam(f) === "excludePersonal",
    );
    expect(field).toEqual({
      kind: "checkbox",
      param: "excludePersonal",
      label: "Exclude Personal Expenses",
    });
    const offHtml = renderToStaticMarkup(
      createElement(ReportFilterFieldView, {
        field: field!,
        value: "",
        onChange: () => {},
        report: undefined,
      }),
    );
    expect(offHtml).toContain("Exclude Personal Expenses");
    expect(offHtml).toContain('type="checkbox"');
    expect(offHtml).not.toContain("checked");

    const onHtml = renderToStaticMarkup(
      createElement(ReportFilterFieldView, {
        field: field!,
        value: "1",
        onChange: () => {},
        report: undefined,
      }),
    );
    expect(onHtml).toContain("checked");
  });
});

describe("Journal Entry Include automatic ledger postings filter (#1085)", () => {
  it("declares includeAutomatic as a checkbox on journal-entry only and renders checked/unchecked", () => {
    const field = reportFilters("journal-entry").fields.find(
      (f) => fieldParam(f) === "includeAutomatic",
    );
    expect(field).toEqual({
      kind: "checkbox",
      param: "includeAutomatic",
      label: "Include automatic ledger postings",
    });
    expect(reportFilters("manual-journal-entry").fields).toEqual([]);

    const offHtml = renderToStaticMarkup(
      createElement(ReportFilterFieldView, {
        field: field!,
        value: "",
        onChange: () => {},
        report: undefined,
      }),
    );
    expect(offHtml).toContain("Include automatic ledger postings");
    expect(offHtml).toContain('type="checkbox"');
    expect(offHtml).not.toContain("checked");

    const onHtml = renderToStaticMarkup(
      createElement(ReportFilterFieldView, {
        field: field!,
        value: "1",
        onChange: () => {},
        report: undefined,
      }),
    );
    expect(onHtml).toContain("checked");
  });
});
