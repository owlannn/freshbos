// A deleted invoice can't be archived: an archived one counts in the books, so it would be back
// without Restore's checks (#242), and what it billed (time, expenses, an estimate) could be billed
// twice. Bringing it back with an update goes through the same checks. Nor can a deleted invoice,
// estimate or credit be emailed, shared, marked as sent or converted. Fictional data only.
import { afterEach, describe, expect, it } from "vite-plus/test";
import { runReport } from "./repositories/reports";
import { configureEmailBinding } from "./services/email-service";
import { writeSettingsSection } from "./settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp>;
afterEach(() => {
  t.close();
  configureEmailBinding(null);
});

const act = (resource: string, id: string, action: string, body: Record<string, unknown> = {}) =>
  t.request("POST", `/api/resources/${resource}/${id}/actions/${action}`, body);
const record = async (resource: string, id: string) =>
  (await t.request("GET", `/api/resources/${resource}/${id}`)).json.data as Record<string, any>;
const setVisibility = (id: string, visibilityState: number) =>
  t.request("PUT", `/api/resources/invoices/${id}`, { visibilityState });
const remove = async (id: string) =>
  expect((await t.request("DELETE", `/api/resources/invoices/${id}`)).status).toBe(200);

async function create(resource: string, body: Record<string, unknown>) {
  const res = await t.request("POST", `/api/resources/${resource}`, body);
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return String(res.json.data.sourceId);
}

/** What the books say was billed and is owed. */
function books() {
  const card = (kind: string, label: string) =>
    Number(
      runReport(t.db, kind, {
        start: "2026-01-01",
        end: "2099-12-31",
        asOf: "2099-12-31",
        currency: "USD",
        method: "accrual",
      }).summaryCards?.find((c) => c.label === label)?.value,
    );
  return {
    profit: card("profit-loss", "Net Profit (USD)"),
    owed: card("accounts-aging", "Total Outstanding"),
  };
}

async function setup() {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  return create("clients", { organization: "Globex Ltd." });
}

/** An hour of time worth 100.00, billed on an invoice that was then deleted. */
async function deletedTimeInvoice() {
  const client = await setup();
  const project = await create("projects", {
    title: "Website",
    clientSourceId: client,
    projectType: "hourly_rate",
    billingMethod: "project_rate",
    rateAmount: "100",
  });
  await create("timeEntries", {
    projectSourceId: project,
    clientSourceId: client,
    duration: 3600,
    startedAt: "2026-12-01T10:00:00",
    localStartedAt: "2026-12-01T10:00:00",
    isLogged: true,
    billable: true,
  });
  const billTime = async () => {
    const res = await act("timeEntries", "all", "generate_invoice", {
      clientSourceId: client,
      includeExpenses: "none",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const id = String(res.json.invoiceSourceId);
    expect((await act("invoices", id, "mark_sent")).status).toBe(200);
    return id;
  };
  const deleted = await billTime();
  expect(books()).toEqual({ profit: 100, owed: 100 });
  await remove(deleted);
  expect(books()).toEqual({ profit: 0, owed: 0 });
  return { deleted, billAgain: billTime };
}

/** An estimate of 500.00, converted to an invoice that was then deleted. */
async function deletedEstimateInvoice() {
  const client = await setup();
  const estimate = await create("estimates", {
    clientSourceId: client,
    createDate: "2026-12-01",
    status: "sent",
    lines: [{ name: "Website", qty: 1, unitCost: "500.00" }],
  });
  const convert = async () => {
    const res = await act("estimates", estimate, "convert_to_invoice");
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const id = String(res.json.invoiceSourceId);
    expect((await act("invoices", id, "mark_sent")).status).toBe(200);
    return id;
  };
  const deleted = await convert();
  await remove(deleted);
  return { estimate, deleted, billAgain: convert };
}

const WAYS = [
  { way: "the archive action", archive: (id: string) => act("invoices", id, "archive") },
  { way: "an update", archive: (id: string) => setVisibility(id, 2) },
];

describe("archiving a deleted invoice", () => {
  it.each(WAYS)("is refused, so its time is billed once: $way", async ({ archive }) => {
    const s = await deletedTimeInvoice();
    const res = await archive(s.deleted);
    expect(res.status).toBe(409);
    expect(res.json.error).toMatch(/^Invoice \S+ was deleted, so it can't be archived\./);
    expect((await record("invoices", s.deleted)).visibilityState).toBe(1);
    await s.billAgain();
    expect(books()).toEqual({ profit: 100, owed: 100 });
  });

  it.each(WAYS)("is refused once its estimate is on another invoice: $way", async ({ archive }) => {
    const s = await deletedEstimateInvoice();
    await s.billAgain();
    expect((await archive(s.deleted)).status).toBe(409);
    expect(books()).toEqual({ profit: 500, owed: 500 });
  });

  it("is reported by the invoice list's Archive, which archives the others", async () => {
    const s = await deletedEstimateInvoice();
    const live = await s.billAgain();
    const res = await t.request("POST", "/api/invoices/bulk", {
      action: "archive",
      sourceIds: [s.deleted, live],
    });
    expect(res.json).toMatchObject({ done: 1, failed: [{ sourceId: s.deleted }] });
    expect(res.json.failed[0].error).toMatch(/was deleted, so it can't be archived/);
    expect((await record("invoices", s.deleted)).visibilityState).toBe(1);
    expect((await record("invoices", live)).visibilityState).toBe(2);
    expect(books()).toEqual({ profit: 500, owed: 500 });
  });
});

describe("a deleted document", () => {
  const DOCUMENTS = [
    {
      resource: "invoices",
      type: "invoice",
      name: "Invoice",
      actions: ["send_by_email", "mark_sent", "share_link", "archive"],
    },
    {
      resource: "estimates",
      type: "estimate",
      name: "Estimate",
      actions: [
        "send_by_email",
        "mark_sent",
        "share_link",
        "accept",
        "decline",
        "convert_to_invoice",
        "archive",
      ],
    },
    {
      resource: "creditNotes",
      type: "credit_note",
      name: "Credit",
      actions: ["send_by_email", "archive"],
    },
  ];
  it.each(DOCUMENTS)("in $resource is left alone until it's restored", async (d) => {
    const client = await setup();
    const sent: string[] = [];
    configureEmailBinding({
      send: async (m) => {
        sent.push(m.subject);
        return { messageId: "<m@example.com>" };
      },
    });
    writeSettingsSection(t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
    const id = await create(d.resource, {
      clientSourceId: client,
      ...(d.resource === "creditNotes"
        ? { amount: 500 }
        : { lines: [{ name: "Website", qty: 1, unitCost: "500.00" }] }),
    });
    expect((await t.request("DELETE", `/api/resources/${d.resource}/${id}`)).status).toBe(200);
    const deleted = await record(d.resource, id);
    const to = { toEmail: "ap@example.com" };
    const refused = (res: { status: number; json: any }, what: string) =>
      expect([what, res.status, res.json.error]).toEqual([
        what,
        409,
        expect.stringMatching(`^${d.name} \\S+ was deleted, so it can't be .+\\. Restore it first`),
      ]);
    for (const action of d.actions) refused(await act(d.resource, id, action, to), action);
    const email = { entityType: d.type, entitySourceId: id, ...to };
    refused(await t.request("POST", "/api/emails/send", email), "emails/send");
    const archived = { visibilityState: 2 };
    refused(await t.request("PUT", `/api/resources/${d.resource}/${id}`, archived), "update");
    if (d.resource === "invoices" || d.resource === "estimates") {
      refused(await t.request("GET", `/api/${d.resource}/${id}/share-link`), "share-link");
    }
    if (d.resource === "invoices") {
      refused(
        await t.request("PUT", `/api/resources/invoices/${id}`, { status: "sent" }),
        "put status=sent",
      );
      refused(
        await t.request("PUT", `/api/resources/invoices/${id}`, { displayStatus: "sent" }),
        "put displayStatus=sent",
      );
      refused(
        await t.request("PUT", `/api/resources/invoices/${id}`, { v3Status: "viewed" }),
        "put v3Status=viewed",
      );
    } else if (d.resource === "estimates") {
      for (const body of [
        { status: "sent" },
        { uiStatus: "accepted" },
        { uiStatus: "declined" },
        { uiStatus: "invoiced" },
      ]) {
        refused(
          await t.request("PUT", `/api/resources/estimates/${id}`, body),
          `put ${JSON.stringify(body)}`,
        );
      }
    }
    expect(sent).toEqual([]);
    expect(await record(d.resource, id)).toEqual(deleted);

    // Sending the stored status back (or "deleted") keeps it allowed rather than failing.
    if (d.resource === "invoices") {
      expect(
        (await t.request("PUT", `/api/resources/invoices/${id}`, { status: "deleted" })).status,
      ).toBe(200);
      expect(
        (await t.request("PUT", `/api/resources/invoices/${id}`, { status: "draft" })).status,
      ).toBe(200);
    } else if (d.resource === "estimates") {
      expect(
        (await t.request("PUT", `/api/resources/estimates/${id}`, { status: "deleted" })).status,
      ).toBe(200);
      expect((await record("estimates", id)).uiStatus).toBe("draft");
      expect(
        (await t.request("PUT", `/api/resources/estimates/${id}`, { uiStatus: "draft" })).status,
      ).toBe(200);
    }

    expect((await act(d.resource, id, "restore")).status).toBe(200);
    if (d.resource === "invoices" || d.resource === "estimates") {
      expect((await t.request("GET", `/api/${d.resource}/${id}/share-link`)).status).toBe(200);
    }
    expect((await act(d.resource, id, "send_by_email", to)).status).toBe(200);
    expect(sent).toHaveLength(1);
  });
});

describe("archiving a record that has no archive", () => {
  it("is refused instead of answering ok", async () => {
    await setup();
    const accounts = (await t.request("GET", "/api/resources/journalEntryAccounts")).json.data;
    const id = await create("manualJournalEntries", {
      name: "Opening",
      userEnteredDate: "2026-12-01",
      currencyCode: "USD",
      lines: [
        { accountSourceId: accounts[0].sourceId, debit: 10, credit: 0 },
        { accountSourceId: accounts[1].sourceId, debit: 0, credit: 10 },
      ],
    });
    const res = await act("manualJournalEntries", id, "archive");
    expect(res.status).toBe(400);
    expect(res.json.error).toBe("The archive action isn't available for manualJournalEntries");
  });
});

describe("bringing back a deleted invoice made from an estimate with an update", () => {
  it("links the estimate again, so it isn't converted twice", async () => {
    const s = await deletedEstimateInvoice();
    expect((await record("estimates", s.estimate)).invoiced).toBe(false);
    const res = await setVisibility(s.deleted, 0);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect((await record("estimates", s.estimate)).invoiced).toBe(true);
    expect((await act("estimates", s.estimate, "convert_to_invoice")).status).toBe(409);
    expect(books()).toEqual({ profit: 500, owed: 500 });
  });

  it("is refused once the estimate is on another invoice, as Restore is", async () => {
    const s = await deletedEstimateInvoice();
    await s.billAgain();
    const restored = await act("invoices", s.deleted, "restore");
    const updated = await setVisibility(s.deleted, 0);
    expect([restored.status, updated.status]).toEqual([409, 409]);
    expect(updated.json.error).toBe(restored.json.error);
    expect(books()).toEqual({ profit: 500, owed: 500 });
  });

  it("keeps a deleted draft a draft instead of posting it as sent", async () => {
    const client = await setup();
    const draftId = await create("invoices", {
      clientSourceId: client,
      createDate: "2026-12-01",
      dueDate: "2026-12-31",
      lines: [{ name: "Draft work", qty: 1, unitCost: "500.00" }],
    });
    await remove(draftId);
    const res = await setVisibility(draftId, 0);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const restored = await record("invoices", draftId);
    expect({
      visibilityState: restored.visibilityState,
      status: restored.status,
      displayStatus: restored.displayStatus,
    }).toEqual({ visibilityState: 0, status: "draft", displayStatus: "draft" });
    expect(books()).toEqual({ profit: 0, owed: 0 });
  });

  it("keeps a sent one sent when it was imported without a display status", async () => {
    const s = await deletedEstimateInvoice();
    t.sqlite
      .prepare("UPDATE invoices SET display_status = NULL WHERE source_id = ?")
      .run(s.deleted);
    expect((await setVisibility(s.deleted, 0)).status).toBe(200);
    expect((await record("invoices", s.deleted)).status).toBe("sent");
    expect(books()).toEqual({ profit: 500, owed: 500 });
  });
});
