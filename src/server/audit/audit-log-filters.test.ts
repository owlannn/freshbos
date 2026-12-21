/**
 * The Audit Log's filters and columns (#976), as FreshBooks' Audit Log report
 * (https://support.freshbooks.com/hc/en-us/articles/25756416565901): User (Your Changes), Client,
 * Change Type, Entry Type and Entry Number, and each row's Change Type, Entry Type, Entry Number
 * and link. A member never sees events of records their modules don't open. Fictional data only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { runReport } from "../repositories/reports";
import type { Report, ReportOptions } from "../repositories/reports";
import { AUDIT_ENTRY_TYPES, auditChangeType, auditEntryType } from "../../shared/audit-filters";
import { eq } from "drizzle-orm";
import { appEvents, invoiceLines } from "../../db/schema";
import { validateReportSearch } from "../../client/lib/report-search";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp>;
let ownerCookie = "";
let samCookie = "";
let ownerId = "";
let samId = "";
let acmeId = "";
let globexId = "";
let invoice: { sourceId: string; invoiceNumber: string };
let expenseId = "";

const as = (cookie: string, method: string, path: string, body?: unknown) => {
  t.setCookie(cookie);
  return t.request(method, path, body);
};

const ALL_TIME = { start: "2020-01-01", end: "2099-12-31" };
const run = (params: Record<string, string> = {}, options: ReportOptions = {}) =>
  runReport(t.db, "audit-log", { ...ALL_TIME, ...params }, options);
// Cells: Change Type, Entry Type, Entry Number, User, Details, Event.
const events = (r: Report) => r.rows.map((x) => String(x.cells[5]));
const col = (r: Report, key: string) => r.columns.findIndex((c) => c.key === key) - 1;

beforeAll(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  ownerCookie = t.getCookie();
  ownerId = (await as(ownerCookie, "GET", "/api/auth/session")).json.user.sourceId;
  acmeId = (await as(ownerCookie, "POST", "/api/resources/clients", { organization: "Acme Inc." }))
    .json.data.sourceId;
  globexId = (
    await as(ownerCookie, "POST", "/api/resources/clients", { organization: "Globex Example" })
  ).json.data.sourceId;
  const inv = await as(ownerCookie, "POST", "/api/resources/invoices", {
    clientSourceId: acmeId,
    createDate: "2026-03-01",
    lines: [{ name: "Design", qty: 1, unitCost: 100 }],
  });
  expect(inv.status, JSON.stringify(inv.json)).toBe(201);
  invoice = inv.json.data;
  await as(ownerCookie, "PUT", `/api/resources/invoices/${invoice.sourceId}`, {
    notes: "Thanks!",
  });
  const exp = await as(ownerCookie, "POST", "/api/resources/expenses", {
    vendor: "Example Shop",
    amount: 20,
    date: "2026-03-02",
    clientSourceId: globexId,
  });
  expect(exp.status, JSON.stringify(exp.json)).toBe(201);
  expenseId = exp.json.data.sourceId;
  expect(
    (await as(ownerCookie, "DELETE", `/api/resources/expenses/${expenseId}`)).status,
  ).toBeLessThan(300);
  expect(
    (await as(ownerCookie, "PUT", "/api/settings/time-tracking", { roundTo: "15" })).status,
  ).toBe(200);

  // Sam, a team member, logs some time.
  const invite = await as(ownerCookie, "POST", "/api/team-members", {
    firstName: "Sam",
    lastName: "Example",
    email: "sam@example.com",
    role: "employee",
  });
  expect(invite.status, JSON.stringify(invite.json)).toBe(201);
  samId = invite.json.data.userSourceId;
  const token = new URL(invite.json.inviteUrl).searchParams.get("reset");
  t.setCookie("");
  await t.request("POST", "/api/auth/reset-password", { token, password: "pw-sam-example-1" });
  samCookie = t.getCookie();
  const time = await as(samCookie, "POST", "/api/resources/timeEntries", {
    duration: 600,
    isLogged: true,
  });
  expect(time.status, JSON.stringify(time.json)).toBe(201);
});

afterAll(() => t?.close());

describe("Audit Log columns (#976)", () => {
  it("shows the Change Type, Entry Type and the invoice's own number, linking to it", () => {
    const r = run();
    expect(r.columns.map((c) => c.label)).toEqual([
      "Timestamp",
      "Change Type",
      "Entry Type",
      "Entry Number",
      "User",
      "Details",
      "Event",
    ]);
    expect(r.columns[col(r, "changeType") + 1].pill).toBe(true);
    const created = r.rows.find(
      (x) =>
        x.cells[5] === "audit.invoices.create" || String(x.cells[5]).endsWith("invoices.create"),
    )!;
    expect(created.cells.slice(0, 3)).toEqual(["Create", "Invoice", invoice.invoiceNumber]);
    expect(created.cellHrefs?.[2]).toBe(`/invoices/${invoice.sourceId}`);
    const deleted = r.rows.find((x) => x.cells[1] === "Expense" && x.cells[0] === "Delete");
    expect(deleted?.cells[2]).toBe(expenseId);
    const setting = r.rows.find((x) => x.cells[5] === "settings.time-tracking.update")!;
    expect(setting.cells.slice(0, 2)).toEqual(["Settings Update", "Setting"]);
  });
});

describe("Audit Log filters (#976)", () => {
  it("Change Type: only that kind of change", () => {
    const r = run({ changeType: "delete" });
    expect(r.rows.length).toBeGreaterThan(0);
    expect(r.rows.every((x) => x.cells[0] === "Delete")).toBe(true);
    const settings = run({ changeType: "settings" });
    expect(events(settings)).toEqual(["settings.time-tracking.update"]);
  });

  it("Entry Type: only that kind of record", () => {
    const r = run({ entryType: "expense" });
    expect(r.rows.length).toBeGreaterThan(0);
    expect(r.rows.every((x) => x.cells[1] === "Expense")).toBe(true);
    expect(events(run({ entryType: "setting" }))).toEqual(["settings.time-tracking.update"]);
  });

  it("Client: only events of the chosen clients' records", () => {
    const acme = run({ clients: acmeId });
    expect(acme.rows.some((x) => x.cells[1] === "Invoice")).toBe(true);
    expect(acme.rows.some((x) => x.cells[1] === "Time Entry")).toBe(false);
    expect(acme.rows.some((x) => x.cells[1] === "Expense")).toBe(false);
    expect(acme.rows.some((x) => x.cells[1] === "Setting")).toBe(false);
    const globex = run({ clients: globexId });
    expect(globex.rows.length).toBeGreaterThan(0);
    expect(globex.rows.every((x) => x.cells[1] === "Expense" || x.cells[1] === "Client")).toBe(
      true,
    );
  });

  it("Entry Number: the records shown with that number", () => {
    const byNumber = run({ entryNumber: invoice.invoiceNumber });
    expect(events(byNumber)).toEqual(["invoices.update", "invoices.create"]);
    // A record with no number of its own goes by its id, with the Entry Type to tell them apart.
    const expense = run({ entryNumber: expenseId, entryType: "expense" });
    expect(events(expense)).toEqual(["expenses.delete", "expenses.create"]);
  });

  it("User: one team member's changes, and Your Changes", () => {
    const sam = run({ user: samId });
    expect(sam.rows.length).toBeGreaterThan(0);
    expect(sam.rows.every((x) => x.cells[3] === "Sam Example")).toBe(true);
    expect(sam.teamMembers?.map((m) => m.value)).toEqual(expect.arrayContaining([samId, ownerId]));
    const mine = run({ user: "me" }, { currentUserSourceId: ownerId });
    expect(mine.rows.length).toBeGreaterThan(0);
    expect(mine.rows.some((x) => x.cells[3] === "Sam Example")).toBe(false);
    expect(mine.rows.some((x) => x.cells[1] === "Invoice")).toBe(true);
    // Your Changes with no one signed in (a script) matches nothing.
    expect(run({ user: "me" }).rows).toEqual([]);
  });

  it("filters through the API, and the CSV-sized page stays filtered", async () => {
    const res = await as(ownerCookie, "GET", "/api/reports/audit-log?changeType=settings&user=me");
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(events(res.json as Report)).toEqual(["settings.time-tracking.update"]);
  });
});

describe("who may see which events (#976)", () => {
  it("leaves out events of records the member's modules don't open, and their entry types", () => {
    const modules = { invoices: false, expenses: true, settings: false, clients: true };
    const r = run({}, { modules });
    expect(r.rows.some((x) => x.cells[1] === "Invoice")).toBe(false);
    expect(r.rows.some((x) => x.cells[1] === "Setting")).toBe(false);
    expect(r.rows.some((x) => x.cells[1] === "Expense")).toBe(true);
    const offered = r.auditEntryTypes?.map((e) => e.value) ?? [];
    expect(offered).not.toContain("invoice");
    expect(offered).toContain("expense");
    // Asking for a hidden entry type, or a hidden record's number, finds nothing.
    expect(run({ entryType: "invoice" }, { modules }).rows).toEqual([]);
    expect(run({ entryNumber: invoice.invoiceNumber }, { modules }).rows).toEqual([]);
  });
});

describe("change and entry types of plain events", () => {
  it.each([
    ["invoices.send_reminder", "status", "invoice"],
    ["banking.connection_restored", "status", "bank-account"],
    ["banking.transaction.unmatch", "delete", "bank-account"],
    ["banking.import_statement", "create", "bank-account"],
    ["settings.emails.update", "settings", "setting"],
    ["team_members.update", "edit", "team-member"],
    ["expenses.create", "create", "expense"],
    ["auth.login", "other", "team-member"],
    // #1012 review: a business created is created, a saved card an edit, a sync a status change.
    ["business.created", "create", "setting"],
    ["clients.card_saved", "edit", "client"],
    ["banking.sync", "status", "bank-account"],
    ["backups.offsite_configured", "settings", "setting"],
    ["billVendors.create", "create", "vendor"],
    ["brandNew.thing", "other", "other"],
  ])("%s is %s on %s", (type, change, entry) => {
    expect(auditChangeType(type)).toBe(change);
    expect(auditEntryType(type)).toBe(entry);
  });
});

describe("Audit Log review (#1012)", () => {
  const event = (type: string, payload: Record<string, unknown> = {}) =>
    t.db
      .insert(appEvents)
      .values({ type, source: "test", payloadJson: payload, receivedAt: new Date().toISOString() })
      .run();
  const all = Object.fromEntries(
    AUDIT_ENTRY_TYPES.filter((e) => e.module).map((e) => [e.module, true]),
  ) as Record<string, boolean>;
  const only = (...modules: string[]) =>
    Object.fromEntries(Object.keys(all).map((m) => [m, modules.includes(m)]));

  it("hides events no entry type names from a limited role, and maps the rest to their modules", () => {
    for (const type of [
      "backups.offsite_configured",
      "webhooks.subscription_created",
      "auth.token.create",
      "auth.admin_set_password",
      "agreements.sent",
      "clientContacts.create",
      "services.create",
      "invoiceProfiles.create",
      "checkoutLinks.create",
      "taxes.create",
      "billVendors.create",
      "brandNew.thing",
    ])
      event(type);
    // An accountant: the books, but no Settings, Apps, Team Members, Clients or Estimates.
    const accountant = only("invoices", "payments", "expenses", "bills", "accounting", "reports");
    const seen = events(run({}, { modules: accountant }));
    for (const hidden of [
      "backups.offsite_configured",
      "webhooks.subscription_created",
      "auth.token.create",
      "auth.admin_set_password",
      "agreements.sent",
      "clientContacts.create",
      "services.create",
      "brandNew.thing",
    ])
      expect(seen, hidden).not.toContain(hidden);
    expect(seen).toContain("invoiceProfiles.create");
    // Reports and Expenses only.
    const narrow = events(run({}, { modules: only("reports", "expenses") }));
    for (const hidden of ["invoiceProfiles.create", "checkoutLinks.create", "taxes.create"])
      expect(narrow, hidden).not.toContain(hidden);
    // Vendors without Bills sees vendors.
    expect(events(run({}, { modules: only("reports", "vendors") }))).toContain(
      "billVendors.create",
    );
    // Other: offered and shown only with every module.
    const limited = run({}, { modules: accountant });
    expect(limited.auditEntryTypes?.map((e) => e.value)).not.toContain("other");
    expect(events(run({ entryType: "other" }, { modules: accountant }))).toEqual([]);
    const full = run({}, { modules: all });
    expect(full.auditEntryTypes?.map((e) => e.value)).toContain("other");
    expect(events(full)).toContain("brandNew.thing");
    // The count in the subtitle is of the events shown.
    expect(limited.subtitle).toContain(`${limited.rows.length} events recorded`);
  });

  it("reads the record from each event's own key", () => {
    event("invoice.paid", { invoiceSourceId: invoice.sourceId });
    event("banking.transaction.match", { transactionId: "77", sourceId: invoice.sourceId });
    event("clients.merged", { clientSourceId: acmeId, mergedClientSourceId: globexId });
    const r = run();
    const paid = r.rows.find((x) => x.cells[5] === "invoice.paid")!;
    expect(paid.cells[2]).toBe(invoice.invoiceNumber);
    expect(events(run({ clients: acmeId }))).toContain("invoice.paid");
    expect(events(run({ entryNumber: invoice.invoiceNumber }))).toContain("invoice.paid");
    const matched = r.rows.find((x) => x.cells[5] === "banking.transaction.match")!;
    expect(matched.cells[2]).toBe("—");
    // A merge is in both clients' history.
    expect(events(run({ clients: globexId }))).toContain("clients.merged");
    // Dismissing a possible-duplicate notice appears under client edits for that client.
    event("clients.duplicates_dismissed", {
      clientSourceId: globexId,
      dismissedSourceIds: [acmeId],
    });
    expect(events(run({ clients: globexId, entryType: "client", changeType: "edit" }))).toContain(
      "clients.duplicates_dismissed",
    );
  });

  it("finds a line edit's invoice when the change doesn't name it", () => {
    const line = t.db
      .select()
      .from(invoiceLines)
      .where(eq(invoiceLines.invoiceSourceId, invoice.sourceId))
      .get()!;
    event("invoiceLines.update", {
      audit: {
        action: "update",
        resource: "invoiceLines",
        sourceId: line.sourceId ?? String(line.id),
        changes: [{ field: "quantity", from: 1, to: 2 }],
      },
    });
    const r = run({ entryNumber: invoice.invoiceNumber });
    const edit = r.rows.find((x) => x.cells[5] === "invoiceLines.update")!;
    expect(edit.cells.slice(1, 3)).toEqual(["Invoice", invoice.invoiceNumber]);
    expect(events(run({ clients: acmeId }))).toContain("invoiceLines.update");
  });

  it("finds deleted clients in the Client filter's picker", async () => {
    const gone = (
      await as(ownerCookie, "POST", "/api/resources/clients", { organization: "Vanished Example" })
    ).json.data.sourceId;
    expect((await as(ownerCookie, "DELETE", `/api/resources/clients/${gone}`)).status).toBeLessThan(
      300,
    );
    const names = async (qs: string) =>
      (
        (await as(ownerCookie, "GET", `/api/clients/pick?q=Vanished${qs}`)).json.data as Array<{
          sourceId: string;
        }>
      ).map((c) => c.sourceId);
    expect(await names("&includeArchived=1")).not.toContain(gone);
    expect(await names("&includeArchived=1&includeDeleted=1")).toContain(gone);
  });

  it("keeps any document number in the URL", () => {
    expect(validateReportSearch({ entryNumber: "INV:2026+01" }).entryNumber).toBe("INV:2026+01");
  });
});
