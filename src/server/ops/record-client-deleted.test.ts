/**
 * Templates, retainers, projects, expenses, time and credits can't be saved on, or moved to, a client
 * that was deleted or merged into another (#1471), as invoices and estimates can't (#691). Records
 * already on such a client keep it, and edits that leave the client alone still save. A deleted
 * client's retainer says it is stopped.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { getOrCreatePublicToken } from "../services/auth-store";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
  vi.unstubAllGlobals();
});

async function setup() {
  t = createTestApp();
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  const app = t;
  const client = async (organization: string) =>
    (await app.request("POST", "/api/resources/clients", { organization })).json.data
      .sourceId as string;
  return {
    app,
    acme: await client("Acme Inc."),
    globex: await client("Globex Corp."),
    initech: await client("Initech"),
  };
}

const LINES = [{ name: "Work", qty: 1, unitCost: 100 }];
const EXPENSE = { vendor: "North Supply", amount: "50", date: "2026-01-10" };
const RECORDS = [
  ["resources/recurringProfiles", "recurring template", { frequency: "m", linesJson: LINES }],
  ["resources/retainers", "retainer", { title: "Care", startDate: "2026-01-01", amount: "200" }],
  ["resources/projects", "project", { title: "Spring catalog" }],
  ["resources/expenses", "expense", EXPENSE],
  ["expenses", "expense", EXPENSE],
  ["resources/timeEntries", "time entry", { duration: 3600, startedAt: "2026-01-10T15:00:00Z" }],
  ["resources/creditNotes", "credit", { date: "2026-01-10", lines: LINES }],
] as const;

describe("a record can't be on a deleted or merged client (#1471)", () => {
  for (const [path, noun, body] of RECORDS) {
    it(`/api/${path} refuses a deleted client, new and on edit`, async () => {
      const { app, acme, globex, initech } = await setup();
      const list = path === "expenses" ? "resources/expenses" : path;
      // One already on Globex before it is deleted.
      const kept = await app.request("POST", `/api/${path}`, { ...body, clientSourceId: globex });
      expect(kept.status, JSON.stringify(kept.json)).toBe(201);
      expect((await app.request("DELETE", `/api/resources/clients/${globex}`)).status).toBe(200);
      const countBefore = (await app.request("GET", `/api/${list}`)).json.data.length;

      const made = await app.request("POST", `/api/${path}`, { ...body, clientSourceId: globex });
      expect(made.status, JSON.stringify(made.json)).toBe(409);
      expect(made.json.error).toBe(
        `This client was deleted. Restore the client first to add a ${noun} for them.`,
      );
      expect(made.json.code).toBe("client_deleted");
      expect((await app.request("GET", `/api/${list}`)).json.data).toHaveLength(countBefore);

      // Moving another record onto the deleted client is refused too.
      const ok = await app.request("POST", `/api/${path}`, { ...body, clientSourceId: acme });
      expect(ok.status, JSON.stringify(ok.json)).toBe(201);
      const at = `/api/${path}/${ok.json.data.sourceId}`;
      const moved = await app.request("PUT", at, { clientSourceId: globex });
      expect(moved.status, JSON.stringify(moved.json)).toBe(409);
      expect(moved.json.error).toMatch(/deleted\. Restore the client first/);

      // The record already on the deleted client is left alone, and still takes edits that keep it.
      const keptAt = `/api/${path}/${kept.json.data.sourceId}`;
      const edit = await app.request("PUT", keptAt, { clientSourceId: globex, notes: "Updated" });
      expect(edit.status, JSON.stringify(edit.json)).toBe(200);
      expect(edit.json.data.clientSourceId).toBe(globex);

      // A client merged into another: choose the one that was kept.
      const merge = await app.request("POST", `/api/clients/${acme}/merge`, {
        duplicateSourceId: initech,
      });
      expect(merge.status, JSON.stringify(merge.json)).toBe(200);
      const merged = await app.request("POST", `/api/${path}`, {
        ...body,
        clientSourceId: initech,
      });
      expect(merged.status, JSON.stringify(merged.json)).toBe(409);
      expect(merged.json.error).toBe(
        `This client was merged into another client. Choose the client that was kept for this ${noun}.`,
      );
      expect(merged.json.code).toBe("client_merged");

      // Restored, the client takes new work again.
      const restored = await app.request("PUT", `/api/resources/clients/${globex}`, {
        visibilityState: 0,
      });
      expect(restored.status).toBe(200);
      const again = await app.request("POST", `/api/${path}`, { ...body, clientSourceId: globex });
      expect(again.status, JSON.stringify(again.json)).toBe(201);
    });
  }

  for (const [resource, body] of [
    ["invoices", { lines: LINES }],
    ["estimates", { lines: LINES }],
    ["creditNotes", { lines: LINES }],
    ["projects", { title: "Spring catalog" }],
  ] as const) {
    it(`copying ${resource} refuses the same clients as creating them`, async () => {
      const { app, acme, globex } = await setup();
      const path = `/api/resources/${resource}`;
      const create = () => app.request("POST", path, { ...body, clientSourceId: globex });
      const original = await create();
      expect(original.status).toBe(201);
      const copy = () =>
        app.request("POST", `${path}/${original.json.data.sourceId}/actions/duplicate`, {});
      await app.request("DELETE", `/api/resources/clients/${globex}`);
      for (const code of ["client_deleted", "client_merged"]) {
        // A record still pointing at the old id after a merge.
        if (code === "client_merged")
          app.sqlite
            .prepare(
              "UPDATE clients SET raw_json = json_set(raw_json, '$.merged_into', ?) WHERE source_id = ?",
            )
            .run(acme, globex);
        const made = await create();
        expect(made.status).toBe(409);
        const copied = await copy();
        expect(copied.status).toBe(409);
        expect(copied.json).toMatchObject({ code, error: made.json.error });
        expect((await app.request("GET", path)).json.data).toHaveLength(1);
      }
    });
  }

  it("replays copies and generated invoices even after the client is deleted", async () => {
    const { app, acme } = await setup();
    const client = `/api/resources/clients/${acme}`;
    const inv = await app.request("POST", "/api/resources/invoices", {
      clientSourceId: acme,
      lines: LINES,
    });
    const credit = await app.request("POST", "/api/resources/creditNotes", {
      clientSourceId: acme,
      lines: LINES,
    });
    const project = await app.request("POST", "/api/resources/projects", {
      clientSourceId: acme,
      title: "Catalog",
      projectType: "fixed_price",
      fixedPriceAmount: 100,
    });
    const entry = await app.request("POST", "/api/resources/timeEntries", {
      clientSourceId: acme,
      duration: 3600,
      startedAt: "2026-01-10T15:00:00Z",
      billable: true,
    });
    const invCopy = () =>
      app.request("POST", `/api/resources/invoices/${inv.json.data.sourceId}/actions/duplicate`, {
        clientRequestId: "invoice-copy",
      });
    const creditCopy = () =>
      app.request(
        "POST",
        `/api/resources/creditNotes/${credit.json.data.sourceId}/actions/duplicate`,
        { clientRequestId: "credit-copy" },
      );
    const projectGen = () =>
      app.request(
        "POST",
        `/api/resources/projects/${project.json.data.sourceId}/actions/generate_invoice`,
        { clientRequestId: "project-gen" },
      );
    const timeGen = () =>
      app.request(
        "POST",
        `/api/resources/timeEntries/${entry.json.data.sourceId}/actions/generate_invoice`,
        { rate: 90, clientRequestId: "time-gen" },
      );
    expect((await app.request("PUT", client, { visibilityState: 2 })).status).toBe(200);
    const firstInv = await invCopy();
    const firstCredit = await creditCopy();
    const firstProj = await projectGen();
    const firstTime = await timeGen();
    expect(firstInv.status).toBe(200);
    expect(firstCredit.status).toBe(200);
    expect(firstProj.status).toBe(200);
    expect(firstTime.status).toBe(200);

    expect((await app.request("DELETE", client)).status).toBe(200);
    expect((await invCopy()).json).toMatchObject({
      replayed: true,
      sourceId: firstInv.json.sourceId,
    });
    expect((await creditCopy()).json).toMatchObject({
      replayed: true,
      sourceId: firstCredit.json.sourceId,
    });
    expect((await projectGen()).json).toMatchObject({
      replayed: true,
      invoiceSourceId: firstProj.json.invoiceSourceId,
    });
    expect((await timeGen()).json).toMatchObject({
      replayed: true,
      invoiceSourceId: firstTime.json.invoiceSourceId,
    });
  });

  it("follows creating for clients FreshBooks had deleted (archived with deleted_in_freshbooks)", async () => {
    const { app, globex } = await setup();
    const inv = await app.request("POST", "/api/resources/invoices", {
      clientSourceId: globex,
      lines: LINES,
    });
    const est = await app.request("POST", "/api/resources/estimates", {
      clientSourceId: globex,
      lines: LINES,
    });
    const credit = await app.request("POST", "/api/resources/creditNotes", {
      clientSourceId: globex,
      lines: LINES,
    });
    const project = await app.request("POST", "/api/resources/projects", {
      clientSourceId: globex,
      title: "Catalog",
      projectType: "fixed_price",
      fixedPriceAmount: 100,
    });
    const entry = await app.request("POST", "/api/resources/timeEntries", {
      clientSourceId: globex,
      duration: 3600,
      startedAt: "2026-01-10T15:00:00Z",
      billable: true,
    });
    // Imported from FreshBooks as archived with deleted_in_freshbooks.
    app.sqlite
      .prepare(
        "UPDATE clients SET visibility_state = 2, raw_json = json_set(raw_json, '$.deleted_in_freshbooks', json('true')) WHERE source_id = ?",
      )
      .run(globex);

    // Invoices and estimates allow creating for FreshBooks-deleted clients, so their actions do too.
    expect(
      (
        await app.request("POST", "/api/resources/invoices", {
          clientSourceId: globex,
          lines: LINES,
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await app.request("POST", "/api/resources/estimates", {
          clientSourceId: globex,
          lines: LINES,
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await app.request(
          "POST",
          `/api/resources/invoices/${inv.json.data.sourceId}/actions/duplicate`,
          {},
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request(
          "POST",
          `/api/resources/estimates/${est.json.data.sourceId}/actions/duplicate`,
          {},
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request(
          "POST",
          `/api/resources/estimates/${est.json.data.sourceId}/actions/convert_to_invoice`,
          {},
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request(
          "POST",
          `/api/resources/projects/${project.json.data.sourceId}/actions/generate_invoice`,
          {},
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request(
          "POST",
          `/api/resources/timeEntries/${entry.json.data.sourceId}/actions/generate_invoice`,
          { rate: 90 },
        )
      ).status,
    ).toBe(200);

    // Credits and projects refuse creating for FreshBooks-deleted clients, so their actions refuse too.
    expect(
      (
        await app.request("POST", "/api/resources/creditNotes", {
          clientSourceId: globex,
          lines: LINES,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await app.request("POST", "/api/resources/projects", {
          clientSourceId: globex,
          title: "Next",
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await app.request(
          "POST",
          `/api/resources/creditNotes/${credit.json.data.sourceId}/actions/duplicate`,
          {},
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await app.request(
          "POST",
          `/api/resources/projects/${project.json.data.sourceId}/actions/duplicate`,
          {},
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await app.request(
          "POST",
          `/api/resources/estimates/${est.json.data.sourceId}/actions/convert_to_project`,
          {},
        )
      ).status,
    ).toBe(409);
  });

  for (const [resource, action, body, copyStatus] of [
    ["resources/clientContacts", "actions/duplicate", { firstName: "Vera" }, 200],
    ["agreements", "duplicate", { title: "Terms" }, 201],
  ] as const) {
    it(`${resource} ${action} allows a deleted client, matching create`, async () => {
      const { app, globex } = await setup();
      const path = `/api/${resource}`;
      const original = await app.request("POST", path, { ...body, clientSourceId: globex });
      expect(original.status).toBe(201);
      await app.request("DELETE", `/api/resources/clients/${globex}`);
      const created = await app.request("POST", path, { ...body, clientSourceId: globex });
      expect(created.status).toBe(201);
      const copied = await app.request(
        "POST",
        `${path}/${original.json.data.sourceId}/${action}`,
        {},
      );
      expect(copied.status, JSON.stringify(copied.json)).toBe(copyStatus);
    });
  }

  for (const [resource, action, body] of [
    ["resources/estimates", "actions/convert_to_invoice", { lines: LINES }],
    ["resources/estimates", "actions/convert_to_project", { lines: LINES }],
    [
      "resources/projects",
      "actions/generate_invoice",
      { title: "Catalog", projectType: "fixed_price", fixedPriceAmount: 100 },
    ],
    [
      "resources/timeEntries",
      "actions/generate_invoice",
      { duration: 3600, startedAt: "2026-01-10T15:00:00Z", billable: true },
    ],
  ] as const) {
    it(`${resource} ${action} refuses new work for a deleted client`, async () => {
      const { app, globex } = await setup();
      const path = `/api/${resource}`;
      const original = await app.request("POST", path, { ...body, clientSourceId: globex });
      expect(original.status).toBe(201);
      await app.request("DELETE", `/api/resources/clients/${globex}`);
      const made = await app.request(
        "POST",
        `${path}/${original.json.data.sourceId}/${action}`,
        resource === "resources/timeEntries" ? { rate: 90 } : {},
      );
      expect(made.status).toBe(409);
      expect(made.json.code).toBe("client_deleted");
      expect(made.json.error).toBe(
        action === "actions/convert_to_project"
          ? "This client was deleted. Restore the client first to add a project for them."
          : "This client was deleted. Restore the client to invoice them again.",
      );
    });
  }

  it("public estimate deposit checkout still converts an accepted estimate after the client is deleted", async () => {
    t = createTestApp({ stripeSecretKey: "sk_test_del", stripeWebhookSecret: "whsec_del" });
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    writeSettingsSection(t.db, "payments", { stripe: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ id: "cs_1", url: "https://checkout.stripe.com/c/cs_1" })),
    );
    const client = (
      await t.request("POST", "/api/resources/clients", {
        organization: "Globex Corp.",
        email: "ap@example.com",
      })
    ).json.data.sourceId as string;
    const est = await t.request("POST", "/api/resources/estimates", {
      clientSourceId: client,
      status: "sent",
      depositPercent: 50,
      lines: LINES,
    });
    expect(est.status).toBe(201);
    const token = getOrCreatePublicToken(t.sqlite, "estimate", est.json.data.sourceId);
    const doc = await t.request("GET", `/api/public/estimates/${token}`);
    expect(doc.status).toBe(200);
    await t.request("DELETE", `/api/resources/clients/${client}`);
    const accepted = await t.request("POST", `/api/public/estimates/${token}/accept`, {
      contentHash: doc.json.data.contentHash,
      signerName: "Sam Patel",
    });
    expect(accepted.status, JSON.stringify(accepted.json)).toBe(200);
    const checkout = await t.request("POST", `/api/public/estimates/${token}/checkout`, {
      pay: "deposit",
    });
    expect(checkout.status, JSON.stringify(checkout.json)).toBe(200);
    expect(checkout.json.url).toBe("https://checkout.stripe.com/c/cs_1");
  });

  it("only replaces a trip's expense for a deleted client if the trip kept that client", async () => {
    const { app, acme, globex } = await setup();
    const trip = { date: "2026-01-10", distance: 10, rateId: "US", clientSourceId: acme };
    const made = await app.request("POST", "/api/expenses/mileage", trip);
    expect(made.status).toBe(201);
    const path = `/api/expenses/mileage/${made.json.data.source_id}`;
    const expense = made.json.data.expense_source_id;
    for (const id of [acme, globex])
      expect((await app.request("DELETE", `/api/resources/clients/${id}`)).status).toBe(200);
    expect((await app.request("DELETE", `/api/expenses/${expense}`)).status).toBe(200);
    const moved = await app.request("PUT", path, { ...trip, clientSourceId: globex });
    expect(moved.status).toBe(409);
    const saved = await app.request("PUT", path, { ...trip, distance: 15 });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    expect(saved.json.data.client_source_id).toBe(acme);
    expect(saved.json.data.expense_source_id).not.toBe(expense);
    expect((await app.request("GET", "/api/resources/expenses")).json.data).toMatchObject([
      { sourceId: saved.json.data.expense_source_id, clientSourceId: acme },
    ]);

    // Omitting clientSourceId clears the client rather than keeping the deleted one.
    expect(
      (await app.request("DELETE", `/api/expenses/${saved.json.data.expense_source_id}`)).status,
    ).toBe(200);
    const cleared = await app.request("PUT", path, {
      date: "2026-01-10",
      distance: 12,
      rateId: "US",
    });
    expect(cleared.status, JSON.stringify(cleared.json)).toBe(200);
    expect(cleared.json.data.client_source_id).toBeNull();

    // Both empty (omitted or blank) still saves when the expense was deleted, while assigning a deleted client refuses.
    expect(
      (await app.request("DELETE", `/api/expenses/${cleared.json.data.expense_source_id}`)).status,
    ).toBe(200);
    const assigned = await app.request("PUT", path, {
      date: "2026-01-10",
      distance: 14,
      rateId: "US",
      clientSourceId: globex,
    });
    expect(assigned.status).toBe(409);
    const bothEmpty = await app.request("PUT", path, {
      date: "2026-01-10",
      distance: 14,
      rateId: "US",
    });
    expect(bothEmpty.status, JSON.stringify(bothEmpty.json)).toBe(200);
    expect(bothEmpty.json.data.client_source_id).toBeNull();
  });

  it("refuses a new invoice for a merged client with the merge message", async () => {
    const { app, acme, initech } = await setup();
    await app.request("POST", `/api/clients/${acme}/merge`, { duplicateSourceId: initech });
    const res = await app.request("POST", "/api/resources/invoices", {
      clientSourceId: initech,
      lines: LINES,
    });
    expect(res.status).toBe(409);
    expect(res.json.error).toMatch(/merged into another client\. Choose the client that was kept/);
  });

  it("a timer or recurring expense can't start on a deleted client", async () => {
    const { app, globex } = await setup();
    await app.request("DELETE", `/api/resources/clients/${globex}`);
    const timer = await app.request("PUT", "/api/timer", {
      running: true,
      elapsedSec: 0,
      startedAtMs: Date.now(),
      clientSourceId: globex,
    });
    expect(timer.status, JSON.stringify(timer.json)).toBe(409);
    const recurring = await app.request("POST", "/api/expenses/recurring", {
      frequency: "m",
      nextDate: "2099-01-10",
      template: { vendor: "North Supply", amount: "50", clientSourceId: globex },
    });
    expect(recurring.status, JSON.stringify(recurring.json)).toBe(409);
    expect(recurring.json.error).toMatch(/deleted\. Restore the client first/);
  });

  it("Copy Previous Week leaves out time for a deleted client", async () => {
    const { app, acme, globex } = await setup();
    for (const clientSourceId of [acme, globex])
      await app.request("POST", "/api/resources/timeEntries", {
        clientSourceId,
        duration: 3600,
        startedAt: "2026-11-30T15:00:00Z",
      });
    await app.request("DELETE", `/api/resources/clients/${globex}`);
    const copy = await app.request(
      "POST",
      "/api/resources/timeEntries/all/actions/copy_previous_week",
      { weekStart: "2026-12-06" },
    );
    expect(copy.status, JSON.stringify(copy.json)).toBeLessThan(300);
    expect(copy.json.copied ?? copy.json.data?.copied).toBe(1);
  });

  it("a deleted client's retainer reads as stopped", async () => {
    const { app, acme, globex } = await setup();
    for (const clientSourceId of [acme, globex])
      await app.request("POST", "/api/resources/retainers", {
        title: "Care",
        startDate: "2026-01-01",
        amount: "200",
        clientSourceId,
      });
    await app.request("DELETE", `/api/resources/clients/${globex}`);
    const rows = (await app.request("GET", "/api/resources/retainers")).json.data as Array<{
      sourceId: string;
      clientSourceId: string;
      billingStopped: boolean;
      stoppedReason: string | null;
    }>;
    const of = (id: string) => rows.find((r) => r.clientSourceId === id)!;
    expect(of(acme)).toMatchObject({ billingStopped: false, stoppedReason: null });
    expect(of(globex)).toMatchObject({
      billingStopped: true,
      stoppedReason: "Stopped: the client was deleted",
    });
    const one = await app.request("GET", `/api/resources/retainers/${of(globex).sourceId}`);
    expect(one.json.data.stoppedReason).toBe("Stopped: the client was deleted");
    const report = await app.request("GET", "/api/reports/retainer-summary");
    const row = report.json.rows.find(
      (r: { href: string }) => r.href === `/retainers?usage=${of(globex).sourceId}`,
    );
    expect(row.cells.slice(2, 6)).toEqual(["Stopped", "—", 200, 0]);
    expect(report.json.rows.at(-1).cells[5]).toBe(2400);
  });
});
