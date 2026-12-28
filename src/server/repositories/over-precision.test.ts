// More decimals than an amount or rate keeps are refused with a 400, never rounded away (#717).
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp } from "../test-utils";
import { lateFeeProblem } from "../../shared/late-payments";
import { createTypedResource, updateTypedResource, withStoredAmounts } from "./resources";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

function setup(baseCurrency = "USD") {
  t = createTestApp();
  t.db
    .insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency, rawJson: {} })
    .run();
  const db = t.db;
  const client = createTypedResource(db, "clients", {
    organization: "Globex",
    email: "jane@example.com",
  }) as Record<string, any>;
  const invoice = (extra: Record<string, unknown>) =>
    createTypedResource(db, "invoices", {
      clientSourceId: client.sourceId,
      status: "draft",
      lines: [{ name: "Work", qty: 1, unitCost: 100 }],
      ...extra,
    });
  return { db, invoice };
}

describe("over-precision amounts (#717)", () => {
  it("refuses a line rate with more than 4 decimals, and keeps one with 4", () => {
    const { invoice } = setup();
    expect(() => invoice({ lines: [{ name: "Work", qty: 1, unitCost: "10.12345" }] })).toThrow(
      /4 decimal places/,
    );
    expect(invoice({ lines: [{ name: "Work", qty: 1, unitCost: "10.1234" }] })).toBeTruthy();
  });

  it("refuses a discount, deposit or installment amount with more decimals than the currency", () => {
    const { invoice } = setup();
    expect(() => invoice({ discountTotal: "10.005" })).toThrow(/2 decimal places/);
    expect(() => invoice({ depositAmount: "10.005" })).toThrow(/2 decimal places/);
    expect(invoice({ discountTotal: "10.50", depositAmount: "20.25" })).toBeTruthy();
  });

  it("refuses expense, bill and item amounts with too many decimals", () => {
    const { db } = setup();
    expect(() => createTypedResource(db, "expenses", { vendor: "Acme", amount: "77.777" })).toThrow(
      /2 decimal places/,
    );
    const vendor = createTypedResource(db, "billVendors", { name: "Acme Supplies" }) as Record<
      string,
      any
    >;
    expect(() =>
      createTypedResource(db, "bills", {
        vendor: vendor.sourceId,
        lines: [{ description: "Paper", rate: "1.23456", quantity: 1 }],
      }),
    ).toThrow(/4 decimal places/);
    expect(() => createTypedResource(db, "items", { name: "Widget", unitCost: "3.12345" })).toThrow(
      /4 decimal places/,
    );
  });

  it("keeps a three-decimal currency's fils", () => {
    const { db } = setup("KWD");
    expect(
      createTypedResource(db, "expenses", { vendor: "Acme", amount: "1.250", currencyCode: "KWD" }),
    ).toBeTruthy();
    expect(() =>
      createTypedResource(db, "expenses", {
        vendor: "Acme",
        amount: "1.2505",
        currencyCode: "KWD",
      }),
    ).toThrow(/3 decimal places/);
  });

  it("refuses a flat late fee with more decimals than the currency keeps (#804)", () => {
    const { invoice } = setup();
    const flat = (value: string) => ({ enabled: true, type: "flat", value, days: 7 });
    expect(() => invoice({ lateFee: flat("10.005") })).toThrow(/Late fee: .*2 decimal places/);
    expect(invoice({ lateFee: flat("10.50") })).toBeTruthy();
    // A percent fee keeps its 4 decimals.
    expect(
      invoice({ lateFee: { enabled: true, type: "percent", value: "1.2345", days: 7 } }),
    ).toBeTruthy();
    expect(lateFeeProblem(flat("1.5"), "JPY")).toMatch(/whole numbers/);
    expect(lateFeeProblem(flat("1.250"), "KWD")).toBeNull();
    expect(lateFeeProblem(flat("1.2505"), "KWD")).toMatch(/3 decimal places/);
  });

  it("refuses a late fee that isn't a number instead of saving no fee", () => {
    const { invoice } = setup();
    for (const type of ["flat", "percent"])
      for (const value of ["12,50", "1,250.00", "ten", "Infinity"])
        expect(() => invoice({ lateFee: { enabled: true, type, value, days: 7 } })).toThrow(
          /Late fee: .*as a number/,
        );
    for (const value of ["", "0", " 5 ", 5])
      expect(invoice({ lateFee: { enabled: true, type: "percent", value, days: 7 } })).toBeTruthy();
  });

  it("refuses a decimal comma in a late fee's tax instead of dropping the tax", () => {
    const { invoice } = setup();
    const fee = { enabled: true, type: "percent", value: "5", first_tax_name: "GST" };
    for (const key of [
      "first_tax_percent",
      "firstTaxPercent",
      "second_tax_percent",
      "secondTaxPercent",
    ])
      expect(() => invoice({ lateFee: { ...fee, [key]: "7,50" } })).toThrow(
        /Late fee: .*as a number/,
      );
    expect(invoice({ lateFee: { ...fee, first_tax_percent: "7.50" } })).toBeTruthy();
  });

  it("takes amounts already stored as they are (a recurring run, an import), rounding as before", () => {
    const { db, invoice } = setup();
    expect(
      withStoredAmounts(() => invoice({ lines: [{ name: "Work", qty: 1, unitCost: "10.12345" }] })),
    ).toBeTruthy();
    expect(
      withStoredAmounts(() =>
        createTypedResource(db, "expenses", { vendor: "Acme", amount: "77.777" }),
      ),
    ).toMatchObject({ amount: "77.78" });
    // Back to typed amounts afterwards.
    expect(() => createTypedResource(db, "expenses", { vendor: "Acme", amount: "77.777" })).toThrow(
      /2 decimal places/,
    );
  });

  it("keeps a stored write's leniency to that write, when another runs in the middle (#643)", async () => {
    const { db } = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    // A stored write that waits partway, as a Durable Object request can while another runs.
    const stored = withStoredAmounts(async () => {
      await gate;
      return createTypedResource(db, "expenses", { vendor: "Acme", amount: "25.005" });
    });
    // A typed write that runs while the stored one is waiting: still refused.
    const typed = (async () => {
      await Promise.resolve();
      try {
        createTypedResource(db, "expenses", { vendor: "Acme", amount: "77.777" });
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      } finally {
        release();
      }
    })();
    expect(await typed).toMatch(/2 decimal places/);
    expect(await stored).toMatchObject({ amount: "25.01" });
    // And nothing is left over afterwards.
    expect(() => createTypedResource(db, "expenses", { vendor: "Acme", amount: "1.005" })).toThrow(
      /2 decimal places/,
    );
  });

  for (const kind of ["expenses", "payments"] as const) {
    it(`uses the business currency for imported ${kind} without a currency`, () => {
      const { db } = setup();
      db.insert(schema[kind])
        .values({
          sourceId: "imported-1",
          amount: "75.50",
          currencyCode: null,
          date: "2026-04-01",
          rawJson: {},
        })
        .run();
      expect(() => updateTypedResource(db, kind, "imported-1", { currencyCode: "JPY" })).toThrow(
        /JPY amounts are whole numbers/,
      );
    });
  }

  for (const kind of ["expenses", "otherIncomes"] as const) {
    it(`checks retained taxes when a currency change resends the same total on ${kind}`, () => {
      const { db } = setup();
      const row = createTypedResource(db, kind, {
        date: "2026-04-15",
        currencyCode: "USD",
        amount: "75.00",
        ...(kind === "expenses"
          ? { vendor: "Example Store", taxInclusive: true, taxName1: "GST", taxAmount1: "3.75" }
          : { sourceName: "Example Store", taxes: [{ name: "GST", amount: "3.75" }] }),
      }) as { sourceId: string };
      expect(() =>
        updateTypedResource(db, kind, row.sourceId, {
          currencyCode: "JPY",
          amount: "75.00",
        }),
      ).toThrow(/JPY amounts are whole numbers/);
    });
  }

  it("refuses currency-only changes when the saved amount has more decimals than the new currency", () => {
    const { db } = setup();
    const client = createTypedResource(db, "clients", {
      organization: "Northwind",
      email: "billing@example.com",
    }) as Record<string, any>;
    const vendor = createTypedResource(db, "billVendors", { name: "Paper Co." }) as Record<
      string,
      any
    >;

    // Expense: 75.125 KWD -> USD or JPY refused; $75.00 with $3.75 tax -> JPY refused; 75.000 KWD -> USD kept as 75.00.
    const expKwd = createTypedResource(db, "expenses", {
      vendor: "Shop",
      amount: "75.125",
      date: "2026-02-02",
      currencyCode: "KWD",
    }) as Record<string, any>;
    expect(() =>
      updateTypedResource(db, "expenses", expKwd.sourceId, { currencyCode: "USD" }),
    ).toThrow(/USD amounts have at most 2 decimal places/);
    expect(() =>
      updateTypedResource(db, "expenses", expKwd.sourceId, { currencyCode: "JPY" }),
    ).toThrow(/JPY amounts are whole numbers, with no decimals/);

    const expTaxed = createTypedResource(db, "expenses", {
      vendor: "Shop Tax",
      amount: "75.00",
      date: "2026-02-02",
      currencyCode: "USD",
      taxName1: "GST",
      taxAmount1: "3.75",
    }) as Record<string, any>;
    expect(() =>
      updateTypedResource(db, "expenses", expTaxed.sourceId, { currencyCode: "JPY" }),
    ).toThrow(/JPY amounts are whole numbers, with no decimals/);

    const expWhole = createTypedResource(db, "expenses", {
      vendor: "Whole Shop",
      amount: "75.000",
      date: "2026-02-02",
      currencyCode: "KWD",
    }) as Record<string, any>;
    expect(
      updateTypedResource(db, "expenses", expWhole.sourceId, { currencyCode: "USD" }),
    ).toMatchObject({ currencyCode: "USD", amount: "75.00" });

    // Payment: $10.50 -> JPY refused (omitting or echoing amount); 75.125 KWD -> USD refused; 75.000 KWD -> USD ok.
    const payUsd = createTypedResource(db, "payments", {
      clientSourceId: client.sourceId,
      amount: "10.50",
      date: "2026-02-02",
      type: "Check",
      currencyCode: "USD",
    }) as Record<string, any>;
    expect(() =>
      updateTypedResource(db, "payments", payUsd.sourceId, { currencyCode: "JPY" }),
    ).toThrow(/JPY amounts are whole numbers, with no decimals/);
    expect(() =>
      updateTypedResource(db, "payments", payUsd.sourceId, {
        currencyCode: "JPY",
        amount: "10.50",
      }),
    ).toThrow(/whole numbers/);

    const payKwd = createTypedResource(db, "payments", {
      clientSourceId: client.sourceId,
      amount: "75.125",
      date: "2026-02-02",
      type: "Check",
      currencyCode: "KWD",
    }) as Record<string, any>;
    expect(() =>
      updateTypedResource(db, "payments", payKwd.sourceId, { currencyCode: "USD" }),
    ).toThrow(/USD amounts have at most 2 decimal places/);

    const payWhole = createTypedResource(db, "payments", {
      clientSourceId: client.sourceId,
      amount: "75.000",
      date: "2026-02-02",
      type: "Check",
      currencyCode: "KWD",
    }) as Record<string, any>;
    expect(
      updateTypedResource(db, "payments", payWhole.sourceId, { currencyCode: "USD" }),
    ).toMatchObject({ currencyCode: "USD", amount: "75.00" });

    // Bill: 75.125 KWD -> USD or JPY refused; 75.000 KWD -> USD ok.
    const billKwd = createTypedResource(db, "bills", {
      vendorSourceId: vendor.sourceId,
      currencyCode: "KWD",
      lines: [{ description: "Supplies", quantity: 1, rate: "75.125" }],
    }) as Record<string, any>;
    expect(() =>
      updateTypedResource(db, "bills", billKwd.sourceId, { currencyCode: "USD" }),
    ).toThrow(/USD amounts have at most 2 decimal places/);
    expect(() =>
      updateTypedResource(db, "bills", billKwd.sourceId, { currencyCode: "JPY" }),
    ).toThrow(/JPY amounts are whole numbers, with no decimals/);

    const billWhole = createTypedResource(db, "bills", {
      vendorSourceId: vendor.sourceId,
      currencyCode: "KWD",
      lines: [{ description: "Supplies", quantity: 1, rate: "75.000" }],
    }) as Record<string, any>;
    expect(
      updateTypedResource(db, "bills", billWhole.sourceId, { currencyCode: "USD" }),
    ).toMatchObject({ currencyCode: "USD", amount: "75.00" });

    // Retainer: 75.125 KWD -> USD or JPY refused; 75.000 KWD -> USD ok.
    const retKwd = createTypedResource(db, "retainers", {
      clientSourceId: client.sourceId,
      title: "Support",
      amount: "75.125",
      currencyCode: "KWD",
      frequency: "monthly",
      startDate: "2026-12-26",
    }) as Record<string, any>;
    expect(() =>
      updateTypedResource(db, "retainers", retKwd.sourceId, { currencyCode: "USD" }),
    ).toThrow(/USD amounts have at most 2 decimal places/);
    expect(() =>
      updateTypedResource(db, "retainers", retKwd.sourceId, { currencyCode: "JPY" }),
    ).toThrow(/JPY amounts are whole numbers, with no decimals/);

    // Recurring template: 75.125 KWD -> USD or JPY refused.
    const recKwd = createTypedResource(db, "recurringProfiles", {
      clientSourceId: client.sourceId,
      currencyCode: "KWD",
      frequency: "monthly",
      lines: [{ name: "Plan", qty: 1, unitCost: "75.125" }],
    }) as Record<string, any>;
    expect(() =>
      updateTypedResource(db, "recurringProfiles", recKwd.sourceId, { currencyCode: "USD" }),
    ).toThrow(/USD amounts have at most 2 decimal places/);
    expect(() =>
      updateTypedResource(db, "recurringProfiles", recKwd.sourceId, { currencyCode: "JPY" }),
    ).toThrow(/JPY amounts are whole numbers, with no decimals/);
  });

  it("checks inherited project prices and rates when the client changes currency", () => {
    const { db } = setup("KWD");
    const client = createTypedResource(db, "clients", {
      organization: "Dune Studio",
      currencyCode: "KWD",
    }) as { sourceId: string };
    const change = (currencyCode: string | null) =>
      updateTypedResource(db, "clients", client.sourceId, { currencyCode });
    for (const field of ["fixedPriceAmount", "rateAmount"]) {
      const project = createTypedResource(db, "projects", {
        clientSourceId: client.sourceId,
        title: field,
        [field]: "12.345",
      }) as { sourceId: string };
      expect(() => change("USD")).toThrow(/2 decimal places/);
      expect(() => change("JPY")).toThrow(/whole numbers/);
      updateTypedResource(db, "projects", project.sourceId, { [field]: "12" });
    }
    expect(change("JPY")).toMatchObject({ currencyCode: "JPY" });
    expect(change(null)).toMatchObject({ currencyCode: null, rawJson: { currency_code: "KWD" } });
  });

  it("refuses fractional whole-unit rates and currency changes on items, services, serviceRates, tasks, projects and clients", () => {
    const { db } = setup();

    // Items: JPY requires whole numbers on create, rate edit, and currency-only switch.
    expect(() =>
      createTypedResource(db, "items", {
        name: "Yen Widget",
        unitCost: "100.50",
        currencyCode: "JPY",
      }),
    ).toThrow(/whole numbers/i);
    const item = createTypedResource(db, "items", {
      name: "Widget",
      unitCost: "100.50",
      currencyCode: "USD",
    }) as Record<string, any>;
    expect(() => updateTypedResource(db, "items", item.sourceId, { currencyCode: "JPY" })).toThrow(
      /whole numbers/i,
    );
    expect(
      updateTypedResource(db, "items", item.sourceId, { unitCost: "100", currencyCode: "JPY" }),
    ).toMatchObject({ unitCostCurrencyCode: "JPY", unitCostAmount: "100.00" });

    // Services: currency switch checks stored rate; rate-only edit uses service's own currency.
    const svc = createTypedResource(db, "services", {
      name: "Consulting",
      rate: "100.50",
      currencyCode: "USD",
    }) as Record<string, any>;
    expect(() =>
      updateTypedResource(db, "services", svc.sourceId, { currencyCode: "JPY" }),
    ).toThrow(/whole numbers/i);
    const jpySvc = createTypedResource(db, "services", {
      name: "Tokyo Design",
      rate: "1000",
      currencyCode: "JPY",
    }) as Record<string, any>;
    expect(() => updateTypedResource(db, "services", jpySvc.sourceId, { rate: "1000.50" })).toThrow(
      /whole numbers/i,
    );
    const kwdSvc = createTypedResource(db, "services", {
      name: "Kuwait Audit",
      rate: "10.500",
      currencyCode: "KWD",
    }) as Record<string, any>;
    expect(updateTypedResource(db, "services", kwdSvc.sourceId, { rate: "12.345" })).toMatchObject({
      rate: "12.345",
      currencyCode: "KWD",
    });

    // serviceRates: currency-only update checks existing rate instead of zeroing it.
    expect(() =>
      updateTypedResource(db, "serviceRates", svc.sourceId, { currencyCode: "JPY" }),
    ).toThrow(/whole numbers/i);
    const wholeSvc = createTypedResource(db, "services", {
      name: "Whole Consulting",
      rate: "100.00",
      currencyCode: "USD",
    }) as Record<string, any>;
    expect(
      updateTypedResource(db, "serviceRates", wholeSvc.sourceId, { currencyCode: "JPY" }),
    ).toMatchObject({ amount: "100.00", currencyCode: "JPY" });

    // Tasks: currency switch checks stored rate.
    const task = createTypedResource(db, "tasks", {
      name: "Design",
      rate: "100.50",
      currencyCode: "USD",
    }) as Record<string, any>;
    expect(() => updateTypedResource(db, "tasks", task.sourceId, { currencyCode: "JPY" })).toThrow(
      /whole numbers/i,
    );
    expect(updateTypedResource(db, "tasks", task.sourceId, { currencyCode: "KWD" })).toMatchObject({
      rateAmount: "100.500",
    });

    // Projects: moving a fractional USD project to a JPY client refuses unless price is updated.
    const usdClient = createTypedResource(db, "clients", {
      organization: "US Co",
      currencyCode: "USD",
    }) as Record<string, any>;
    const jpyClient = createTypedResource(db, "clients", {
      organization: "Tokyo Co",
      currencyCode: "JPY",
    }) as Record<string, any>;
    const proj = createTypedResource(db, "projects", {
      title: "Site",
      clientSourceId: usdClient.sourceId,
      projectType: "fixed_price",
      fixedPriceAmount: "100.50",
    }) as Record<string, any>;
    expect(() =>
      updateTypedResource(db, "projects", proj.sourceId, { clientSourceId: jpyClient.sourceId }),
    ).toThrow(/whole numbers/i);
    expect(
      updateTypedResource(db, "projects", proj.sourceId, {
        clientSourceId: jpyClient.sourceId,
        fixedPriceAmount: "100",
      }),
    ).toMatchObject({ clientSourceId: jpyClient.sourceId, fixedPriceAmount: "100.00" });

    // Clients: switching a client with an active fractional flat late fee to JPY is refused.
    const lateClient = createTypedResource(db, "clients", {
      organization: "Late Co",
      currencyCode: "USD",
      lateFee: { enabled: true, type: "flat", value: "12.50", days: 7 },
    }) as Record<string, any>;
    expect(() =>
      updateTypedResource(db, "clients", lateClient.sourceId, { currencyCode: "JPY" }),
    ).toThrow(/Late fee: .*whole numbers/i);
  });
});
