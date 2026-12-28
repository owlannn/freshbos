// #998: Tax setup parity — second default tax on items/services, vendor default sales tax,
// per-tax Chart of Accounts sub-account under Sales Taxes Payable, and soft-archiving deleted
// taxes so historical reports and account mapping keep their registration number and rate.
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import { SUB_ACCOUNT_PREFIX } from "./repositories/account-mapping";

let app: ReturnType<typeof createTestApp>;

async function call(method: string, path: string, body?: unknown) {
  return app.request(method, "/api/" + path, body);
}

async function api(method: string, path: string, body?: unknown) {
  const { status, json } = await call(method, path, body);
  if (status < 200 || status >= 300)
    throw Error(`${method} ${path} ${status} ${json.error ?? JSON.stringify(json)}`);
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
});

afterEach(() => app.close());

describe("#998 tax setup parity", () => {
  it("stores and returns two default taxes on items and services, refusing duplicates", async () => {
    const gst = await api("POST", "resources/taxes", { name: "GST", amount: "5" });
    const pst = await api("POST", "resources/taxes", { name: "PST", amount: "7" });

    // Item with two default taxes
    const item = await api("POST", "resources/items", {
      name: "Design Package",
      unitCostAmount: "500.00",
      tax1SourceId: gst.sourceId,
      tax2SourceId: pst.sourceId,
    });
    expect(item.tax1SourceId).toBe(gst.sourceId);
    expect(item.tax2SourceId).toBe(pst.sourceId);

    const dupItem = await call("POST", "resources/items", {
      name: "Duplicate Tax Item",
      unitCostAmount: "100.00",
      tax1SourceId: gst.sourceId,
      tax2SourceId: gst.sourceId,
    });
    expect(dupItem.status).toBe(400);

    // Service with two default taxes
    const svc = await api("POST", "resources/services", {
      name: "Consulting",
      rate: "150.00",
      tax1: gst.sourceId,
      tax2: pst.sourceId,
    });
    expect(svc.tax1).toBe(gst.sourceId);
    expect(svc.tax2).toBe(pst.sourceId);

    const svcList = (await api("GET", "resources/services")) as Array<{
      sourceId: string;
      tax1: string | null;
      tax2: string | null;
    }>;
    expect(svcList.find((s) => s.sourceId === svc.sourceId)).toMatchObject({
      tax1: gst.sourceId,
      tax2: pst.sourceId,
    });

    // Clearing tax2 on update
    const updatedSvc = await api("PUT", `resources/services/${svc.sourceId}`, { tax2: "" });
    expect(updatedSvc.tax1).toBe(gst.sourceId);
    expect(updatedSvc.tax2).toBeNull();

    const noTax = { tax1SourceId: null, tax2SourceId: null };
    const exempt = await api("PUT", `resources/items/${item.sourceId}`, noTax);
    expect.soft(exempt).toMatchObject({ tax1SourceId: "0", tax2SourceId: "0" });
    const service = await api("PUT", `resources/services/${svc.sourceId}`, { tax1: null });
    expect(service.tax1).toBeNull();

    // Duplicate tax1/tax2 on service update refused
    const dupSvc = await call("PUT", `resources/services/${svc.sourceId}`, {
      tax1: gst.sourceId,
      tax2: gst.sourceId,
    });
    expect(dupSvc.status).toBe(400);
  });

  it("persists default_tax1 and default_tax2 on bill vendors and rejects duplicates", async () => {
    await api("POST", "resources/taxes", { name: "GST", amount: "5" });
    await api("POST", "resources/taxes", { name: "PST", amount: "7" });

    const vendor = await api("POST", "resources/billVendors", {
      name: "Example Supplier",
      currencyCode: "CAD",
      defaultTax1: "GST",
      defaultTax2: "PST",
    });
    expect(vendor.defaultTax1).toBe("GST");
    expect(vendor.defaultTax2).toBe("PST");

    const listed = (await api("GET", "resources/billVendors")) as Array<{
      sourceId: string;
      defaultTax1: string | null;
      defaultTax2: string | null;
    }>;
    expect(listed.find((v) => v.sourceId === vendor.sourceId)).toMatchObject({
      defaultTax1: "GST",
      defaultTax2: "PST",
    });

    // Updating to clear defaultTax2 keeps defaultTax1
    const updated = await api("PUT", `resources/billVendors/${vendor.sourceId}`, {
      defaultTax2: "",
    });
    expect(updated.defaultTax1).toBe("GST");
    expect(updated.defaultTax2).toBeNull();

    // Duplicate default tax rejected (case-insensitive)
    const dup = await call("PUT", `resources/billVendors/${vendor.sourceId}`, {
      defaultTax1: "GST",
      defaultTax2: "gst",
    });
    expect(dup.status).toBe(400);
  });

  it("auto-creates a liability sub-account under Sales Taxes Payable for each new tax and reuses same-name accounts", async () => {
    const gst = await api("POST", "resources/taxes", { name: "GST", amount: "5" });
    const pst = await api("POST", "resources/taxes", { name: "PST", amount: "7" });

    expect(gst.accountSourceId).toMatch(new RegExp(`^${SUB_ACCOUNT_PREFIX}`));
    expect(pst.accountSourceId).toMatch(new RegExp(`^${SUB_ACCOUNT_PREFIX}`));
    expect(gst.accountSourceId).not.toBe(pst.accountSourceId);

    const subs = (await api("GET", "resources/journalEntrySubAccounts")) as Array<{
      sourceId: string;
      parentAccountSourceId: string;
      name: string;
    }>;
    const gstSub = subs.find((s) => `${SUB_ACCOUNT_PREFIX}${s.sourceId}` === gst.accountSourceId);
    const pstSub = subs.find((s) => `${SUB_ACCOUNT_PREFIX}${s.sourceId}` === pst.accountSourceId);
    expect(gstSub).toMatchObject({ parentAccountSourceId: "default-2200", name: "GST" });
    expect(pstSub).toMatchObject({ parentAccountSourceId: "default-2200", name: "PST" });

    // Invoice tax posts to the tax's own sub-account on the trial balance
    const client = await api("POST", "resources/clients", {
      organization: "Example Customer",
      currencyCode: "CAD",
    });
    await api("POST", "resources/invoices", {
      clientSourceId: client.sourceId,
      currencyCode: "CAD",
      createDate: "2026-04-10",
      dueDate: "2026-05-10",
      status: "sent",
      lines: [
        {
          name: "Service",
          qty: 1,
          unitCost: 100,
          taxName1: "GST",
          taxPercent1: 5,
          taxName2: "PST",
          taxPercent2: 7,
        },
      ],
    });
    const tb = runReport(app.db, "trial-balance", {
      method: "accrual",
      currency: "CAD",
      asOf: "2026-04-30",
    });
    const gstRow = tb.rows.find((r) => r.label.includes("Sales Taxes Payable (2200) — GST"));
    const pstRow = tb.rows.find((r) => r.label.includes("Sales Taxes Payable (2200) — PST"));
    expect(gstRow?.cells[2]).toBe(5);
    expect(pstRow?.cells[2]).toBe(7);

    // A top-level liability account with the exact same name is reused instead of making a sub-account
    const hstAccount = await api("POST", "resources/journalEntryAccounts", {
      accountName: "HST",
      accountNumber: "2250",
      accountType: "liability",
    });
    const hst = await api("POST", "resources/taxes", { name: "hst", amount: "13" });
    expect(hst.accountSourceId).toBe(hstAccount.sourceId);

    // Explicit accountSourceId: null leaves it unmapped (parent Sales Taxes Payable)
    const unmapped = await api("POST", "resources/taxes", {
      name: "City Tax",
      amount: "2",
      accountSourceId: null,
    });
    expect(unmapped.accountSourceId).toBeNull();
  });

  it("soft-archives deleted taxes so pickers hide them while Sales Tax Summary and account mapping keep their details", async () => {
    const gst = await api("POST", "resources/taxes", {
      name: "GST",
      amount: "5",
      number: "REG-998-GST",
      recoverable: false,
    });
    const client = await api("POST", "resources/clients", {
      organization: "Example Customer",
      currencyCode: "CAD",
    });
    // Record an invoice, credit note (no rate column on credit_note_lines!), and an expense with GST
    await api("POST", "resources/invoices", {
      clientSourceId: client.sourceId,
      currencyCode: "CAD",
      createDate: "2026-03-10",
      dueDate: "2026-04-10",
      status: "sent",
      lines: [{ name: "Work", qty: 1, unitCost: 200, taxName1: "GST", taxPercent1: 5 }],
    });
    await api("POST", "resources/creditNotes", {
      clientSourceId: client.sourceId,
      currencyCode: "CAD",
      date: "2026-03-15",
      lines: [{ name: "Refund", qty: 1, unitCost: 50, taxName1: "GST", taxPercent1: 5 }],
    });
    await api("POST", "resources/expenses", {
      vendor: "Example Supplier",
      currencyCode: "CAD",
      date: "2026-03-20",
      amount: 105,
      taxName1: "GST",
      taxPercent1: "5",
      taxAmount1: "5.00",
      taxInclusive: true,
    });

    // Delete GST -> soft-archived
    await api("DELETE", `resources/taxes/${gst.sourceId}`);

    // Default picker hides the archived tax
    const activeList = (await api("GET", "resources/taxes")) as Array<{ sourceId: string }>;
    expect(activeList).toEqual([]);

    // Including archived returns it with visibilityState 1
    const withArchived = (await api("GET", "resources/taxes?includeArchived=1")) as Array<{
      sourceId: string;
      visibilityState: number;
      number: string;
    }>;
    expect(withArchived).toHaveLength(1);
    expect(withArchived[0]).toMatchObject({
      sourceId: gst.sourceId,
      visibilityState: 1,
      number: "REG-998-GST",
    });

    // Sales Tax Summary still shows the deleted tax's registration number, rate, and non-recoverable rule
    const summary = runReport(app.db, "tax-summary", {
      method: "accrual",
      currency: "CAD",
      start: "2026-03-01",
      end: "2026-03-31",
    });
    const gstSummary = summary.rows.find((r) => r.label.startsWith("GST"));
    expect(gstSummary?.label).toBe("GST (#REG-998-GST)");
    expect(gstSummary?.cells[0]).toBe("5%");
    expect(gstSummary?.cells[1]).toBe(150); // 200 invoice - 50 credit
    expect(gstSummary?.cells[2]).toBe(7.5); // 10 - 2.5
    expect(gstSummary?.cells[4]).toBe(0); // non-recoverable expense tax stayed out of Taxes Paid

    // Historical ledger still posts to the deleted tax's sub-account
    const tb = runReport(app.db, "trial-balance", {
      method: "accrual",
      currency: "CAD",
      asOf: "2026-03-31",
    });
    const gstTb = tb.rows.find((r) => r.label.includes("Sales Taxes Payable (2200) — GST"));
    expect(gstTb?.cells[2]).toBe(7.5);

    // Re-creating GST after deleting works cleanly, reuses the GST sub-account, and takes precedence
    const gst2 = await api("POST", "resources/taxes", {
      name: "gst",
      amount: "6",
      number: "REG-998-NEW",
      recoverable: true,
    });
    expect(gst2.sourceId).not.toBe(gst.sourceId);
    expect(gst2.accountSourceId).toBe(gst.accountSourceId);

    const activeAfter = (await api("GET", "resources/taxes")) as Array<{
      sourceId: string;
      number: string;
    }>;
    expect(activeAfter).toHaveLength(1);
    expect(activeAfter[0]).toMatchObject({ sourceId: gst2.sourceId, number: "REG-998-NEW" });

    // A duplicate active tax with the same name is still refused
    const dupActive = await call("POST", "resources/taxes", { name: "GST", amount: "7" });
    expect(dupActive.status).toBe(400);

    // Active tax wins in Sales Tax Summary when re-created
    const summaryAfter = runReport(app.db, "tax-summary", {
      method: "accrual",
      currency: "CAD",
      start: "2026-03-01",
      end: "2026-03-31",
    });
    const gstRowAfter = summaryAfter.rows.find((r) => r.label.startsWith("gst"));
    expect(gstRowAfter?.label).toBe("gst (#REG-998-NEW)");
  });

  it("ignores deleted taxes when guessing an unnamed bill tax", async () => {
    const oldTax = await api("POST", "resources/taxes", { name: "OldTax", amount: "5" });
    await api("POST", "resources/taxes", { name: "GST", amount: "5" });
    await api("DELETE", `resources/taxes/${oldTax.sourceId}`);

    const vendor = await api("POST", "resources/billVendors", {
      name: "Example Supplier",
      currencyCode: "CAD",
    });
    // Without filtering deleted taxes, 5% on $100 would be ambiguous between OldTax and GST (400).
    const bill = await api("POST", "resources/bills", {
      vendorSourceId: vendor.sourceId,
      issueDate: "2026-04-01",
      dueDate: "2026-05-01",
      currencyCode: "CAD",
      lines: [{ description: "Supplies", unitCost: "100", quantity: "1", taxAmount: "5.00" }],
    });
    expect(bill.amount).toBe("105.00");
    expect(bill.rawJson.lines[0].tax_name1).toBe("GST");
  });
});
