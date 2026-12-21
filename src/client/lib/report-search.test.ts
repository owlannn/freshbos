import { describe, expect, it } from "vite-plus/test";
import { reportRangeError, validateReportSearch } from "./report-search";

describe("validateReportSearch", () => {
  it("keeps well-formed params", () => {
    expect(validateReportSearch({ preset: "lastYear", method: "cash", currency: "eur" })).toEqual({
      preset: "lastYear",
      method: "cash",
      currency: "EUR",
    });
    expect(validateReportSearch({ start: "2026-03-15", end: "2026-08-20" })).toEqual({
      start: "2026-03-15",
      end: "2026-08-20",
    });
    expect(validateReportSearch({ asOf: "2026-03-25", preset: "2023" })).toEqual({
      asOf: "2026-03-25",
      preset: "2023",
    });
  });

  it("drops garbage, impossible dates and reversed ranges", () => {
    expect(
      validateReportSearch({
        start: "garbage",
        end: "2026-13-45",
        method: "weird",
        currency: "dollars",
        preset: "x",
      }),
    ).toEqual({});
    expect(validateReportSearch({ start: "2026-11-01", end: "2026-03-01" })).toEqual({});
    expect(validateReportSearch({ asOf: "2026-02-30" })).toEqual({});
  });
});

describe("reportRangeError", () => {
  it("explains what is wrong with a custom range", () => {
    expect(reportRangeError("2026-01-01", "2026-12-31")).toBeNull();
    expect(reportRangeError("2026-11-01", "2026-03-01")).toMatch(/start date must be on or before/);
    expect(reportRangeError("", "2026-03-01")).toMatch(/valid start date/);
  });
});

describe("General Ledger account drill-down", () => {
  it("keeps an account id and drops anything else", () => {
    expect(validateReportSearch({ account: "default-6000" })).toEqual({ account: "default-6000" });
    expect(validateReportSearch({ account: "12" })).toEqual({ account: "12" });
    expect(validateReportSearch({ account: "<script>" })).toEqual({});
  });
});

describe("Audit Log for one record", () => {
  it("keeps a resource:id record filter and drops anything else", () => {
    expect(validateReportSearch({ record: "invoices:12" })).toEqual({ record: "invoices:12" });
    expect(validateReportSearch({ record: "invoices" })).toEqual({});
    expect(validateReportSearch({ record: "invoices:1 or 1=1" })).toEqual({});
  });
});

describe("a project's own report", () => {
  it("keeps a project id and drops anything else", () => {
    expect(validateReportSearch({ project: "42" })).toEqual({ project: "42" });
    expect(validateReportSearch({ project: 42 })).toEqual({ project: "42" });
    expect(validateReportSearch({ project: "1; drop" })).toEqual({});
  });
});

describe("report presets and filters (#962)", () => {
  it("keeps the month, quarter, week and As Of presets", () => {
    for (const preset of [
      "thisMonth",
      "lastMonth",
      "thisQuarter",
      "lastQuarter",
      "thisWeek",
      "lastWeek",
      "today",
      "endOfLastMonth",
      "endOfLastQuarter",
      "endOfLastYear",
    ])
      expect(validateReportSearch({ preset })).toEqual({ preset });
    expect(validateReportSearch({ preset: "nextDecade" })).toEqual({});
  });

  it("keeps clients, group by and the sort column", () => {
    expect(validateReportSearch({ clients: "c1,c-2", groupBy: "client" })).toEqual({
      clients: "c1,c-2",
      groupBy: "client",
    });
    expect(validateReportSearch({ clients: "c1,,c2", groupBy: "a b" })).toEqual({});
    expect(validateReportSearch({ sort: "total", order: "desc" })).toEqual({
      sort: "total",
      order: "desc",
    });
    expect(validateReportSearch({ sort: "total", order: "sideways" })).toEqual({
      sort: "total",
      order: "asc",
    });
    expect(validateReportSearch({ order: "desc" })).toEqual({});
  });
});

it("keeps a Tax Payments tax name with a comma (#970)", () => {
  expect(validateReportSearch({ tax: "GST, PST" }).tax).toBe("GST, PST");
});

describe("multi-select report params (#996, #1002)", () => {
  it("keeps comma-separated payment methods and drops malformed ones", () => {
    expect(validateReportSearch({ paymentMethod: "Cash,Credit Card" }).paymentMethod).toBe(
      "Cash,Credit Card",
    );
    expect(validateReportSearch({ paymentMethod: "Chèque, Bank Transfer" }).paymentMethod).toBe(
      "Chèque, Bank Transfer",
    );
    expect(validateReportSearch({ paymentMethod: "Cash,,Check" })).toEqual({});
    expect(validateReportSearch({ paymentMethod: "Cash, ,Check" })).toEqual({});
    expect(validateReportSearch({ paymentMethod: "<script>" })).toEqual({});
  });

  it("keeps multi-select items (with percent-encoded commas) and single-item alias", () => {
    expect(validateReportSearch({ items: "Design,Hosting" }).items).toBe("Design,Hosting");
    expect(validateReportSearch({ items: "Design%2C Print,Hosting" }).items).toBe(
      "Design%2C Print,Hosting",
    );
    expect(validateReportSearch({ item: "Design, Print" }).item).toBe("Design, Print");
    expect(validateReportSearch({ items: "Design,,Hosting" })).toEqual({});
    expect(validateReportSearch({ items: "Design\nHosting" })).toEqual({});
  });

  it("keeps comma-separated invoice statuses, including all seven (>40 chars)", () => {
    expect(validateReportSearch({ invoiceStatus: "paid" }).invoiceStatus).toBe("paid");
    expect(validateReportSearch({ invoiceStatus: "paid,overdue" }).invoiceStatus).toBe(
      "paid,overdue",
    );
    const allSeven = "draft,sent,viewed,partial,overdue,paid,auto-paid";
    expect(validateReportSearch({ invoiceStatus: allSeven }).invoiceStatus).toBe(allSeven);
    expect(validateReportSearch({ invoiceStatus: "paid,bogus" })).toEqual({});
    expect(validateReportSearch({ invoiceStatus: "paid,,overdue" })).toEqual({});
  });
});

it("keeps showTeamMembers=yes and drops other values (#1007)", () => {
  expect(validateReportSearch({ showTeamMembers: "yes" })).toEqual({ showTeamMembers: "yes" });
  expect(validateReportSearch({ showTeamMembers: "no" })).toEqual({});
  expect(validateReportSearch({ showTeamMembers: "maybe" })).toEqual({});
});

it("keeps breakdown=transactionType and drops other values (#1003)", () => {
  expect(validateReportSearch({ breakdown: "transactionType" })).toEqual({
    breakdown: "transactionType",
  });
  expect(validateReportSearch({ breakdown: "account" })).toEqual({});
  expect(validateReportSearch({ breakdown: "bogus" })).toEqual({});
});

it("keeps excludePersonal=1/true and drops other values (#1008)", () => {
  expect(validateReportSearch({ excludePersonal: "1" })).toEqual({ excludePersonal: "1" });
  expect(validateReportSearch({ excludePersonal: 1 })).toEqual({ excludePersonal: "1" });
  expect(validateReportSearch({ excludePersonal: "true" })).toEqual({ excludePersonal: "1" });
  expect(validateReportSearch({ excludePersonal: true })).toEqual({ excludePersonal: "1" });
  expect(validateReportSearch({ excludePersonal: "0" })).toEqual({});
  expect(validateReportSearch({ excludePersonal: false })).toEqual({});
  expect(validateReportSearch({ excludePersonal: "no" })).toEqual({});
});

it("keeps includeAutomatic=1/true and drops other values (#1085)", () => {
  expect(validateReportSearch({ includeAutomatic: "1" })).toEqual({ includeAutomatic: "1" });
  expect(validateReportSearch({ includeAutomatic: 1 })).toEqual({ includeAutomatic: "1" });
  expect(validateReportSearch({ includeAutomatic: "true" })).toEqual({ includeAutomatic: "1" });
  expect(validateReportSearch({ includeAutomatic: true })).toEqual({ includeAutomatic: "1" });
  expect(validateReportSearch({ includeAutomatic: "0" })).toEqual({});
  expect(validateReportSearch({ includeAutomatic: false })).toEqual({});
  expect(validateReportSearch({ includeAutomatic: "no" })).toEqual({});
});
