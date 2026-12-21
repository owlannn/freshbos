// #970: Sales Tax Summary bugs. A named 0% tax (zero-rated sales) counts in the taxable amount,
// the Cash basis says "Collected" rather than "Invoiced/Billed", tax names bucket without regard
// to case, and two taxes can't share a name.
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";

let app: ReturnType<typeof createTestApp>;

async function call(method: string, path: string, body?: unknown) {
  return app.request(method, "/api/" + path, body);
}
async function api(method: string, path: string, body?: unknown) {
  const { status, json } = await call(method, path, body);
  if (status < 200 || status >= 300)
    throw Error(method + " " + path + " " + status + " " + json.error);
  return json.data;
}

beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: {
      name: "Acme Inc.",
      country: "CA",
      currency: "CAD",
      timezone: "America/Vancouver",
      locale: "en-CA",
    },
    owner: TEST_OWNER,
  });
  await api("POST", "resources/taxes", { name: "GST", amount: "5" });
  await api("POST", "resources/taxes", { name: "Zero-Rated", amount: "0" });
});
afterEach(() => app.close());

const report = (method: "accrual" | "cash" = "accrual") =>
  runReport(app.db, "tax-summary", {
    method,
    currency: "CAD",
    start: "2026-01-01",
    end: "2026-12-31",
  });
const row = (r: ReturnType<typeof report>, name: string) =>
  r.rows.filter((x) => x.label === name || x.label.startsWith(name + " ("));

async function invoice(unitCost: number, taxName1: string, taxPercent1: number) {
  const client = await api("POST", "resources/clients", {
    organization: "Example Customer",
    currencyCode: "CAD",
  });
  return api("POST", "resources/invoices", {
    clientSourceId: client.sourceId,
    currencyCode: "CAD",
    createDate: "2026-03-06",
    dueDate: "2026-03-26",
    status: "sent",
    lines: [{ name: "Example", qty: 1, unitCost, taxName1, taxPercent1 }],
  });
}

it("counts a named 0% tax in Taxable Invoiced, with no $0 tax line in the ledger", async () => {
  await invoice(200, "Zero-Rated", 0);
  const [zero] = row(report(), "Zero-Rated");
  expect(zero.cells[1]).toBe(200);
  expect(zero.cells[2]).toBe(0);
  const total = report().rows.find((r) => r.kind === "total")!;
  expect(total.cells[1]).toBe(200);
  // The ledger posts no zero lines for it.
  const gl = runReport(app.db, "general-ledger", {
    method: "accrual",
    currency: "CAD",
    start: "2026-01-01",
    end: "2026-12-31",
  });
  expect(JSON.stringify(gl.rows)).not.toContain("Zero-Rated");
});

it("takes a named 0% tax on a credit note off Taxable Invoiced", async () => {
  const inv = await invoice(200, "Zero-Rated", 0);
  await api("POST", "resources/creditNotes", {
    clientSourceId: inv.clientSourceId,
    currencyCode: "CAD",
    date: "2026-03-19",
    lines: [{ name: "Example", qty: 1, unitCost: 50, taxName1: "Zero-Rated", taxPercent1: 0 }],
    description: "Price reduction",
  });
  expect(row(report(), "Zero-Rated")[0].cells[1]).toBe(150);
});

it("uses Collected wording on the Cash basis", async () => {
  const inv = await invoice(100, "GST", 5);
  await api("POST", "resources/payments", {
    invoiceSourceId: inv.sourceId,
    amount: 105,
    date: "2026-04-01",
    type: "Bank Transfer",
  });
  const cash = report("cash");
  const labels = [
    ...cash.columns.map((c) => c.label),
    ...(cash.summaryCards ?? []).map((c) => c.label),
    ...cash.rows.map((r) => r.label),
  ];
  expect(labels.join("|")).not.toMatch(/Invoiced|Billed/);
  expect(cash.columns.map((c) => c.label)).toContain("Taxable Collected");
  expect(cash.columns.map((c) => c.label)).toContain("Taxes Collected (Sales)");
  expect(cash.summaryCards?.map((c) => c.label)).toContain("Total Collected");
  expect(row(cash, "GST")[0].cells[2]).toBe(5);
  // Accrual keeps FreshBooks' invoice wording.
  const accrual = report();
  expect(accrual.columns.map((c) => c.label)).toContain("Taxable Invoiced");
  expect(accrual.summaryCards?.map((c) => c.label)).toContain("Taxes Billed (Sales)");
});

it("buckets tax names without regard to case", async () => {
  await invoice(100, "gst", 5);
  const r = report();
  const gst = r.rows.filter((x) => x.label.toLowerCase().startsWith("gst"));
  expect(gst).toHaveLength(1);
  expect(gst[0].label).toBe("GST");
  expect(gst[0].cells[1]).toBe(100);
  expect(gst[0].cells[2]).toBe(5);
});

it("refuses a second tax with the same name, in any case", async () => {
  const created = await call("POST", "resources/taxes", { name: " gst ", amount: "7" });
  expect(created.status).toBe(400);
  expect(created.json.error).toMatch(/already/i);
  const pst = await api("POST", "resources/taxes", { name: "PST", amount: "7" });
  const renamed = await call("PUT", `resources/taxes/${pst.sourceId}`, { name: "Gst" });
  expect(renamed.status).toBe(400);
  // Saving a tax under its own name (or a new case of it) is fine.
  expect((await call("PUT", `resources/taxes/${pst.sourceId}`, { name: "pst" })).status).toBe(200);
  expect((await call("PUT", `resources/taxes/${pst.sourceId}`, { amount: "8" })).status).toBe(200);
});
