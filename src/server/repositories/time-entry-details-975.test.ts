/**
 * #975: Time Entry Details keeps each entry's whole note, gives Hours as a number (so a CSV export
 * adds up in a spreadsheet), and splits an invoice line over its time entries in the currency's
 * own minor units.
 */
import { afterEach, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp } from "../test-utils";
import { runReport } from "./reports";
import { createTypedResource } from "./resources";
import { invoicedValueByEntry, projectServiceAmounts } from "./time-rates";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

function setup() {
  t = createTestApp();
  t.db
    .insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "USD", rawJson: {} })
    .run();
  return t.db;
}
const YEAR = { start: "2024-01-01", end: "2024-12-31" };

it("keeps the whole note and gives Hours as a number", () => {
  const db = setup();
  const note =
    "Reviewed the contract draft with the client and wrote up every change requested. ".repeat(2);
  expect(note.length).toBeGreaterThan(70);
  createTypedResource(db, "timeEntries", {
    startedAt: "2024-04-01T09:00:00Z",
    duration: 5400,
    note,
  });
  createTypedResource(db, "timeEntries", { startedAt: "2024-04-02T09:00:00Z", duration: 60 });
  const r = runReport(db, "time-entry-details", YEAR);
  const notes = r.columns.findIndex((c) => c.key === "note") - 1;
  const hours = r.columns.findIndex((c) => c.key === "hours") - 1;
  const lines = r.rows.filter((x) => x.kind === "line");
  expect(lines.map((x) => x.cells[notes])).toContain(note.trim());
  // 1.5 hours, and a minute to four decimals (0.0167), as FreshBooks exports them.
  expect(lines.map((x) => Number(x.cells[hours])).sort((a, b) => a - b)).toEqual([0.0167, 1.5]);
  const total = r.rows.find((x) => x.kind === "total")!;
  expect(total.cells[hours]).toBe(1.5167);
  expect(r.columns[hours + 1]).toMatchObject({ num: true, hours: true });
});

it("splits a line's amount over its entries in the currency's minor units", () => {
  const db = setup();
  const entry = (id: string, duration: number) =>
    db
      .insert(schema.timeEntries)
      .values({ sourceId: id, duration, billed: true, rawJson: {} } as never)
      .run();
  const line = (invoice: string, currency: string, amount: string, ids: string[]) => {
    db.insert(schema.invoices)
      .values({ sourceId: invoice, currencyCode: currency, rawJson: {} } as never)
      .run();
    db.insert(schema.invoiceLines)
      .values({
        invoiceSourceId: invoice,
        amount,
        modernTimeEntriesJson: ids.map((id) => ({ id })),
        rawJson: {},
      } as never)
      .run();
  };
  // A three-decimal currency keeps its fils.
  entry("k1", 3600);
  entry("k2", 3600);
  line("i-kwd", "KWD", "10.005", ["k1", "k2"]);
  // A whole-unit currency splits in whole yen.
  entry("j1", 3600);
  entry("j2", 3600);
  entry("j3", 3600);
  line("i-jpy", "JPY", "1000.00", ["j1", "j2", "j3"]);
  const value = invoicedValueByEntry(db);
  expect(value.get("k1")! + value.get("k2")!).toBeCloseTo(10.005, 6);
  expect([value.get("k1")!, value.get("k2")!].sort((a, b) => a - b)).toEqual([5.002, 5.003]);
  const yen = ["j1", "j2", "j3"].map((id) => value.get(id)!);
  expect(yen.every((v) => Number.isInteger(v))).toBe(true);
  expect(yen.reduce((a, b) => a + b, 0)).toBe(1000);
});

it("totals a service's billed time in the currency's minor units, not cents", () => {
  const db = setup();
  for (const id of ["k1", "k2"])
    db.insert(schema.timeEntries)
      .values({
        sourceId: id,
        projectSourceId: "p1",
        serviceSourceId: "s1",
        duration: 3600,
        billed: true,
        rawJson: {},
      } as never)
      .run();
  db.insert(schema.invoices)
    .values({ sourceId: "i-kwd", currencyCode: "KWD", rawJson: {} } as never)
    .run();
  db.insert(schema.invoiceLines)
    .values({
      invoiceSourceId: "i-kwd",
      amount: "10.005",
      modernTimeEntriesJson: [{ id: "k1" }, { id: "k2" }],
      rawJson: {},
    } as never)
    .run();
  expect(projectServiceAmounts(db, "p1").s1.billedAmount).toBe(10.005);
});
