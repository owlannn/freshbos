// #1409: a locked period's Sales Tax Summary keeps the rates and compounding that were charged when
// a tax's rate or its compound setting changes afterwards in Settings.
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { eq } from "drizzle-orm";
import { MIGRATIONS } from "../db/migrations";
import { otherIncomes, periodCloses } from "../db/schema";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";

let app: ReturnType<typeof createTestApp>;
async function api(method: string, path: string, body?: unknown) {
  const { status, json } = await app.request(method, "/api/" + path, body);
  if (status < 200 || status >= 300)
    throw Error(method + " " + path + " " + status + " " + json.error);
  return json.data;
}
beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: {
      name: "Acme Inc.",
      currency: "CAD",
      country: "CA",
      province: "Quebec",
      timezone: "America/Toronto",
      locale: "en-CA",
    },
    owner: TEST_OWNER,
  });
});
afterEach(() => app.close());

function summary() {
  const report = runReport(app.db, "tax-summary", {
    start: "2026-01-01",
    end: "2026-03-31",
    asOf: "2026-03-31",
    currency: "CAD",
    method: "accrual",
  });
  const row = (name: string) => {
    const r = report.rows.find((x) => x.label.startsWith(name));
    if (!r) throw Error("Missing " + name);
    return { rate: r.cells[0], taxable: Number(r.cells[1]), collected: Number(r.cells[2]) };
  };
  return { gst: row("GST"), qst: row("QST") };
}

async function setUpTheIssue() {
  const gst = await api("POST", "resources/taxes", { name: "GST", amount: "5" });
  const qst = await api("POST", "resources/taxes", { name: "QST", amount: "10", compound: true });
  const client = await api("POST", "resources/clients", {
    organization: "Example Customer",
    currencyCode: "CAD",
  });
  await api("POST", "resources/invoices", {
    clientSourceId: client.sourceId,
    currencyCode: "CAD",
    createDate: "2026-02-10",
    dueDate: "2026-03-10",
    status: "sent",
    lines: [
      {
        name: "Consulting",
        qty: 1,
        unitCost: 100,
        taxName1: "GST",
        taxPercent1: 5,
        taxName2: "QST",
        taxPercent2: 10,
      },
    ],
  });
  const income = await api("POST", "resources/otherIncomes", {
    sourceName: "Market stall",
    date: "2026-02-12",
    amount: "115.50",
    currencyCode: "CAD",
    taxes: [
      { name: "GST", percent: "5", amount: "5.00" },
      { name: "QST", percent: "10", amount: "10.50" },
    ],
  });
  return { gst, qst, income };
}

const before = {
  gst: { rate: "5%", taxable: 200, collected: 10 },
  qst: { rate: "10%", taxable: 205, collected: 21 },
};

it("keeps a locked Sales Tax Summary when a tax's rate and compound setting change", async () => {
  const { gst, qst } = await setUpTheIssue();
  expect(summary()).toEqual(before);
  await api("PUT", "settings/accounting", { financialLockDate: "2026-03-31" });
  await api("PUT", "resources/taxes/" + gst.sourceId, { amount: "7" });
  await api("PUT", "resources/taxes/" + qst.sourceId, { amount: "12", compound: false });
  expect(summary()).toEqual(before);
});

it("saves whether each tax on other income was compound", async () => {
  const { income } = await setUpTheIssue();
  const saved = await api("GET", "resources/otherIncomes/" + income.sourceId);
  expect(
    (saved.taxesJson as Array<{ name: string; compound: boolean }>).map((t) => [
      t.name,
      t.compound,
    ]),
  ).toEqual([
    ["GST", false],
    ["QST", true],
  ]);
});

it("backfills the compound flag on existing other income from the tax settings, once", async () => {
  const { income, qst } = await setUpTheIssue();
  // An entry saved before the flag existed.
  app.db
    .update(otherIncomes)
    .set({
      taxesJson: [
        { name: "GST", percent: "5", amount: "5.00" },
        { name: "QST", percent: "10", amount: "10.50" },
      ],
    })
    .where(eq(otherIncomes.sourceId, income.sourceId))
    .run();
  const migration = MIGRATIONS.find((m) => m.name === "other_income_tax_compound")!;
  const run = () => migration.up(app.sqlite as never);
  run();
  // Running it again (after the setting changed) keeps what it recorded.
  await api("PUT", "resources/taxes/" + qst.sourceId, { compound: false });
  run();
  const row = app.db
    .select({ taxesJson: otherIncomes.taxesJson })
    .from(otherIncomes)
    .where(eq(otherIncomes.sourceId, income.sourceId))
    .get()!;
  expect((row.taxesJson as Array<{ compound: boolean }>).map((t) => t.compound)).toEqual([
    false,
    true,
  ]);
});

it("keeps the same taxes when an edit sends them in reverse order", async () => {
  const { income, qst } = await setUpTheIssue();
  await api("PUT", "resources/taxes/" + qst.sourceId, { compound: false });
  await api("PUT", "resources/otherIncomes/" + income.sourceId, {
    note: "Paid in cash",
    taxes: [
      { name: "QST", percent: "10", amount: "10.50" },
      { name: "GST", percent: "5", amount: "5.00" },
    ],
  });
  expect(summary()).toEqual(before);
});

it("keeps which tax was on top when an entry is edited with the same taxes", async () => {
  const { income, qst } = await setUpTheIssue();
  await api("PUT", "resources/taxes/" + qst.sourceId, { compound: false });
  const taxes = [
    { name: "GST", percent: "5", amount: "5.00" },
    { name: "QST", percent: "10", amount: "10.50" },
  ];
  const path = "resources/otherIncomes/" + income.sourceId;
  await api("PUT", path, { note: "Paid in cash", taxes });
  expect(summary()).toEqual(before);
  // Another tax amount is worked out with today's setting.
  taxes[1].amount = "10.00";
  await api("PUT", path, { amount: "115.00", taxes });
  expect(summary().qst.taxable).toBe(200);
});

const label = (start: string, end: string, method = "accrual") =>
  runReport(app.db, "tax-summary", { start, end, currency: "CAD", method }).rows[0].label;

it("keeps a locked Sales Tax Summary's tax name and number when the tax is renamed or replaced", async () => {
  const gst = await api("POST", "resources/taxes", { name: "GST", amount: "5", number: "G-1" });
  const client = await api("POST", "resources/clients", {
    organization: "Example Customer",
    currencyCode: "CAD",
  });
  const invoice = (createDate: string, taxName1: string) =>
    api("POST", "resources/invoices", {
      clientSourceId: client.sourceId,
      currencyCode: "CAD",
      createDate,
      status: "sent",
      lines: [{ name: "Consulting", qty: 1, unitCost: 100, taxName1, taxPercent1: 5 }],
    });
  await invoice("2026-02-10", "GST");
  const locked = () => [
    label("2026-01-01", "2026-03-31"),
    label("2026-01-01", "2026-03-31", "cash"),
  ];
  await api("POST", "resources/otherIncomes", {
    sourceName: "Market stall",
    date: "2026-02-12",
    amount: "105.00",
    currencyCode: "CAD",
    taxes: [{ name: "GST", percent: "5", amount: "5.00" }],
  });
  expect(locked()).toEqual(["GST (#G-1)", "GST (#G-1)"]);
  await api("PUT", "settings/accounting", { financialLockDate: "2026-03-31" });

  await api("PUT", "resources/taxes/" + gst.sourceId, { name: "Federal tax", number: "G-2" });
  expect(locked()).toEqual(["GST (#G-1)", "GST (#G-1)"]);

  await api("DELETE", "resources/taxes/" + gst.sourceId);
  await api("POST", "resources/taxes", { name: "gst", amount: "7", number: "G-3" });
  expect(locked()).toEqual(["GST (#G-1)", "GST (#G-1)"]);

  // An open month shows the tax as it is set up today.
  await invoice("2026-04-10", "gst");
  expect(label("2026-04-01", "2026-04-30")).toBe("gst (#G-3)");
});

it("offers a locked tax in Tax Payments after a rename even before its first payment", async () => {
  const { gst } = await setUpTheIssue();
  const period = { start: "2026-01-01", end: "2026-03-31", currency: "CAD" };
  await api("PUT", "resources/taxes/" + gst.sourceId, { number: "G-1" });
  await api("PUT", "settings/accounting", { financialLockDate: period.end });
  await api("PUT", "resources/taxes/" + gst.sourceId, { name: "Federal tax" });
  const report = runReport(app.db, "tax-payments", period);
  expect(report.taxes).toContainEqual({ value: "GST", label: "GST" });
  const filtered = runReport(app.db, "tax-payments", { ...period, tax: "GST" });
  expect(filtered.summaryCards?.map((card) => card.value)).toEqual([10, 0, 10]);
});

it("keeps the number of a tax renamed after a lock that didn't save numbers yet", async () => {
  const { gst } = await setUpTheIssue();
  await api("PUT", "resources/taxes/" + gst.sourceId, { number: "G-1" });
  await api("PUT", "settings/accounting", { financialLockDate: "2026-03-31" });
  const [close] = app.db.select().from(periodCloses).all();
  const settings = close.settingsJson as { taxes: Array<Record<string, unknown>> };
  for (const t of settings.taxes) {
    delete t.number;
    delete t.amount;
  }
  app.db.update(periodCloses).set({ settingsJson: settings }).run();
  await api("PUT", "resources/taxes/" + gst.sourceId, { name: "Federal tax" });
  expect(label("2026-01-01", "2026-03-31")).toBe("GST (#G-1)");
});

it("shows every rate a tax was charged at", async () => {
  await api("POST", "resources/taxes", { name: "GST", amount: "5" });
  const vendor = await api("POST", "resources/billVendors", { name: "Paper Co" });
  const bill = await api("POST", "resources/bills", {
    vendorSourceId: vendor.sourceId,
    currencyCode: "CAD",
    issueDate: "2026-03-05",
    lines: [
      { description: "Ink", amount: 100, taxName1: "GST", taxPercent1: 13 },
      { description: "Paper", amount: 100, taxName1: "GST", taxPercent1: 5 },
    ],
  });
  await api("POST", "resources/billPayments", {
    billSourceId: bill.sourceId,
    amount: "218.00",
    date: "2026-03-10",
  });
  for (const method of ["accrual", "cash"]) {
    const { cells } = runReport(app.db, "tax-summary", {
      start: "2026-03-01",
      end: "2026-03-31",
      currency: "CAD",
      method,
    }).rows[0];
    expect([cells[0], cells[3], cells[4]], method).toEqual(["5%, 13%", 200, 18]);
  }
});
