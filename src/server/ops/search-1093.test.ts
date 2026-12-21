/**
 * Search `#` prefix handling, exact/prefix relevance ranking (#1093), and project archived
 * invoice inclusion (#1075).
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { opCaller } from "./domain-test-helpers";
import { matchesQuery, rankSearchMatch, stripLeadingHash } from "../repositories/resources";
import { filterInvoiceList } from "../../shared/invoice-list";
import { filterEstimateList } from "../../shared/estimate-list";
import { filterBillList } from "../../shared/bill-list";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setupApp() {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  return { t, call: opCaller(t, {}) };
}

describe("search helpers (#1093)", () => {
  it("strips a leading # for document numbers and ignores bare #", () => {
    expect(stripLeadingHash("#0000008")).toBe("0000008");
    expect(stripLeadingHash("  # INV-001 ")).toBe("inv-001");
    expect(stripLeadingHash("#")).toBe("");
    expect(stripLeadingHash("0000008")).toBe("");
  });

  it("matches document numbers with or without leading # in matchesQuery", () => {
    const inv = { invoiceNumber: "0000008", organization: "Acme Inc." };
    const est = { estimateNumber: "EST-042", organization: "Acme Inc." };
    expect(matchesQuery(inv, "#0000008")).toBe(true);
    expect(matchesQuery(inv, "0000008")).toBe(true);
    expect(matchesQuery(est, "#EST-042")).toBe(true);
    expect(matchesQuery(est, "#est")).toBe(true);
    // Standalone `#` does not match records that don't contain `#`.
    expect(matchesQuery(inv, "#")).toBe(false);
    // Leading `#` only strips for document numbers, not client names.
    expect(matchesQuery({ organization: "Acme Inc." }, "#acme")).toBe(false);
  });

  it("ranks exact matches ahead of prefix matches ahead of substring matches", () => {
    expect(rankSearchMatch({ invoiceNumber: "0000008" }, "#0000008")).toBe(0);
    expect(rankSearchMatch({ invoiceNumber: "00000081" }, "#0000008")).toBe(1);
    expect(rankSearchMatch({ description: "See ref 0000008" }, "0000008")).toBe(2);

    expect(rankSearchMatch({ organization: "QA" }, "qa")).toBe(0);
    expect(rankSearchMatch({ organization: "QA-Acme Corp" }, "qa")).toBe(1);
    expect(rankSearchMatch({ organization: "Acme QA Team" }, "qa")).toBe(2);
  });

  it("supports leading # in shared invoice, estimate and bill list filters", () => {
    const invs = filterInvoiceList(
      [
        {
          sourceId: "inv-1",
          invoiceNumber: "0000008",
          clientName: "Acme Inc.",
          description: "Retainer",
          status: "sent",
          amount: "100.00",
          outstanding: "100.00",
          currencyCode: "USD",
          createDate: "2026-01-01",
          dueDate: "2026-01-31",
          visibilityState: 0,
          deposit: {},
        },
      ],
      [],
      { q: "#0000008", kpiCurrency: "USD", today: "2026-01-15", defaultCurrency: "USD" },
    );
    expect(invs.map((r) => r.sourceId)).toEqual(["inv-1"]);

    const ests = filterEstimateList(
      [
        {
          sourceId: "est-1",
          clientSourceId: "c-1",
          clientName: "Acme Inc.",
          estimateNumber: "0000008",
          description: "Phase 1",
          status: "Sent",
          amount: "200.00",
          currencyCode: "USD",
          createDate: "2026-01-01",
          updatedAt: "2026-01-01",
          proposal: false,
          visibilityState: 0,
        },
      ],
      { q: "#0000008" },
    );
    expect(ests.map((r) => r.sourceId)).toEqual(["est-1"]);

    const bills = filterBillList(
      [
        {
          sourceId: "bill-1",
          vendorName: "Office Supply Co.",
          billNumber: "B-008",
          notes: "",
          status: "unpaid",
          amount: "50.00",
          issueDate: "2026-01-01",
          visibilityState: 0,
        },
      ],
      { q: "#B-008" },
    );
    expect(bills.map((r) => r.sourceId)).toEqual(["bill-1"]);
  });
});

describe("API search # prefix and relevance ordering (#1093)", () => {
  it("finds invoices and estimates by #number and ranks exact matches first even when older", async () => {
    const { t } = await setupApp();
    const client = await t.request("POST", "/api/resources/clients", {
      organization: "Acme Inc.",
      email: "jane@example.com",
    });
    expect(client.status).toBe(201);
    const clientSourceId = client.json.data.sourceId as string;

    // Older invoice with exact number 0000008.
    const exactInv = await t.request("POST", "/api/resources/invoices", {
      clientSourceId,
      invoiceNumber: "0000008",
      status: "sent",
      createDate: "2024-01-01",
      dueDate: "2024-01-31",
      lines: [{ name: "Consulting", qty: 1, unitCost: 100 }],
    });
    expect(exactInv.status).toBe(201);

    // 5 newer invoices whose notes mention 0000008 so a date-only sort with limit=5 would drop it.
    for (let i = 1; i <= 5; i++) {
      const r = await t.request("POST", "/api/resources/invoices", {
        clientSourceId,
        invoiceNumber: `000090${i}`,
        status: "sent",
        createDate: `2026-01-0${i}`,
        dueDate: `2026-02-0${i}`,
        notes: "Follow-up referencing 0000008",
        lines: [{ name: "Support", qty: 1, unitCost: 50 }],
      });
      expect(r.status).toBe(201);
    }

    const byHash = await t.request(
      "GET",
      "/api/resources/invoices?q=%230000008&limit=5&includeArchived=true",
    );
    expect(byHash.status).toBe(200);
    expect((byHash.json.data as Array<{ invoiceNumber: string }>)[0]?.invoiceNumber).toBe(
      "0000008",
    );

    const byPlain = await t.request(
      "GET",
      "/api/resources/invoices?q=0000008&limit=5&includeArchived=true",
    );
    expect(byPlain.status).toBe(200);
    const plainRows = byPlain.json.data as Array<{ invoiceNumber: string }>;
    expect(plainRows).toHaveLength(5);
    expect(plainRows[0]?.invoiceNumber).toBe("0000008");

    // Estimate searched with leading #.
    const est = await t.request("POST", "/api/resources/estimates", {
      clientSourceId,
      estimateNumber: "0000008",
      status: "draft",
      createDate: "2024-02-01",
      lines: [{ name: "Scope", qty: 1, unitCost: 250 }],
    });
    expect(est.status).toBe(201);

    const estByHash = await t.request(
      "GET",
      "/api/resources/estimates?q=%230000008&limit=5&includeArchived=true",
    );
    expect(estByHash.status).toBe(200);
    expect((estByHash.json.data as Array<{ estimateNumber: string }>)[0]?.estimateNumber).toBe(
      "0000008",
    );
  });

  it("ranks exact and prefix client and expense matches ahead of newer partial matches", async () => {
    const { t } = await setupApp();

    // Older exact and prefix client matches.
    await t.request("POST", "/api/resources/clients", {
      organization: "QA",
      email: "qa-exact@example.com",
    });
    await t.request("POST", "/api/resources/clients", {
      organization: "QA-Acme Corp",
      email: "qa-prefix@example.com",
    });
    // 5 newer partial matches.
    for (let i = 1; i <= 5; i++) {
      await t.request("POST", "/api/resources/clients", {
        organization: `Northwind ${i}`,
        email: `nw${i}@example.com`,
        note: "Assigned to qa squad",
      });
    }

    const res = await t.request("GET", "/api/resources/clients?q=qa&limit=5&includeArchived=true");
    expect(res.status).toBe(200);
    const orgs = (res.json.data as Array<{ organization: string }>).map((c) => c.organization);
    expect(orgs).toHaveLength(5);
    expect(orgs[0]).toBe("QA");
    expect(orgs[1]).toBe("QA-Acme Corp");

    // Expenses: older exact vendor ranks ahead of newer notes-only matches.
    await t.request("POST", "/api/expenses", {
      vendor: "Acme",
      amount: "25.00",
      currencyCode: "USD",
      date: "2024-01-01",
    });
    for (let i = 1; i <= 5; i++) {
      await t.request("POST", "/api/expenses", {
        vendor: `Coffee Shop ${i}`,
        notes: "Meeting with Acme",
        amount: "10.00",
        currencyCode: "USD",
        date: `2026-01-0${i}`,
      });
    }
    const expRes = await t.request("GET", "/api/expenses?q=Acme&limit=5&includeArchived=true");
    expect(expRes.status).toBe(200);
    const vendors = (expRes.json.data as Array<{ vendor: string }>).map((e) => e.vendor);
    expect(vendors).toHaveLength(5);
    expect(vendors[0]).toBe("Acme");
  });
});

describe("project invoices include archived when requested (#1075)", () => {
  it("returns active and archived project invoices while keeping deleted ones hidden", async () => {
    const { call } = await setupApp();
    const client = await call("POST", "/api/resources/clients", "resources.create", {
      resource: "clients",
      body: { organization: "Acme Inc.", email: "jane@example.com" },
    });
    const clientSourceId = client.json.data.sourceId as string;

    const proj = await call("POST", "/api/resources/projects", "resources.create", {
      resource: "projects",
      body: { title: "Website Redesign", clientSourceId, rateAmount: 150 },
    });
    expect(proj.status).toBe(201);
    const projectSourceId = proj.json.data.sourceId as string;

    const makeProjectInvoice = async (invoiceNumber: string) => {
      const inv = await call("POST", "/api/resources/invoices", "resources.create", {
        resource: "invoices",
        body: {
          clientSourceId,
          invoiceNumber,
          projectId: projectSourceId,
          project_id: projectSourceId,
          status: "sent",
          createDate: "2026-01-01",
          dueDate: "2026-01-31",
          lines: [{ name: "Design", qty: 2, unitCost: 150 }],
        },
      });
      expect(inv.status).toBe(201);
      return inv.json.data.sourceId as string;
    };

    const activeId = await makeProjectInvoice("PROJ-001");
    const archivedId = await makeProjectInvoice("PROJ-002");
    const deletedId = await makeProjectInvoice("PROJ-003");

    await call("PUT", `/api/resources/invoices/${archivedId}`, "resources.update", {
      resource: "invoices",
      sourceId: archivedId,
      body: { visibilityState: 2 },
    });
    await call("DELETE", `/api/resources/invoices/${deletedId}`, "resources.delete", {
      resource: "invoices",
      sourceId: deletedId,
    });

    const list = await call(
      "GET",
      `/api/resources/invoices?projectSourceId=${projectSourceId}&includeArchived=true`,
      "resources.list",
      { resource: "invoices", projectSourceId, includeArchived: true },
    );
    expect(list.status).toBe(200);
    const ids = (list.json.data as Array<{ sourceId: string }>).map((i) => i.sourceId);
    expect(ids).toContain(activeId);
    expect(ids).toContain(archivedId);
    expect(ids).not.toContain(deletedId);
  });
});
