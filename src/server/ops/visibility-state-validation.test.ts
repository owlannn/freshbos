import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { createTeamMemberRecord, updateTeamMemberRecord } from "../services/auth-service";
import { updateTypedResource } from "../repositories/resources";

type App = ReturnType<typeof createTestApp>;

let t: App | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

function as(app: App, cookie: string) {
  app.setCookie(cookie);
  return app;
}

async function setupWithManager() {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const ownerCookie = t.getCookie();
  const ownerSession = await as(t, ownerCookie).request("GET", "/api/auth/session");
  const ownerId = ownerSession.json.user.sourceId as string;

  const invite = await as(t, ownerCookie).request("POST", "/api/team-members", {
    firstName: "Sam",
    lastName: "Manager",
    email: "sam@example.com",
    role: "manager",
  });
  expect(invite.status, JSON.stringify(invite.json)).toBe(201);
  const managerId = invite.json.data.userSourceId as string;
  const token = new URL(invite.json.inviteUrl).searchParams.get("reset");
  t.setCookie("");
  expect(
    (
      await t.request("POST", "/api/auth/reset-password", {
        token,
        password: `pw-${crypto.randomUUID()}`,
      })
    ).status,
  ).toBe(200);
  const managerCookie = t.getCookie();

  // Grant manager access to modules needed to edit invoices, payments, clients, bills, etc.,
  // while keeping canDeleteRecords = false.
  updateTeamMemberRecord(t.db, managerId, {
    customPermissions: {
      modules: {
        clients: true,
        invoices: true,
        estimates: true,
        payments: true,
        expenses: true,
        bills: true,
        projects: true,
      },
      capabilities: {
        canCreateInvoices: true,
        canDeleteRecords: false,
      },
    },
  });

  return { app: t, ownerCookie, ownerId, managerCookie, managerId };
}

async function seedRecords(app: App, ownerCookie: string) {
  const clientRes = await as(app, ownerCookie).request("POST", "/api/resources/clients", {
    organization: "Acme Inc.",
    email: "jane@example.com",
  });
  expect(clientRes.status).toBe(201);
  const clientId = clientRes.json.data.sourceId as string;

  const makeInvoice = async (amount: number) => {
    const res = await as(app, ownerCookie).request("POST", "/api/resources/invoices", {
      clientSourceId: clientId,
      status: "sent",
      createDate: "2026-01-10",
      dueDate: "2026-02-10",
      lines: [{ name: "Consulting", qty: 1, unitCost: amount }],
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    return res.json.data.sourceId as string;
  };

  const unpaidInvoiceId = await makeInvoice(500);
  const paidInvoiceId = await makeInvoice(300);

  const makePayment = async (invoiceSourceId: string, amount: number) => {
    const res = await as(app, ownerCookie).request("POST", "/api/resources/payments", {
      invoiceSourceId,
      amount,
      date: "2026-01-15",
      type: "Credit Card",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    return res.json.data.sourceId as string;
  };

  const manualPaymentId = await makePayment(paidInvoiceId, 100);
  const stripePaymentId = await makePayment(paidInvoiceId, 100);
  const paypalPaymentId = await makePayment(paidInvoiceId, 100);

  // Mark Stripe and PayPal payments as online gateway payments.
  app.sqlite
    .prepare(
      `UPDATE payments SET gateway = 'Stripe', raw_json = json_set(raw_json, '$.gateway', 'Stripe') WHERE source_id = ?`,
    )
    .run(stripePaymentId);
  app.sqlite
    .prepare(
      `UPDATE payments SET gateway = 'PayPal', raw_json = json_set(raw_json, '$.gateway', 'PayPal') WHERE source_id = ?`,
    )
    .run(paypalPaymentId);

  const expenseRes = await as(app, ownerCookie).request("POST", "/api/resources/expenses", {
    vendor: "Office Supplies Co.",
    amount: 45,
    date: "2026-01-12",
  });
  expect(expenseRes.status).toBe(201);
  const expenseId = expenseRes.json.data.sourceId as string;

  const otherIncomeRes = await as(app, ownerCookie).request("POST", "/api/resources/otherIncomes", {
    sourceName: "Interest",
    categoryName: "Other",
    amount: 25,
    date: "2026-01-12",
  });
  expect(otherIncomeRes.status, JSON.stringify(otherIncomeRes.json)).toBe(201);
  const otherIncomeId = otherIncomeRes.json.data.sourceId as string;

  const estimateRes = await as(app, ownerCookie).request("POST", "/api/resources/estimates", {
    clientSourceId: clientId,
    createDate: "2026-01-10",
    lines: [{ name: "Design", qty: 1, unitCost: 200 }],
  });
  expect(estimateRes.status).toBe(201);
  const estimateId = estimateRes.json.data.sourceId as string;

  const itemRes = await as(app, ownerCookie).request("POST", "/api/resources/items", {
    name: "Widget",
    unitCost: 25,
  });
  expect(itemRes.status).toBe(201);
  const itemId = itemRes.json.data.sourceId as string;

  const projectRes = await as(app, ownerCookie).request("POST", "/api/resources/projects", {
    title: "Website Redesign",
    clientSourceId: clientId,
  });
  expect(projectRes.status).toBe(201);
  const projectId = projectRes.json.data.sourceId as string;

  const billRes = await as(app, ownerCookie).request("POST", "/api/resources/bills", {
    issueDate: "2026-01-10",
    dueDate: "2026-02-10",
    lines: [{ description: "Hosting", amount: 80 }],
  });
  expect(billRes.status, JSON.stringify(billRes.json)).toBe(201);
  const billId = billRes.json.data.sourceId as string;

  const creditNoteRes = await as(app, ownerCookie).request("POST", "/api/resources/creditNotes", {
    clientSourceId: clientId,
    date: "2026-01-10",
    lines: [{ name: "Courtesy Credit", qty: 1, unitCost: 50 }],
  });
  expect(creditNoteRes.status, JSON.stringify(creditNoteRes.json)).toBe(201);
  const creditNoteId = creditNoteRes.json.data.sourceId as string;

  return {
    clientId,
    unpaidInvoiceId,
    paidInvoiceId,
    manualPaymentId,
    stripePaymentId,
    paypalPaymentId,
    expenseId,
    otherIncomeId,
    estimateId,
    itemId,
    projectId,
    billId,
    creditNoteId,
  };
}

const NON_CANONICAL_PAYLOADS: Array<Record<string, unknown>> = [
  { vis_state: true },
  { visibilityState: "01" },
  { visibilityState: " 1" },
  { visibility_state: true },
  { visibilityState: false },
  { visibilityState: null },
  { visibilityState: 3 },
  { visibilityState: -1 },
  { visibilityState: 0, vis_state: 1 },
];

describe("resource visibilityState normalization", () => {
  it("rejects non-canonical visibilityState inputs from a manager without Delete Records and leaves records active", async () => {
    const { app, ownerCookie, managerCookie } = await setupWithManager();
    const ids = await seedRecords(app, ownerCookie);

    const targets: Array<[string, string]> = [
      ["payments", ids.manualPaymentId],
      ["payments", ids.stripePaymentId],
      ["payments", ids.paypalPaymentId],
      ["invoices", ids.unpaidInvoiceId],
      ["invoices", ids.paidInvoiceId],
      ["expenses", ids.expenseId],
      ["clients", ids.clientId],
      ["otherIncomes", ids.otherIncomeId],
      ["estimates", ids.estimateId],
      ["items", ids.itemId],
      ["projects", ids.projectId],
      ["bills", ids.billId],
      ["creditNotes", ids.creditNoteId],
    ];

    for (const [resource, sourceId] of targets) {
      for (const payload of NON_CANONICAL_PAYLOADS) {
        const res = await as(app, managerCookie).request(
          "PUT",
          `/api/resources/${resource}/${sourceId}`,
          payload,
        );
        expect(res.status, `${resource} ${JSON.stringify(payload)}`).toBe(400);
      }

      // Canonical delete payloads (all aliases and wrapped form) must require DELETE permission.
      for (const delPayload of [
        { visibilityState: 1 },
        { visibility_state: 1 },
        { vis_state: "1" },
      ]) {
        const res = await as(app, managerCookie).request(
          "PUT",
          `/api/resources/${resource}/${sourceId}`,
          delPayload,
        );
        expect(res.status, `${resource} delete ${JSON.stringify(delPayload)}`).toBe(403);
      }

      const check = await as(app, ownerCookie).request(
        "GET",
        `/api/resources/${resource}/${sourceId}`,
      );
      expect(check.status, resource).toBe(200);
      expect(Number(check.json.data.visibilityState ?? 0), resource).toBe(0);
    }

    // Wrapped delete payload is also routed through DELETE permission check.
    const wrapped = await as(app, managerCookie).request(
      "PUT",
      `/api/resources/invoices/${ids.unpaidInvoiceId}`,
      { invoice: { vis_state: 1 } },
    );
    expect(wrapped.status).toBe(403);
    const invCheck = await as(app, ownerCookie).request(
      "GET",
      `/api/resources/invoices/${ids.unpaidInvoiceId}`,
    );
    expect(Number(invCheck.json.data.visibilityState ?? 0)).toBe(0);
  });

  it("rejects non-canonical and disallowed visibility changes by an owner on online payments and paid invoices", async () => {
    const { app, ownerCookie } = await setupWithManager();
    const ids = await seedRecords(app, ownerCookie);

    for (const paymentId of [ids.stripePaymentId, ids.paypalPaymentId]) {
      for (const bad of [
        { vis_state: true },
        { visibilityState: "01" },
        { visibility_state: true },
      ]) {
        const res = await as(app, ownerCookie).request(
          "PUT",
          `/api/resources/payments/${paymentId}`,
          bad,
        );
        expect(res.status, JSON.stringify(bad)).toBe(400);
      }

      // Online payments cannot be deleted or archived via PUT or direct repository update.
      for (const blocked of [
        { visibilityState: 1 },
        { visibility_state: 1 },
        { visibilityState: 2 },
        { visibility_state: 2 },
        { vis_state: 2 },
      ]) {
        const res = await as(app, ownerCookie).request(
          "PUT",
          `/api/resources/payments/${paymentId}`,
          blocked,
        );
        expect(res.status, JSON.stringify(blocked)).toBe(409);
      }

      // Direct repository guard also refuses visibilityState changes on online payments.
      expect(() =>
        updateTypedResource(app.db, "payments", paymentId, { visibilityState: 1 }),
      ).toThrow(/online/);
      expect(() =>
        updateTypedResource(app.db, "payments", paymentId, { visibility_state: 2 }),
      ).toThrow(/online/);

      // Unchanged visibilityState with a note update is still permitted on online payments.
      const noteEdit = await as(app, ownerCookie).request(
        "PUT",
        `/api/resources/payments/${paymentId}`,
        { visibilityState: 0, note: "Verified note" },
      );
      expect(noteEdit.status, JSON.stringify(noteEdit.json)).toBe(200);
      expect(noteEdit.json.data.note).toBe("Verified note");
      expect(Number(noteEdit.json.data.visibilityState ?? 0)).toBe(0);
    }

    // Paid invoice rejects non-canonical inputs (400) and delete attempts (409).
    for (const bad of [{ vis_state: true }, { visibilityState: "01" }, { visibilityState: " 1" }]) {
      const res = await as(app, ownerCookie).request(
        "PUT",
        `/api/resources/invoices/${ids.paidInvoiceId}`,
        bad,
      );
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    for (const del of [
      { visibilityState: 1 },
      { visibility_state: 1 },
      { invoice: { vis_state: 1 } },
    ]) {
      const res = await as(app, ownerCookie).request(
        "PUT",
        `/api/resources/invoices/${ids.paidInvoiceId}`,
        del,
      );
      expect(res.status, JSON.stringify(del)).toBe(409);
    }
    const paidInv = await as(app, ownerCookie).request(
      "GET",
      `/api/resources/invoices/${ids.paidInvoiceId}`,
    );
    expect(Number(paidInv.json.data.visibilityState ?? 0)).toBe(0);
  });

  it("preserves legitimate archive, restore, and authorized delete visibility updates", async () => {
    const { app, ownerCookie } = await setupWithManager();
    const ids = await seedRecords(app, ownerCookie);

    // Archive and restore an invoice (including via visibility_state alias).
    const archInv = await as(app, ownerCookie).request(
      "PUT",
      `/api/resources/invoices/${ids.unpaidInvoiceId}`,
      { visibility_state: 2 },
    );
    expect(archInv.status, JSON.stringify(archInv.json)).toBe(200);
    expect(archInv.json.data.visibilityState).toBe(2);

    const restoreInv = await as(app, ownerCookie).request(
      "PUT",
      `/api/resources/invoices/${ids.unpaidInvoiceId}`,
      { visibilityState: 0 },
    );
    expect(restoreInv.status, JSON.stringify(restoreInv.json)).toBe(200);
    expect(restoreInv.json.data.visibilityState).toBe(0);

    // Authorized owner can soft-delete a deletable invoice and a manual payment via visibilityState: 1.
    const delInv = await as(app, ownerCookie).request(
      "PUT",
      `/api/resources/invoices/${ids.unpaidInvoiceId}`,
      { visibilityState: 1 },
    );
    expect(delInv.status, JSON.stringify(delInv.json)).toBe(200);
    expect(delInv.json.data.visibilityState).toBe(1);

    const delManualPay = await as(app, ownerCookie).request(
      "PUT",
      `/api/resources/payments/${ids.manualPaymentId}`,
      { visibilityState: 1 },
    );
    expect(delManualPay.status, JSON.stringify(delManualPay.json)).toBe(200);
    expect(delManualPay.json.data.visibilityState).toBe(1);

    // Restoring the deleted manual payment back to 0 works.
    const restoreManualPay = await as(app, ownerCookie).request(
      "PUT",
      `/api/resources/payments/${ids.manualPaymentId}`,
      { visibilityState: 0 },
    );
    expect(restoreManualPay.status, JSON.stringify(restoreManualPay.json)).toBe(200);
    expect(restoreManualPay.json.data.visibilityState).toBe(0);
  });
});

describe("team member status derivation from visibilityState", () => {
  it("prevents a sole owner from archiving or deleting themselves via visibilityState or vis_state", async () => {
    const { app, ownerCookie, ownerId } = await setupWithManager();

    for (const payload of [
      { visibilityState: 1 },
      { visibilityState: 2 },
      { vis_state: 1 },
      { vis_state: "2" },
      { visibility_state: 1 },
    ]) {
      const res = await as(app, ownerCookie).request(
        "PUT",
        `/api/team-members/${ownerId}`,
        payload,
      );
      expect(res.status, JSON.stringify(payload)).toBe(403);
    }

    for (const invalidPayload of [
      { status: "Active", visibilityState: 1 },
      { visibilityState: true },
      { visibilityState: "01" },
      { visibilityState: 0, vis_state: 1 },
    ]) {
      const res = await as(app, ownerCookie).request(
        "PUT",
        `/api/team-members/${ownerId}`,
        invalidPayload,
      );
      expect(res.status, JSON.stringify(invalidPayload)).toBe(400);
    }

    const after = await as(app, ownerCookie).request("GET", `/api/team-members/${ownerId}`);
    expect(after.status).toBe(200);
    expect(after.json.data.status).toBe("Active");
    expect(after.json.data.visibilityState).toBe(0);
  });

  it("prevents self-archiving even when a second owner exists, while allowing archiving the other owner", async () => {
    const { app, ownerCookie, ownerId } = await setupWithManager();

    const secondOwner = createTeamMemberRecord(
      app.db,
      { firstName: "Alex", lastName: "CoOwner", email: "alex@example.com", role: "owner" },
      { status: "Active", allowOwner: true },
    );

    // Owner still cannot archive themselves via visibilityState: 1.
    const selfArchive = await as(app, ownerCookie).request("PUT", `/api/team-members/${ownerId}`, {
      visibilityState: 1,
    });
    expect(selfArchive.status).toBe(403);

    const selfAfter = await as(app, ownerCookie).request("GET", `/api/team-members/${ownerId}`);
    expect(selfAfter.json.data.status).toBe("Active");
    expect(selfAfter.json.data.visibilityState).toBe(0);

    // Archiving and restoring the second owner via visibilityState still works.
    const archiveOther = await as(app, ownerCookie).request(
      "PUT",
      `/api/team-members/${secondOwner.userSourceId}`,
      { visibilityState: 1 },
    );
    expect(archiveOther.status, JSON.stringify(archiveOther.json)).toBe(200);
    expect(archiveOther.json.data.status).toBe("Archived");
    expect(archiveOther.json.data.visibilityState).toBe(1);

    const restoreOther = await as(app, ownerCookie).request(
      "PUT",
      `/api/team-members/${secondOwner.userSourceId}`,
      { visibilityState: 0 },
    );
    expect(restoreOther.status, JSON.stringify(restoreOther.json)).toBe(200);
    expect(restoreOther.json.data.status).toBe("Active");
    expect(restoreOther.json.data.visibilityState).toBe(0);
  });
});
