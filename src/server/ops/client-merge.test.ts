/**
 * Merging two clients (src/server/ops/client-merge.ts): FreshBooks' "move every document to the
 * original client, then delete the duplicate", in one transaction.
 */
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { checkApiEndpointPermission } from "../../shared/api-permissions";
import {
  getSavedCard,
  getSavedCardById,
  listSavedCards,
  storeSavedCard,
} from "../payments/saved-cards";
import { runRecurringExpense } from "../recurring/recurring-expenses";
import { resolveMemberPermissions } from "../services/auth-service";
import type { RoleName } from "../services/auth-service";
import { CLIENT_LINKED_TABLES } from "./client-merge";
import { setup } from "./client-portal-test-setup";

/** Globex (the duplicate) gets a record in every table that belongs to a client. */
function addGlobexRecords(t: Awaited<ReturnType<typeof setup>>["t"]) {
  const raw = (extra: Record<string, unknown>) => ({ ...extra });
  t.db
    .insert(schema.expenses)
    .values({
      sourceId: "exp-g1",
      clientSourceId: "c-globex",
      amount: "10.00",
      rawJson: raw({ clientid: "c-globex" }),
    })
    .run();
  t.db
    .insert(schema.timeEntries)
    .values({
      sourceId: "te-g1",
      clientSourceId: "c-globex",
      rawJson: raw({ client_id: "c-globex" }),
    })
    .run();
  t.db
    .insert(schema.projects)
    .values({
      sourceId: "prj-g1",
      clientSourceId: "c-globex",
      title: "Site",
      rawJson: raw({ client_id: "c-globex" }),
    })
    .run();
  t.db
    .insert(schema.retainers)
    .values({ sourceId: "ret-g1", clientSourceId: "c-globex", rawJson: raw({}) })
    .run();
  t.db
    .insert(schema.recurringProfiles)
    .values({
      sourceId: "rec-g1",
      clientSourceId: "c-globex",
      rawJson: raw({ customerid: "c-globex" }),
    })
    .run();
  t.db
    .insert(schema.documentComments)
    .values({
      sourceId: "cm-g1",
      entityType: "invoice",
      entitySourceId: "inv-g1",
      clientSourceId: "c-globex",
      authorType: "client",
      authorName: "Globex",
      body: "Hello",
      createdAt: "2026-11-02T00:00:00.000Z",
    })
    .run();
  t.db
    .update(schema.invoices)
    .set({ rawJson: { customerid: "c-globex", note: "kept" } })
    .where(eq(schema.invoices.sourceId, "inv-g1"))
    .run();
  t.db
    .insert(schema.clientContacts)
    .values([
      // Already on Acme (same address): not added twice.
      { clientSourceId: "c-globex", sourceId: "ct-9", email: "SAM@acme.example.com", rawJson: {} },
      // New, with a source id Acme already uses: moved under a new id.
      {
        clientSourceId: "c-globex",
        sourceId: "ct-1",
        email: "pat@globex.example.com",
        rawJson: {},
      },
    ])
    .run();
  t.db
    .insert(schema.mileageTrips)
    .values({
      sourceId: "trip-g1",
      date: "2026-11-03",
      distance: "12",
      unit: "mi",
      rateId: "US",
      rate: "0.70",
      amount: "8.40",
      currencyCode: "USD",
      clientSourceId: "c-globex",
      expenseSourceId: "exp-g1",
      billable: 1,
      createdAt: "2026-11-03T00:00:00.000Z",
      updatedAt: "2026-11-03T00:00:00.000Z",
    })
    .run();
  t.db
    .insert(schema.otherIncomes)
    .values({
      sourceId: "oi-g1",
      clientSourceId: "c-globex",
      amount: "25.00",
      rawJson: raw({ clientid: "c-globex" }),
    })
    .run();
  t.db
    .insert(schema.clientPortalMembers)
    .values({
      sourceId: "cpm-g1",
      clientSourceId: "c-globex",
      email: "lee@globex.example.com",
      createdAt: "2026-11-01T00:00:00.000Z",
    })
    .run();
}

const count = (t: Awaited<ReturnType<typeof setup>>["t"], sql: string, ...args: unknown[]) =>
  (t.sqlite.prepare(sql).get(...args) as { n: number }).n;

describe("merging clients", () => {
  it("moves every record, contact, card and portal access onto the kept client and deletes the duplicate", async () => {
    const { t, staffCookie, signIn } = await setup();
    addGlobexRecords(t);
    storeSavedCard(t.db, "c-globex", {
      customerId: "cus_test",
      paymentMethodId: "pm_globex",
      brand: "visa",
      last4: "4242",
      expMonth: 1,
      expYear: 2030,
    });
    // Globex's own address is signed in to the portal before the merge.
    const globexBrowser = await signIn("billing@globex.example.com");

    t.setCookie(staffCookie);
    const res = await t.request("POST", "/api/clients/c-acme/merge", {
      duplicateSourceId: "c-globex",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.data).toMatchObject({
      sourceId: "c-acme",
      mergedSourceId: "c-globex",
      mergedName: "Globex",
      moved: {
        invoices: 1,
        estimates: 1,
        credits: 1,
        expenses: 1,
        timeEntries: 1,
        projects: 1,
        retainers: 1,
        recurringTemplates: 1,
        comments: 1,
        savedCard: 1,
        portalTeam: 1,
        mileageTrips: 1,
        otherIncome: 1,
      },
    });
    // pay-g1 and pay-mixed both pointed at an Acme or Globex client; only pay-g1 was Globex's.
    expect(res.json.data.moved.payments).toBe(1);

    for (const [table] of CLIENT_LINKED_TABLES) {
      expect(
        count(t, `SELECT count(*) AS n FROM "${table}" WHERE client_source_id = ?`, "c-globex"),
        table,
      ).toBe(0);
    }
    expect(
      count(t, "SELECT count(*) AS n FROM invoices WHERE client_source_id = ?", "c-acme"),
    ).toBe(5);
    // The FreshBooks client id inside the stored record moved too; the rest of it is kept.
    const inv = t.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.sourceId, "inv-g1"))
      .get();
    expect(inv?.rawJson).toEqual({ customerid: "c-acme", note: "kept" });
    const income = t.db
      .select()
      .from(schema.otherIncomes)
      .where(eq(schema.otherIncomes.sourceId, "oi-g1"))
      .get();
    expect(income).toMatchObject({ clientSourceId: "c-acme", rawJson: { clientid: "c-acme" } });
    const te = t.db
      .select()
      .from(schema.timeEntries)
      .where(eq(schema.timeEntries.sourceId, "te-g1"))
      .get();
    expect((te!.rawJson as any).client_id).toBe("c-acme");

    // Contacts: no duplicate address, a clashing id renamed, and Globex's own email kept as a contact.
    const contacts = t.db
      .select()
      .from(schema.clientContacts)
      .where(eq(schema.clientContacts.clientSourceId, "c-acme"))
      .all();
    const emails = contacts
      .map((c) => String(c.email).toLowerCase())
      .sort((a, b) => a.localeCompare(b));
    expect(emails).toEqual([
      "billing@globex.example.com",
      "pat@globex.example.com",
      "sam@acme.example.com",
    ]);
    expect(new Set(contacts.map((c) => c.sourceId)).size).toBe(contacts.length);
    expect(
      count(t, "SELECT count(*) AS n FROM client_contacts WHERE client_source_id = ?", "c-globex"),
    ).toBe(0);

    // Saved card and portal team moved.
    expect(
      count(
        t,
        "SELECT count(*) AS n FROM client_payment_methods WHERE client_source_id = ?",
        "c-acme",
      ),
    ).toBe(1);
    expect(
      count(
        t,
        "SELECT count(*) AS n FROM client_portal_members WHERE client_source_id = ?",
        "c-acme",
      ),
    ).toBe(1);

    // The duplicate is deleted and marked as merged.
    const dup = t.db
      .select()
      .from(schema.clients)
      .where(eq(schema.clients.sourceId, "c-globex"))
      .get();
    expect(dup?.visibilityState).toBe(1);
    expect((dup!.rawJson as any).merged_into).toBe("c-acme");

    // Activity log.
    const event = t.sqlite
      .prepare("SELECT payload_json FROM app_events WHERE type = 'clients.merged'")
      .get() as { payload_json: string };
    expect(JSON.parse(event.payload_json)).toMatchObject({
      clientSourceId: "c-acme",
      mergedClientSourceId: "c-globex",
      mergedClientName: "Globex",
    });

    // Globex's portal session carries on, now on the kept client, which shows everything.
    const docs = await globexBrowser.call("GET", "/api/portal/documents");
    expect(docs.status).toBe(200);
    expect(docs.json.data.client.name).toBe("Acme Inc.");
    expect(docs.json.data.invoices.map((i: any) => i.invoiceNumber).sort()).toEqual([
      "A-001",
      "A-002",
      "G-001",
    ]);

    // A merged client can't be merged again.
    const again = await t.request("POST", "/api/clients/c-acme/merge", {
      duplicateSourceId: "c-globex",
    });
    expect(again.status).toBe(404);
  });

  it("moves recurring expenses, receipt drafts, client files and agreements onto the kept client", async () => {
    const { t, staffCookie } = await setup();
    const now = "2026-11-05T00:00:00.000Z";

    // Recurring expense template (billable to Globex) + imported raw_json clientid.
    t.db
      .insert(schema.recurringExpenses)
      .values({
        sourceId: "rexp-g1",
        status: "active",
        frequency: "m",
        startDate: "2026-11-01",
        nextDate: "2026-11-01",
        vendor: "Cloud Host",
        amount: "150.00",
        currencyCode: "USD",
        templateJson: {
          vendor: "Cloud Host",
          amount: "150.00",
          currencyCode: "USD",
          clientSourceId: "c-globex",
          billable: true,
        },
        rawJson: { clientid: "c-globex", vendor: "Cloud Host" },
        createdAt: now,
        updatedAt: now,
      })
      .run();

    // Pending emailed receipt draft assigned to Globex.
    t.db
      .insert(schema.expenseDrafts)
      .values({
        sourceId: "draft-g1",
        staffSourceId: "1",
        fieldsJson: {
          vendor: "Courier Co",
          amount: "22.50",
          currencyCode: "USD",
          clientSourceId: "c-globex",
          billable: true,
        },
        reviewJson: {},
        createdAt: now,
      })
      .run();

    // Files linked directly to Globex (one unique, one already linked to Acme).
    t.db
      .insert(schema.files)
      .values([
        { sourceId: "file-g1", storageStatus: "stored", rawJson: {} },
        { sourceId: "file-shared", storageStatus: "stored", rawJson: {} },
      ])
      .run();
    t.db
      .insert(schema.fileLinks)
      .values([
        {
          fileSourceId: "file-g1",
          entityType: "client",
          entitySourceId: "c-globex",
          relation: "attachment",
        },
        {
          fileSourceId: "file-shared",
          entityType: "client",
          entitySourceId: "c-acme",
          relation: "attachment",
        },
        {
          fileSourceId: "file-shared",
          entityType: "client",
          entitySourceId: "c-globex",
          relation: "attachment",
        },
      ])
      .run();

    // Agreement belonging to Globex.
    t.db
      .insert(schema.agreements)
      .values({
        sourceId: "agr-g1",
        agreementNumber: "AGR-1",
        title: "MSA",
        bodyHtml: "<p>Terms</p>",
        status: "draft",
        clientSourceId: "c-globex",
        createdAt: now,
        updatedAt: now,
      })
      .run();

    t.setCookie(staffCookie);
    const res = await t.request("POST", "/api/clients/c-acme/merge", {
      duplicateSourceId: "c-globex",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.data.moved).toMatchObject({
      recurringExpenses: 1,
      expenseDrafts: 1,
      files: 1,
      agreements: 1,
    });

    // Recurring expense template and its next generated expense belong to Acme.
    const rec = t.db
      .select()
      .from(schema.recurringExpenses)
      .where(eq(schema.recurringExpenses.sourceId, "rexp-g1"))
      .get()!;
    expect((rec.templateJson as Record<string, unknown>).clientSourceId).toBe("c-acme");
    expect((rec.rawJson as Record<string, unknown>).clientid).toBe("c-acme");
    const runs = runRecurringExpense({ db: t.db, sqlite: t.sqlite }, rec, { today: "2026-11-05" });
    expect(runs).toHaveLength(1);
    const createdExp = t.db
      .select()
      .from(schema.expenses)
      .where(eq(schema.expenses.sourceId, runs[0]!.expenseSourceId!))
      .get()!;
    expect(createdExp.clientSourceId).toBe("c-acme");

    // Receipt draft moved to Acme.
    const draft = t.db
      .select()
      .from(schema.expenseDrafts)
      .where(eq(schema.expenseDrafts.sourceId, "draft-g1"))
      .get()!;
    expect((draft.fieldsJson as Record<string, unknown>).clientSourceId).toBe("c-acme");

    // Client files moved without duplicating the shared link.
    expect(
      count(
        t,
        "SELECT count(*) AS n FROM file_links WHERE entity_type = 'client' AND entity_source_id = ?",
        "c-globex",
      ),
    ).toBe(0);
    const acmeFiles = t.db
      .select()
      .from(schema.fileLinks)
      .where(eq(schema.fileLinks.entitySourceId, "c-acme"))
      .all()
      .map((l) => l.fileSourceId)
      .sort();
    expect(acmeFiles).toEqual(["file-g1", "file-shared"]);

    // Agreement moved to Acme.
    const agr = t.db
      .select()
      .from(schema.agreements)
      .where(eq(schema.agreements.sourceId, "agr-g1"))
      .get()!;
    expect(agr.clientSourceId).toBe("c-acme");
  });

  it("readdresses the duplicate's drafts to the kept client; sent documents keep what they were issued with", async () => {
    const { t, staffCookie } = await setup();
    t.db
      .update(schema.clients)
      .set({ pStreet: "1 Main St", pCity: "Springfield", pCountry: "US", vatNumber: "VAT-1" })
      .where(eq(schema.clients.sourceId, "c-acme"))
      .run();
    const issuedTo = {
      organization: "Globex",
      street: "9 Old Rd",
      city: "Shelbyville",
      vatNumber: "OLD-9",
    };
    // inv-g1 (sent) was issued to Globex's old address; add a draft invoice and a draft estimate.
    t.db
      .update(schema.invoices)
      .set({ ...issuedTo, rawJson: { organization: "Globex", street: "9 Old Rd" } })
      .where(eq(schema.invoices.sourceId, "inv-g1"))
      .run();
    t.db
      .insert(schema.invoices)
      .values({
        sourceId: "inv-g-draft",
        clientSourceId: "c-globex",
        invoiceNumber: "G-DRAFT",
        status: "draft",
        amount: "10.00",
        ...issuedTo,
        rawJson: { organization: "Globex", street: "9 Old Rd", notes: "kept" },
      })
      .run();
    t.db
      .insert(schema.estimates)
      .values({
        sourceId: "est-g-draft",
        clientSourceId: "c-globex",
        estimateNumber: "E-GDRAFT",
        status: "draft",
        ...issuedTo,
        rawJson: { organization: "Globex" },
      })
      .run();

    t.setCookie(staffCookie);
    const res = await t.request("POST", "/api/clients/c-acme/merge", {
      duplicateSourceId: "c-globex",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.data.moved.draftsReaddressed).toBe(2);

    const inv = (id: string) =>
      t.db.select().from(schema.invoices).where(eq(schema.invoices.sourceId, id)).get()!;
    const draft = inv("inv-g-draft");
    expect(draft).toMatchObject({
      clientSourceId: "c-acme",
      organization: "Acme Inc.",
      street: "1 Main St",
      city: "Springfield",
      vatNumber: "VAT-1",
    });
    expect(draft.rawJson).toMatchObject({
      organization: "Acme Inc.",
      street: "1 Main St",
      notes: "kept",
      contacts: [{ email: "ap@acme.example.com" }],
    });
    const est = t.db
      .select()
      .from(schema.estimates)
      .where(eq(schema.estimates.sourceId, "est-g-draft"))
      .get()!;
    expect(est).toMatchObject({ organization: "Acme Inc.", street: "1 Main St" });

    // The sent invoice still shows who it was issued to.
    expect(inv("inv-g1")).toMatchObject({ clientSourceId: "c-acme", ...issuedTo });
    expect(inv("inv-g1").rawJson).toMatchObject({ organization: "Globex", street: "9 Old Rd" });
    // Acme's own draft is left alone.
    expect(inv("inv-a3").organization).toBeNull();
  });

  it("keeps both clients' saved cards, with the kept client's default (#1252)", async () => {
    const { t, staffCookie } = await setup();
    const card = (client: string, pm: string, last4: string) =>
      storeSavedCard(t.db, client, {
        customerId: `cus_${client}`,
        paymentMethodId: pm,
        brand: "visa",
        last4,
        expMonth: 1,
        expYear: 2030,
      });
    card("c-acme", "pm_acme", "1111");
    card("c-globex", "pm_globex", "2222");
    card("c-globex", "pm_globex2", "3333");
    // A Globex template that charges its second card keeps charging it after the merge.
    const chosen = listSavedCards(t.db, "c-globex").find((m) => m.last4 === "3333")!;
    t.setCookie(staffCookie);
    const res = await t.request("POST", "/api/clients/c-acme/merge", {
      duplicateSourceId: "c-globex",
    });
    expect(res.status).toBe(200);
    expect(res.json.data.removedCard).toBeNull();
    expect(res.json.data.moved.savedCard).toBe(2);
    const rows = t.sqlite
      .prepare(
        "SELECT client_source_id, payment_method_id, is_default FROM client_payment_methods ORDER BY payment_method_id",
      )
      .all();
    expect(rows).toEqual([
      { client_source_id: "c-acme", payment_method_id: "pm_acme", is_default: 1 },
      { client_source_id: "c-acme", payment_method_id: "pm_globex", is_default: 0 },
      { client_source_id: "c-acme", payment_method_id: "pm_globex2", is_default: 0 },
    ]);
    expect(getSavedCardById(t.db, "c-acme", chosen.id)?.paymentMethodId).toBe("pm_globex2");
  });

  it("makes the duplicate's default the default when the kept client has no saved card", async () => {
    const { t, staffCookie } = await setup();
    storeSavedCard(t.db, "c-globex", {
      customerId: "cus_g",
      paymentMethodId: "pm_g",
      brand: "visa",
      last4: "2222",
      expMonth: 1,
      expYear: 2030,
    });
    t.setCookie(staffCookie);
    const res = await t.request("POST", "/api/clients/c-acme/merge", {
      duplicateSourceId: "c-globex",
    });
    expect(res.status).toBe(200);
    expect(getSavedCard(t.db, "c-acme")).toMatchObject({
      paymentMethodId: "pm_g",
      isDefault: true,
    });
  });

  it("gives team members' Client Access to the duplicate to the kept client", async () => {
    const { t, staffCookie } = await setup();
    const invite = async (email: string, clientAccess: unknown) => {
      const res = await t.request("POST", "/api/team-members", {
        firstName: "Pat",
        lastName: "Member",
        email,
        role: "employee",
        clientAccess,
      });
      expect(res.status).toBe(201);
    };
    t.setCookie(staffCookie);
    await invite("only-globex@example.com", { mode: "specific", clientIds: ["c-globex"] });
    await invite("both@example.com", { mode: "specific", clientIds: ["c-acme", "c-globex"] });
    await invite("not-globex@example.com", { mode: "all", clientIds: ["c-globex"] });
    await invite("only-acme@example.com", { mode: "specific", clientIds: ["c-acme"] });
    expect(
      (
        await t.request("PUT", "/api/settings/team", {
          defaultClientAccess: { mode: "specific", clientIds: ["c-globex"] },
        })
      ).status,
    ).toBe(200);

    const res = await t.request("POST", "/api/clients/c-acme/merge", {
      duplicateSourceId: "c-globex",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.data.moved.clientAccess).toBe(3);

    const members = (await t.request("GET", "/api/team-members")).json.data as Array<{
      email: string;
      clientAccess: unknown;
    }>;
    const access = (email: string) => members.find((m) => m.email === email)?.clientAccess;
    expect(access("only-globex@example.com")).toEqual({ mode: "specific", clientIds: ["c-acme"] });
    expect(access("both@example.com")).toEqual({ mode: "specific", clientIds: ["c-acme"] });
    expect(access("not-globex@example.com")).toEqual({ mode: "all", clientIds: ["c-acme"] });
    expect(access("only-acme@example.com")).toEqual({ mode: "specific", clientIds: ["c-acme"] });
    const team = (await t.request("GET", "/api/settings/team")).json;
    expect(team.defaultClientAccess).toEqual({ mode: "specific", clientIds: ["c-acme"] });
  });

  it("refuses the same client twice, unknown and deleted clients", async () => {
    const { t, staffCookie } = await setup();
    t.setCookie(staffCookie);
    expect(
      (await t.request("POST", "/api/clients/c-acme/merge", { duplicateSourceId: "c-acme" }))
        .status,
    ).toBe(400);
    expect(
      (await t.request("POST", "/api/clients/c-acme/merge", { duplicateSourceId: "c-none" }))
        .status,
    ).toBe(404);
    expect(
      (await t.request("POST", "/api/clients/c-none/merge", { duplicateSourceId: "c-acme" }))
        .status,
    ).toBe(404);
    t.db
      .update(schema.clients)
      .set({ visibilityState: 1 })
      .where(eq(schema.clients.sourceId, "c-globex"))
      .run();
    expect(
      (await t.request("POST", "/api/clients/c-acme/merge", { duplicateSourceId: "c-globex" }))
        .status,
    ).toBe(404);
    // Nothing moved.
    expect(
      count(t, "SELECT count(*) AS n FROM invoices WHERE client_source_id = ?", "c-globex"),
    ).toBe(1);
  });

  it("rolls everything back when a step fails", async () => {
    const { t, staffCookie } = await setup();
    // A trigger makes the last step (deleting the duplicate) fail.
    t.sqlite
      .prepare(
        `CREATE TRIGGER fail_merge BEFORE UPDATE OF visibility_state ON clients
      BEGIN SELECT RAISE(ABORT, 'boom'); END`,
      )
      .run();
    t.setCookie(staffCookie);
    const res = await t.request("POST", "/api/clients/c-acme/merge", {
      duplicateSourceId: "c-globex",
    });
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(
      count(t, "SELECT count(*) AS n FROM invoices WHERE client_source_id = ?", "c-globex"),
    ).toBe(1);
    expect(count(t, "SELECT count(*) AS n FROM app_events WHERE type = 'clients.merged'")).toBe(0);
  });

  it("is for owners and admins only", () => {
    const allowed = (role: RoleName) =>
      checkApiEndpointPermission("POST", "/api/clients/c-acme/merge", {
        ...resolveMemberPermissions(role, undefined),
        role,
      }).allowed;
    expect(allowed("owner")).toBe(true);
    expect(allowed("admin")).toBe(true);
    for (const role of ["manager", "accountant", "employee", "contractor"] as const)
      expect(allowed(role), role).toBe(false);
  });
});

describe("dismiss possible duplicates", () => {
  async function inviteAndSignIn(
    t: Awaited<ReturnType<typeof setup>>["t"],
    staffCookie: string,
    opts: { role: RoleName; email: string; clientAccess?: unknown },
  ) {
    t.setCookie(staffCookie);
    const created = await t.request("POST", "/api/team-members", {
      firstName: "Casey",
      lastName: opts.role,
      email: opts.email,
      role: opts.role,
      ...(opts.clientAccess ? { clientAccess: opts.clientAccess } : {}),
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const token = new URL(created.json.inviteUrl).searchParams.get("reset");
    t.setCookie("");
    const reset = await t.request("POST", "/api/auth/reset-password", {
      token,
      password: `pw-${crypto.randomUUID()}`,
    });
    expect(reset.status, JSON.stringify(reset.json)).toBe(200);
    return t.getCookie();
  }

  it("clears possible_duplicates while keeping checkout_link_client, and writes to the activity log", async () => {
    const { t, staffCookie } = await setup();
    t.db
      .update(schema.clients)
      .set({
        rawJson: {
          checkout_link_client: true,
          possible_duplicates: ["c-acme"],
          note: "keep me",
        },
      })
      .where(eq(schema.clients.sourceId, "c-globex"))
      .run();

    t.setCookie(staffCookie);
    const res = await t.request("POST", "/api/clients/c-globex/dismiss-duplicates");
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json).toEqual({
      ok: true,
      data: { sourceId: "c-globex", dismissed: ["c-acme"] },
    });

    const row = t.db
      .select()
      .from(schema.clients)
      .where(eq(schema.clients.sourceId, "c-globex"))
      .get()!;
    expect(row.rawJson).toEqual({ checkout_link_client: true, note: "keep me" });
    expect(row.rawJson).not.toHaveProperty("possible_duplicates");

    const ev = t.sqlite
      .prepare("SELECT payload_json FROM app_events WHERE type = 'clients.duplicates_dismissed'")
      .all() as Array<{ payload_json: string }>;
    expect(ev).toHaveLength(1);
    expect(JSON.parse(ev[0]!.payload_json)).toMatchObject({
      clientSourceId: "c-globex",
      clientName: "Globex",
      dismissedSourceIds: ["c-acme"],
    });

    // Idempotent when called again: no duplicate activity event.
    const again = await t.request("POST", "/api/clients/c-globex/dismiss-duplicates");
    expect(again.status).toBe(200);
    expect(again.json).toEqual({
      ok: true,
      data: { sourceId: "c-globex", dismissed: [] },
    });
    expect(
      (
        t.sqlite
          .prepare(
            "SELECT count(*) AS n FROM app_events WHERE type = 'clients.duplicates_dismissed'",
          )
          .get() as { n: number }
      ).n,
    ).toBe(1);
  });

  it("refuses unknown and deleted clients with 404", async () => {
    const { t, staffCookie } = await setup();
    t.setCookie(staffCookie);
    expect((await t.request("POST", "/api/clients/c-none/dismiss-duplicates")).status).toBe(404);
    t.db
      .update(schema.clients)
      .set({ visibilityState: 1, rawJson: { possible_duplicates: ["c-acme"] } })
      .where(eq(schema.clients.sourceId, "c-globex"))
      .run();
    expect((await t.request("POST", "/api/clients/c-globex/dismiss-duplicates")).status).toBe(404);
  });

  it("enforces owner/admin role and Client Access scope", async () => {
    const { t, staffCookie } = await setup({ email: false });
    t.db
      .update(schema.clients)
      .set({ rawJson: { checkout_link_client: true, possible_duplicates: ["c-acme"] } })
      .where(eq(schema.clients.sourceId, "c-globex"))
      .run();

    const allowed = (role: RoleName) =>
      checkApiEndpointPermission("POST", "/api/clients/c-globex/dismiss-duplicates", {
        ...resolveMemberPermissions(role, undefined),
        role,
      }).allowed;
    expect(allowed("owner")).toBe(true);
    expect(allowed("admin")).toBe(true);
    for (const role of ["manager", "accountant", "employee", "contractor"] as const)
      expect(allowed(role), role).toBe(false);

    // Employee, Accountant and Manager get 403 and cannot clear possible_duplicates.
    for (const role of ["employee", "accountant", "manager"] as const) {
      const cookie = await inviteAndSignIn(t, staffCookie, {
        role,
        email: `${role}@example.com`,
      });
      t.setCookie(cookie);
      const res = await t.request("POST", "/api/clients/c-globex/dismiss-duplicates");
      expect(res.status, role).toBe(403);
    }

    // An admin restricted by Client Access to Acme gets 404 for Globex.
    const limitedAdminCookie = await inviteAndSignIn(t, staffCookie, {
      role: "admin",
      email: "limited-admin@example.com",
      clientAccess: { mode: "specific", clientIds: ["c-acme"] },
    });
    t.setCookie(limitedAdminCookie);
    expect((await t.request("POST", "/api/clients/c-globex/dismiss-duplicates")).status).toBe(404);

    // Still flagged after all refused attempts.
    const stillFlagged = t.db
      .select()
      .from(schema.clients)
      .where(eq(schema.clients.sourceId, "c-globex"))
      .get()!;
    expect(stillFlagged.rawJson).toMatchObject({ possible_duplicates: ["c-acme"] });

    // An admin whose Client Access includes Globex can dismiss it.
    const allowedAdminCookie = await inviteAndSignIn(t, staffCookie, {
      role: "admin",
      email: "allowed-admin@example.com",
      clientAccess: { mode: "specific", clientIds: ["c-globex"] },
    });
    t.setCookie(allowedAdminCookie);
    const ok = await t.request("POST", "/api/clients/c-globex/dismiss-duplicates");
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.data.dismissed).toEqual(["c-acme"]);
  });
});

describe("client merge respects the financial lock date", () => {
  it("refuses merging when the duplicate has a record in a locked period and leaves everything untouched", async () => {
    const { t, staffCookie } = await setup();
    t.setCookie(staffCookie);

    // Put Globex's invoice in February 2026 and add a payment on it, plus an unlocked March expense.
    t.db
      .update(schema.invoices)
      .set({ createDate: "2026-02-10", invoiceNumber: "INV-2026-02" })
      .where(eq(schema.invoices.sourceId, "inv-g1"))
      .run();
    t.db
      .insert(schema.payments)
      .values({
        sourceId: "pay-g-feb",
        clientSourceId: "c-globex",
        invoiceSourceId: "inv-g1",
        date: "2026-02-15",
        amount: "50.00",
        currencyCode: "USD",
        visibilityState: 0,
        rawJson: {},
      })
      .run();
    t.db
      .insert(schema.expenses)
      .values({
        sourceId: "exp-g-march",
        clientSourceId: "c-globex",
        vendor: "March Co",
        date: "2026-03-10",
        amount: "25.00",
        currencyCode: "USD",
        visibilityState: 0,
        rawJson: {},
      })
      .run();

    // Lock books through February 28, 2026.
    expect(
      (await t.request("PUT", "/api/settings/accounting", { financialLockDate: "2026-02-28" }))
        .status,
    ).toBe(200);

    const res = await t.request("POST", "/api/clients/c-acme/merge", {
      duplicateSourceId: "c-globex",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(409);
    expect(res.json.error).toMatch(/INV-2026-02/);
    expect(res.json.error).toMatch(/2026-02-10|02\/10\/2026|10\/02\/2026/);
    expect(res.json.error).toMatch(/Settings → Accounting/);
    expect(res.json.error).toMatch(/set the lock date again/i);

    // Nothing moved: Globex is still active, and its invoice, payment, and March expense stayed on Globex.
    expect(
      t.db.select().from(schema.clients).where(eq(schema.clients.sourceId, "c-globex")).get()
        ?.visibilityState,
    ).not.toBe(1);
    expect(
      t.db.select().from(schema.invoices).where(eq(schema.invoices.sourceId, "inv-g1")).get()
        ?.clientSourceId,
    ).toBe("c-globex");
    expect(
      t.db.select().from(schema.payments).where(eq(schema.payments.sourceId, "pay-g-feb")).get()
        ?.clientSourceId,
    ).toBe("c-globex");
    expect(
      t.db.select().from(schema.expenses).where(eq(schema.expenses.sourceId, "exp-g-march")).get()
        ?.clientSourceId,
    ).toBe("c-globex");

    // Moving the lock date back before February lets the merge go through.
    expect(
      (await t.request("PUT", "/api/settings/accounting", { financialLockDate: "2026-01-31" }))
        .status,
    ).toBe(200);
    const ok = await t.request("POST", "/api/clients/c-acme/merge", {
      duplicateSourceId: "c-globex",
    });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(
      t.db.select().from(schema.invoices).where(eq(schema.invoices.sourceId, "inv-g1")).get()
        ?.clientSourceId,
    ).toBe("c-acme");
  });

  it("refuses merging when the duplicate has a locked expense, payment, credit, other income, or journal entry", async () => {
    const cases: Array<{
      name: string;
      seed: (db: Awaited<ReturnType<typeof setup>>["t"]["db"]) => void;
      match: RegExp;
    }> = [
      {
        name: "payment",
        seed: (db) =>
          db
            .insert(schema.payments)
            .values({
              sourceId: "pay-lock",
              clientSourceId: "c-globex",
              date: "2026-02-05",
              amount: "40.00",
              currencyCode: "USD",
              visibilityState: 0,
              rawJson: {},
            })
            .run(),
        match: /payment/i,
      },
      {
        name: "imported payment whose client comes from the later invoice",
        seed: (db) =>
          db
            .insert(schema.payments)
            .values({
              sourceId: "pay-early",
              invoiceSourceId: "inv-g1",
              date: "2026-02-28",
              amount: "8.12",
              currencyCode: "USD",
              rawJson: {},
            })
            .run(),
        match: /payment/i,
      },
      {
        name: "credit note",
        seed: (db) =>
          db
            .insert(schema.creditNotes)
            .values({
              sourceId: "cn-lock",
              clientSourceId: "c-globex",
              creditNumber: "CN-42",
              date: "2026-02-06",
              amount: "30.00",
              currencyCode: "USD",
              visibilityState: 0,
              rawJson: {},
            })
            .run(),
        match: /CN-42/,
      },
      {
        name: "expense",
        seed: (db) =>
          db
            .insert(schema.expenses)
            .values({
              sourceId: "exp-lock",
              clientSourceId: "c-globex",
              vendor: "Locked Vendor",
              date: "2026-02-07",
              amount: "20.00",
              currencyCode: "USD",
              visibilityState: 0,
              rawJson: {},
            })
            .run(),
        match: /Locked Vendor/,
      },
      {
        name: "other income",
        seed: (db) =>
          db
            .insert(schema.otherIncomes)
            .values({
              sourceId: "oi-lock",
              clientSourceId: "c-globex",
              date: "2026-02-08",
              amount: "15.00",
              currencyCode: "USD",
              visibilityState: 0,
              rawJson: {},
            })
            .run(),
        match: /other income/i,
      },
      {
        name: "journal entry",
        seed: (db) =>
          db
            .insert(schema.journalEntryDetails)
            .values({
              sourceId: "je-lock",
              clientSourceId: "c-globex",
              userEnteredDate: "2026-02-09",
              debitAmount: "10.00",
              creditAmount: "0.00",
              currencyCode: "USD",
              rawJson: {},
            })
            .run(),
        match: /journal entry/i,
      },
    ];

    for (const c of cases) {
      const { t, staffCookie } = await setup();
      t.setCookie(staffCookie);
      // Move Globex's fixture invoice to March so only the seeded record is in the locked period.
      t.db
        .update(schema.invoices)
        .set({ createDate: "2026-03-15" })
        .where(eq(schema.invoices.sourceId, "inv-g1"))
        .run();
      c.seed(t.db);
      expect(
        (await t.request("PUT", "/api/settings/accounting", { financialLockDate: "2026-02-28" }))
          .status,
      ).toBe(200);
      const res = await t.request("POST", "/api/clients/c-acme/merge", {
        duplicateSourceId: "c-globex",
      });
      expect(res.status, c.name).toBe(409);
      expect(res.json.error, c.name).toMatch(c.match);
      t.close();
    }
  });

  it("allows merging when all of the duplicate's live records are after the lock date", async () => {
    const { t, staffCookie } = await setup();
    t.setCookie(staffCookie);

    // Acme (kept) has a locked Feb invoice; Globex (duplicate) only has a March invoice and a deleted Feb invoice.
    t.db
      .update(schema.invoices)
      .set({ createDate: "2026-02-05" })
      .where(eq(schema.invoices.clientSourceId, "c-acme"))
      .run();
    t.db
      .update(schema.invoices)
      .set({ createDate: "2026-03-12" })
      .where(eq(schema.invoices.sourceId, "inv-g1"))
      .run();
    t.db
      .insert(schema.invoices)
      .values({
        sourceId: "inv-g-deleted-feb",
        clientSourceId: "c-globex",
        invoiceNumber: "INV-DEL",
        createDate: "2026-02-10",
        amount: "99.00",
        currencyCode: "USD",
        visibilityState: 1,
        rawJson: {},
      })
      .run();

    expect(
      (await t.request("PUT", "/api/settings/accounting", { financialLockDate: "2026-02-28" }))
        .status,
    ).toBe(200);

    const res = await t.request("POST", "/api/clients/c-acme/merge", {
      duplicateSourceId: "c-globex",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(
      t.db.select().from(schema.invoices).where(eq(schema.invoices.sourceId, "inv-g1")).get()
        ?.clientSourceId,
    ).toBe("c-acme");
  });
});
