import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../db/schema";
import { createTestApp } from "../server/test-utils";
import { runReport } from "../server/repositories/reports";
import { createTypedResource } from "../server/repositories/resources";
import {
  occurrencesPerYear,
  recurringAnnualMinor,
  recurringMonthlyByCurrency,
  recurringNetShare,
} from "./recurring-revenue";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

describe("recurring revenue parity (#1084)", () => {
  it("excludes sales tax from a monthly template ($163 + $3.05 tax -> $163 monthly)", () => {
    const template = {
      amount: "166.05",
      currencyCode: "USD",
      frequency: "m",
      linesJson: [
        { name: "Retainer", qty: 1, unitCost: 163, taxName1: "Sales Tax", taxPercent1: 1.871 },
      ],
    };
    expect(recurringNetShare(template, "USD")).toBeCloseTo(16300 / 16605, 8);
    expect(recurringAnnualMinor(template, "USD")).toBe(195600);
    expect(recurringMonthlyByCurrency([template], "USD")).toEqual([["USD", 163]]);
  });

  it("normalizes mixed frequencies (weekly + yearly) to monthly recurring revenue", () => {
    const weekly = {
      amount: "100.00",
      currencyCode: "USD",
      frequency: "w",
      linesJson: [{ name: "Weekly check-in", qty: 1, unitCost: 100 }],
    };
    const yearly = {
      amount: "1200.00",
      currencyCode: "USD",
      frequency: "y",
      linesJson: [{ name: "Annual hosting", qty: 1, unitCost: 1200 }],
    };
    expect(occurrencesPerYear("w")).toBe(52);
    expect(occurrencesPerYear("y")).toBe(1);
    // (100 * 52 + 1200 * 1) / 12 = 6400 / 12 = 533.33
    expect(recurringMonthlyByCurrency([weekly, yearly], "USD")).toEqual([["USD", 533.33]]);
  });

  it("accounts for discounts before excluding tax and separates currencies", () => {
    const discountedUsd = {
      amount: "99.00",
      discountTotal: "10.00",
      currencyCode: "USD",
      frequency: "m",
      linesJson: [{ name: "Plan", qty: 1, unitCost: 100, taxName1: "Tax", taxPercent1: 10 }],
    };
    const quarterlyEur = {
      amount: "360.00",
      currencyCode: "EUR",
      frequency: "3m",
      linesJson: [{ name: "Support", qty: 1, unitCost: 300, taxName1: "VAT", taxPercent1: 20 }],
    };
    // USD: 100 - 10 discount = 90 before tax, monthly = 90
    // EUR: 300 before tax * 4/yr / 12 = 100/mo
    expect(recurringMonthlyByCurrency([quarterlyEur, discountedUsd], "USD")).toEqual([
      ["USD", 90],
      ["EUR", 100],
    ]);
  });

  it("produces the exact same monthly pre-tax figure as Recurring Revenue Annual & Details reports", () => {
    t = createTestApp();
    const db = t.db;
    db.insert(schema.businessSettings)
      .values({
        businessSourceId: "b1",
        companyName: "Acme Inc.",
        baseCurrency: "USD",
        rawJson: {},
      })
      .run();
    const client = createTypedResource(db, "clients", {
      organization: "Acme Inc.",
      email: "jane@example.com",
    }) as { sourceId: string };

    const thisYear = new Date().getUTCFullYear();
    const createDate = `${thisYear}-01-01`;
    const nextDate = `${thisYear + 1}-05-01`;

    // Taxed monthly template: $163.00 + 10% tax ($16.30) = $179.30 invoiced
    createTypedResource(db, "recurringProfiles", {
      clientSourceId: client.sourceId,
      status: "active",
      frequency: "m",
      currencyCode: "USD",
      createDate,
      nextDate,
      lines: [{ name: "Monthly Plan", qty: 1, unitCost: 163, taxName1: "Tax", taxPercent1: 10 }],
    });
    // Weekly template: $100/wk + 10% tax ($10) = $110 invoiced -> $433.33/mo before tax
    createTypedResource(db, "recurringProfiles", {
      clientSourceId: client.sourceId,
      status: "active",
      frequency: "w",
      currencyCode: "USD",
      createDate,
      nextDate,
      lines: [{ name: "Weekly Support", qty: 1, unitCost: 100, taxName1: "Tax", taxPercent1: 10 }],
    });
    // Yearly template: $1,200/yr, no tax -> $100/mo before tax
    createTypedResource(db, "recurringProfiles", {
      clientSourceId: client.sourceId,
      status: "active",
      frequency: "y",
      currencyCode: "USD",
      createDate,
      nextDate,
      lines: [{ name: "Annual Hosting", qty: 1, unitCost: 1200 }],
    });

    const profiles = db.select().from(schema.recurringProfiles).all();
    const summaryTotals = recurringMonthlyByCurrency(profiles, "USD");
    const annual = runReport(db, "recurring-revenue", {
      start: `${thisYear}-01-01`,
      end: `${thisYear}-12-31`,
      currency: "USD",
    });
    const details = runReport(db, "recurring-revenue-details", {
      start: `${thisYear}-01-01`,
      end: `${thisYear}-12-31`,
      currency: "USD",
    });

    const annualTotalRow = annual.rows.find((r) => r.kind === "total" || r.kind === "subtotal")!;
    const detailsTotalRow = details.rows.find((r) => r.kind === "total")!;
    // Monthly total cell: index 1 on Annual, index 4 on Details
    const reportAnnualMonthly = Number(annualTotalRow.cells[1]);
    const reportDetailsMonthly = Number(detailsTotalRow.cells[4]);
    // (163*12 + 100*52 + 1200*1) / 12 = (1956 + 5200 + 1200) / 12 = 8356 / 12 = 696.33
    expect(reportAnnualMonthly).toBe(696.33);
    expect(reportDetailsMonthly).toBe(696.33);
    expect(summaryTotals).toEqual([["USD", 696.33]]);
  });
});
