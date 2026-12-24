/**
 * Client Access (Team → member → Client Access), as in FreshBooks: owners and admins pick which
 * clients each team member can see, "All Clients Visible" (optionally except some) or "Only
 * Specific Clients Visible". https://support.freshbooks.com/hc/en-us/articles/115002261367
 *
 * Records of a hidden client answer 404 over REST, document and attachment routes, MCP, reports
 * and the dashboard; webhooks set up by such a member don't send them; and nothing can be created
 * for, or moved to, a hidden client.
 */
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { readSettings } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { deliverWebhooks, queueWebhookEvents } from "../webhooks/webhooks";
import { opCaller } from "./domain-test-helpers";

type App = ReturnType<typeof createTestApp>;
let t: App;
let owner: string;
const cookies: Record<"admin" | "manager" | "employee", string> = {
  admin: "",
  manager: "",
  employee: "",
};
const teamIds: Record<string, string> = {};

let acme: string;
let globex: string;
let initech: string;
let acmeInvoice: string;
let globexInvoice: string;
let globexEstimate: string;
let globexProject: string;
let globexExpense: string;

function as(who: "owner" | keyof typeof cookies) {
  t.setCookie(who === "owner" ? owner : cookies[who]);
  return t;
}

async function invite(role: string, email: string) {
  t.setCookie(owner);
  const res = await t.request("POST", "/api/team-members", {
    firstName: "Casey",
    lastName: role,
    email,
    role,
  });
  expect(res.status).toBe(201);
  teamIds[role] = res.json.data.sourceId;
  const token = new URL(res.json.inviteUrl).searchParams.get("reset");
  t.setCookie("");
  expect(
    (
      await t.request("POST", "/api/auth/reset-password", {
        token,
        password: `pw-${crypto.randomUUID()}`,
      })
    ).status,
  ).toBe(200);
  return t.getCookie();
}

async function mcp(who: "admin", name: string, args: Record<string, unknown>) {
  const res = await as(who).request(
    "POST",
    "/api/mcp",
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    { Accept: "application/json, text/event-stream" },
  );
  const result = res.json.result as { isError?: boolean; content: Array<{ text: string }> };
  return { isError: Boolean(result.isError), text: result.content.map((c) => c.text).join("") };
}

const ids = (rows: Array<{ sourceId: string }>) => rows.map((r) => r.sourceId);

beforeAll(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  owner = t.getCookie();

  const client = async (organization: string) =>
    (await t.request("POST", "/api/resources/clients", { organization })).json.data
      .sourceId as string;
  acme = await client("Acme Inc.");
  globex = await client("Globex Ltd.");
  initech = await client("Initech Corp.");

  const invoice = async (clientSourceId: string, unitCost: number) => {
    const res = await t.request("POST", "/api/resources/invoices", {
      clientSourceId,
      lines: [{ name: "Design", qty: 1, unitCost }],
    });
    expect(res.status).toBe(201);
    const id = res.json.data.sourceId as string;
    expect(
      (await t.request("POST", `/api/resources/invoices/${id}/actions/mark_sent`, {})).status,
    ).toBe(200);
    return id;
  };
  acmeInvoice = await invoice(acme, 100);
  globexInvoice = await invoice(globex, 900);
  globexEstimate = (
    await t.request("POST", "/api/resources/estimates", {
      clientSourceId: globex,
      lines: [{ name: "Plan", qty: 1, unitCost: 50 }],
    })
  ).json.data.sourceId;
  globexProject = (
    await t.request("POST", "/api/resources/projects", {
      title: "Globex Rebrand",
      clientSourceId: globex,
    })
  ).json.data.sourceId;
  globexExpense = (
    await t.request("POST", "/api/resources/expenses", {
      vendor: "Globex Travel",
      amount: 40,
      clientSourceId: globex,
    })
  ).json.data.sourceId;
  expect([globexEstimate, globexProject, globexExpense].every(Boolean)).toBe(true);
  expect(
    (
      await t.request("POST", "/api/resources/payments", {
        invoiceSourceId: globexInvoice,
        amount: 100,
      })
    ).status,
  ).toBe(201);

  cookies.admin = await invite("admin", "admin@example.com");
  cookies.manager = await invite("manager", "manager@example.com");
  cookies.employee = await invite("employee", "employee@example.com");

  // Admin: only Acme. Manager: everyone but Globex. Employee: Initech picked for them.
  t.setCookie(owner);
  for (const [role, clientAccess] of [
    ["admin", { mode: "specific", clientIds: [acme] }],
    ["manager", { mode: "all", clientIds: [globex] }],
    ["employee", { mode: "specific", clientIds: [initech] }],
  ] as const) {
    const res = await t.request("PUT", `/api/team-members/${teamIds[role]}`, { clientAccess });
    expect(res.status).toBe(200);
    expect(res.json.data.clientAccess).toEqual(clientAccess);
  }
});

describe("setting Client Access", () => {
  it("is stored on the member and defaults to every client", async () => {
    const list = (await as("owner").request("GET", "/api/team-members")).json.data as Array<{
      role: string;
      clientAccess: unknown;
    }>;
    expect(list.find((m) => m.role === "owner")?.clientAccess).toEqual({
      mode: "all",
      clientIds: [],
    });
    expect(list.find((m) => m.role === "admin")?.clientAccess).toEqual({
      mode: "specific",
      clientIds: [acme],
    });
  });

  it("members can't change their own, and restricted members can't change anyone's", async () => {
    const self = await as("manager").request("PUT", `/api/team-members/${teamIds.manager}`, {
      clientAccess: { mode: "all", clientIds: [] },
    });
    expect(self.status).toBe(403);
    const other = await as("admin").request("PUT", `/api/team-members/${teamIds.employee}`, {
      clientAccess: { mode: "all", clientIds: [] },
    });
    expect(other.status).toBe(403);
  });
});

describe("REST", () => {
  it("lists only visible clients, and hidden ones answer 404", async () => {
    const admin = (await as("admin").request("GET", "/api/resources/clients")).json.data;
    expect(ids(admin)).toEqual([acme]);
    expect((await as("admin").request("GET", `/api/resources/clients/${globex}`)).status).toBe(404);
    const manager = ids((await as("manager").request("GET", "/api/resources/clients")).json.data);
    expect(manager).toContain(acme);
    expect(manager).toContain(initech);
    expect(manager).not.toContain(globex);
  });

  it("hides a hidden client's invoices, estimates, payments, projects and expenses", async () => {
    const invoices = ids((await as("admin").request("GET", "/api/resources/invoices")).json.data);
    expect(invoices).toEqual([acmeInvoice]);
    expect(
      (await as("admin").request("GET", `/api/resources/invoices/${globexInvoice}`)).status,
    ).toBe(404);
    expect(
      (await as("manager").request("GET", `/api/resources/estimates/${globexEstimate}`)).status,
    ).toBe(404);
    const lines = (await as("admin").request("GET", "/api/resources/invoiceLines")).json
      .data as Array<{ invoiceSourceId: string }>;
    expect(lines.every((l) => l.invoiceSourceId === acmeInvoice)).toBe(true);
    const payments = (await as("admin").request("GET", "/api/resources/payments")).json
      .data as Array<{ invoiceSourceId: string }>;
    expect(payments.some((p) => p.invoiceSourceId === globexInvoice)).toBe(false);
    expect(
      ids((await as("manager").request("GET", "/api/resources/projects")).json.data),
    ).not.toContain(globexProject);
    const expenses = (await as("admin").request("GET", "/api/expenses")).json.data as Array<{
      source_id: string;
    }>;
    expect(expenses.map((e) => e.source_id)).not.toContain(globexExpense);
    expect((await as("admin").request("GET", `/api/expenses/${globexExpense}`)).status).toBe(404);
  });

  it("refuses cross-client changes", async () => {
    // Changing, deleting or acting on a hidden client's invoice.
    expect(
      (
        await as("admin").request("PUT", `/api/resources/invoices/${globexInvoice}`, {
          notes: "x",
        })
      ).status,
    ).toBe(404);
    expect(
      (await as("admin").request("DELETE", `/api/resources/invoices/${globexInvoice}`)).status,
    ).toBe(404);
    expect(
      (
        await as("admin").request(
          "POST",
          `/api/resources/invoices/${globexInvoice}/actions/mark_sent`,
          {},
        )
      ).status,
    ).toBe(404);
    // Creating records for a hidden client, or under its invoice.
    expect(
      (
        await as("admin").request("POST", "/api/resources/invoices", {
          clientSourceId: globex,
          lines: [{ name: "Sneaky", qty: 1, unitCost: 1 }],
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await as("admin").request("POST", "/api/resources/payments", {
          invoiceSourceId: globexInvoice,
          amount: 1,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await as("admin").request("POST", "/api/expenses", {
          vendor: "Sneaky",
          amount: 1,
          clientSourceId: globex,
        })
      ).status,
    ).toBe(404);
    // Moving a visible invoice to a hidden client.
    expect(
      (
        await as("admin").request("PUT", `/api/resources/invoices/${acmeInvoice}`, {
          clientSourceId: globex,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await as("admin").request("POST", "/api/resources/timeEntries", {
          duration: 60,
          projectSourceId: globexProject,
        })
      ).status,
    ).toBe(404);
    // Moving a visible time entry to a hidden client's project says the project wasn't found,
    // not plain "Not found" (which the timer treats as the entry itself being deleted).
    const acmeTime = await as("admin").request("POST", "/api/resources/timeEntries", {
      clientSourceId: acme,
      duration: 60,
    });
    const hiddenProjectMove = await as("admin").request(
      "PUT",
      `/api/resources/timeEntries/${acmeTime.json.data.sourceId}`,
      { duration: 120, projectSourceId: globexProject },
    );
    expect(hiddenProjectMove.status).toBe(404);
    expect(hiddenProjectMove.json.error).toBe("Project not found");
    // Invoicing a visible project with a hidden client's time picked by id (an id no project has).
    const hiddenTime = await as("owner").request("POST", "/api/resources/timeEntries", {
      clientSourceId: globex,
      duration: 3600,
    });
    t.sqlite
      .prepare("UPDATE time_entries SET source_id = 'te-globex' WHERE source_id = ?")
      .run(hiddenTime.json.data.sourceId);
    const acmeProject = await as("owner").request("POST", "/api/resources/projects", {
      title: "Acme Site",
      clientSourceId: acme,
    });
    expect(
      (
        await as("admin").request(
          "POST",
          `/api/resources/projects/${acmeProject.json.data.sourceId}/actions/generate_invoice`,
          { timeEntryIds: ["te-globex"], rate: 100, preview: true },
        )
      ).status,
    ).toBe(404);
    // A project with no client yet, invoiced to a hidden one.
    const open = await as("owner").request("POST", "/api/resources/projects", { title: "Later" });
    const openTime = await as("owner").request("POST", "/api/resources/timeEntries", {
      projectSourceId: open.json.data.sourceId,
      duration: 3600,
    });
    expect(
      (
        await as("admin").request(
          "POST",
          `/api/resources/projects/${open.json.data.sourceId}/actions/generate_invoice`,
          {
            clientSourceId: globex,
            timeEntryIds: [openTime.json.data.sourceId],
            rate: 100,
            preview: true,
          },
        )
      ).status,
    ).toBe(404);
  });

  it("checks a client id with spaces around it as the client it names", async () => {
    await as("owner").request("POST", "/api/resources/timeEntries", {
      clientSourceId: globex,
      duration: 3600,
    });
    // The manager sees every client but Globex: a padded id isn't on that list either.
    const clientSourceId = ` ${globex} `;
    expect(
      (
        await as("manager").request(
          "POST",
          "/api/resources/timeEntries/all/actions/generate_invoice",
          { clientSourceId, rate: 100, preview: true },
        )
      ).status,
    ).toBe(404);
    for (const [resource, body] of [
      ["invoices", { lines: [{ name: "Work", qty: 1, unitCost: 1 }] }],
      ["expenses", { vendor: "Vendor", amount: 1 }],
      ["projects", { title: "Project" }],
      ["estimates", { lines: [{ name: "Work", qty: 1, unitCost: 1 }] }],
    ] as const) {
      const res = await as("manager").request("POST", `/api/resources/${resource}`, {
        ...body,
        clientSourceId,
      });
      expect(res.status, resource).toBe(404);
    }
  });

  it("checks the fields a write takes from a wrapper object", async () => {
    // The manager sees every client but Globex.
    const lines = [{ name: "Work", qty: 1, unitCost: 1 }];
    const invoicesBefore = (await as("owner").request("GET", "/api/resources/invoices")).json.data
      .length;
    for (const [method, path, wrapper, fields] of [
      ["POST", "invoices", "invoice", { clientSourceId: globex, lines }],
      ["POST", "estimates", "estimate", { clientSourceId: globex, lines }],
      ["POST", "expenses", "expense", { clientSourceId: globex, vendor: "Vendor", amount: 1 }],
      ["POST", "payments", "payment", { invoiceSourceId: globexInvoice, amount: 1 }],
      ["POST", "clientContacts", "client", { clientSourceId: globex, email: "a@example.com" }],
      ["PUT", `invoices/${acmeInvoice}`, "invoice", { clientSourceId: globex }],
      ["POST", "invoices", "client", { clientSourceId: globex, lines, invoice: { notes: "x" } }],
    ] as const) {
      const res = await as("manager").request(method, `/api/resources/${path}`, {
        [wrapper]: fields,
      });
      expect(res.status, `${path} in ${wrapper}`).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(res.json), `${path} in ${wrapper}`).not.toContain("Globex");
    }
    const after = await as("owner").request("GET", "/api/resources/invoices");
    expect(after.json.data).toHaveLength(invoicesBefore);
    const moved = await as("owner").request("GET", `/api/resources/invoices/${acmeInvoice}`);
    expect(moved.json.data.clientSourceId).toBe(acme);
    // A wrapper in a wrapper isn't read, by the check or the write.
    const nested = await as("manager").request("POST", "/api/resources/invoices", {
      client: { invoice: { clientSourceId: globex, lines } },
    });
    expect(nested.json.data?.clientSourceId ?? null).toBeNull();
    // One the member may write still works wrapped.
    const own = await as("manager").request("POST", "/api/resources/expenses", {
      expense: { clientSourceId: acme, vendor: "Wrapped", amount: 1 },
    });
    expect(own.status).toBe(201);
    expect(own.json.data).toMatchObject({ clientSourceId: acme, vendor: "Wrapped" });
  });

  it("checks a new contact's client under the key the FreshBooks API uses", async () => {
    const contact = (userid: string) =>
      as("manager").request("POST", "/api/resources/clientContacts", {
        userid,
        firstName: "Sam",
        email: "sam@example.com",
      });
    expect((await contact(globex)).status).toBe(404);
    expect((await contact(acme)).status).toBe(201);
  });

  it("no credit note from a hidden client's invoice", async () => {
    const credit = (fromInvoiceSourceId: string) =>
      as("manager").request("POST", "/api/resources/creditNotes", { fromInvoiceSourceId });
    const hidden = await credit(globexInvoice);
    expect(hidden.status).toBe(404);
    expect(JSON.stringify(hidden.json)).not.toContain("Design");
    expect((await credit(acmeInvoice)).status).toBe(201);
  });

  it("checks a recurring template's lines however they are sent", async () => {
    const template = (line: Record<string, unknown>, key: string, asText = false) =>
      as("manager").request("POST", "/api/resources/recurringProfiles", {
        clientSourceId: acme,
        frequency: "m",
        nextDate: "2031-01-01",
        [key]: asText ? JSON.stringify([line]) : [line],
      });
    const work = { name: "Work", qty: 1, unitCost: 1 };
    const hidden = { ...work, projectSourceId: globexProject };
    for (const [key, asText] of [
      ["lines", false],
      ["linesJson", false],
      ["linesJson", true],
      ["lines_json", false],
    ] as const)
      expect((await template(hidden, key, asText)).status, `${key} ${asText}`).toBe(404);
    expect((await template(work, "linesJson", true)).status).toBe(201);
  });

  it("an employee's wrapped time entry is their own, on a client they work with", async () => {
    const ownerId = (await as("owner").request("GET", "/api/auth/session")).json.user.sourceId;
    const log = (fields: Record<string, unknown>) =>
      as("employee").request("POST", "/api/resources/timeEntries", {
        client: { duration: 60, ...fields },
      });
    expect((await log({ identitySourceId: ownerId })).status).toBe(403);
    expect((await log({ clientSourceId: globex })).status).toBe(404);
    expect((await as("employee").request("GET", `/api/resources/clients/${globex}`)).status).toBe(
      404,
    );
  });

  it("no credits, refunds or client emails for a hidden client", async () => {
    const outbox = () =>
      (t.sqlite.prepare("SELECT COUNT(*) AS n FROM notification_emails").get() as { n: number }).n;
    const before = outbox();
    expect(
      (
        await as("admin").request("POST", "/api/resources/creditNotes", {
          clientSourceId: globex,
          amount: 25,
          sendClientNotification: true,
        })
      ).status,
    ).toBe(404);
    const credit = await as("owner").request("POST", "/api/resources/creditNotes", {
      clientSourceId: globex,
      amount: 25,
    });
    expect(credit.status).toBe(201);
    const creditId = credit.json.data.sourceId as string;
    expect(
      (await as("admin").request("GET", `/api/resources/creditNotes/${creditId}`)).status,
    ).toBe(404);
    expect(
      (
        await as("admin").request(
          "POST",
          `/api/resources/creditNotes/${creditId}/actions/refund_credit`,
          { amount: 5, sendClientNotification: true },
        )
      ).status,
    ).toBe(404);
    expect(outbox()).toBe(before);
    // A blank clientSourceId: the statement's own client is the one checked.
    expect(
      (
        await as("admin").request("POST", "/api/emails/send", {
          toEmail: "client@example.com",
          subject: "Statement",
          entityType: "statement",
          clientSourceId: "",
          entitySourceId: globex,
        })
      ).status,
    ).toBe(404);
    // An id with spaces around it, which sendEmail trims.
    expect(
      (
        await as("admin").request("POST", "/api/emails/send", {
          toEmail: "client@example.com",
          entityType: "invoice",
          entitySourceId: ` ${globexInvoice} `,
        })
      ).status,
    ).toBe(404);
  });

  it("hides documents, share links, attachments and statements", async () => {
    for (const path of [
      `/api/invoices/${globexInvoice}/pdf`,
      `/api/estimates/${globexEstimate}/pdf`,
      `/api/invoices/${globexInvoice}/attachments`,
      `/api/clients/${globex}/statement`,
      // The Currency filter (#968) can't probe a hidden client's currencies: hidden first.
      `/api/clients/${globex}/statement?format=json&currency=USD`,
      `/api/clients/${globex}/statement?format=json&currency=JPY`,
      `/api/invoices/${globexInvoice}/share-link`,
      `/api/invoices/${globexInvoice}/charge`,
      `/api/invoices/${globexInvoice}/autopay`,
    ]) {
      expect((await as("admin").request("GET", path)).status, path).toBe(404);
    }
    expect((await as("admin").request("GET", `/api/invoices/${acmeInvoice}/pdf`)).status).toBe(200);
    // A hidden client's project files, opened through /api/files.
    const file = await opCaller(as("owner"))("POST", "/api/files/upload", "files.upload", {
      filename: "brief.png",
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]),
      entityType: "project",
      entitySourceId: globexProject,
      relation: "attachment",
    });
    expect(file.status).toBe(201);
    const fileId = encodeURIComponent(file.json.data.sourceId as string);
    expect((await as("admin").request("GET", `/api/files/${fileId}/content`)).status).toBe(404);
  });

  it("an employee sees the clients picked for them, read-only", async () => {
    const list = ids((await as("employee").request("GET", "/api/resources/clients")).json.data);
    expect(list).toContain(initech);
    expect(list).not.toContain(globex);
    expect(
      (
        await as("employee").request("PUT", `/api/resources/clients/${initech}`, {
          organization: "Renamed",
        })
      ).status,
    ).toBe(403);
  });

  it("a member who sees specific clients keeps the clients they add", async () => {
    const created = await as("admin").request("POST", "/api/resources/clients", {
      organization: "Umbrella Co.",
    });
    expect(created.status).toBe(201);
    const id = created.json.data.sourceId as string;
    expect((await as("admin").request("GET", `/api/resources/clients/${id}`)).status).toBe(200);
  });
});

describe("reports and dashboard", () => {
  it("client reports count only visible clients; whole-business reports are refused", async () => {
    const owner = await as("owner").request("GET", "/api/reports/revenue-by-client");
    const ownerLabels = (owner.json.rows as Array<{ label: string }>).map((r) => r.label);
    expect(ownerLabels).toContain("Globex Ltd.");
    const res = await as("admin").request("GET", "/api/reports/revenue-by-client");
    expect(res.status).toBe(200);
    const labels = (res.json.rows as Array<{ label: string }>).map((r) => r.label);
    expect(labels).toContain("Acme Inc.");
    expect(labels).not.toContain("Globex Ltd.");
    const details = await as("admin").request("GET", "/api/reports/invoice-details");
    expect(JSON.stringify(details.json)).not.toContain("Globex");
    expect((await as("admin").request("GET", "/api/reports/profit-loss")).status).toBe(403);
    expect((await as("admin").request("GET", "/api/reports/general-ledger")).status).toBe(403);
  });

  it("the records behind the whole-business reports are refused too", async () => {
    // A journal line imported from FreshBooks, on Globex's invoice.
    t.sqlite
      .prepare(
        `INSERT INTO journal_entry_details (source_id, name, description, client_source_id, invoice_source_id, raw_json)
         VALUES ('jed-globex', 'Globex Ltd.', 'Invoice payment', ?, ?, '{}')`,
      )
      .run(globex, globexInvoice);
    const owner = await as("owner").request("GET", "/api/resources/journalEntryDetails");
    expect(owner.status).toBe(200);
    expect(JSON.stringify(owner.json)).toContain(globex);
    for (const resource of ["journalEntryDetails", "manualJournalEntries", "auditLogs"]) {
      const res = await as("admin").request("GET", `/api/resources/${resource}`);
      expect(res.status).toBe(403);
      expect(JSON.stringify(res.json)).not.toContain(globex);
    }
  });

  it("AI review of every expense is refused (it includes hidden clients' expenses)", async () => {
    expect((await as("admin").request("GET", "/api/expenses/ai/suggestions")).status).toBe(403);
    expect((await as("owner").request("GET", "/api/expenses/ai/suggestions")).status).toBe(200);
  });

  it("the dashboard counts only visible clients' invoices", async () => {
    const all = (await as("owner").request("GET", "/api/dashboard")).json;
    const admin = (await as("admin").request("GET", "/api/dashboard")).json;
    const currency = all.currency as string;
    expect(all.byCurrency[currency].invoicedTotal).toBe(1000);
    expect(admin.byCurrency[currency].invoicedTotal).toBe(100);
  });
});

describe("MCP", () => {
  it("uses the same rules", async () => {
    const list = await mcp("admin", "list_invoices", {});
    expect(list.isError).toBe(false);
    expect(list.text).not.toContain(`"sourceId": "${globexInvoice}"`);
    const clients = await mcp("admin", "list_clients", {});
    expect(clients.text).toContain("Acme Inc.");
    expect(clients.text).not.toContain("Globex Ltd.");
    const get = await mcp("admin", "get_invoice", { sourceId: globexInvoice });
    expect(get.isError).toBe(true);
    const create = await mcp("admin", "create_invoice", {
      body: { clientSourceId: globex, lines: [{ name: "Sneaky", qty: 1, unitCost: 1 }] },
    });
    expect(create.isError).toBe(true);
  });
});

describe("webhooks", () => {
  it("don't send a hidden client's records to a webhook its member set up", async () => {
    const hook = await as("admin").request("POST", "/api/integrations/webhooks", {
      url: "https://hooks.example.com/freshbos",
      events: ["invoice.create"],
    });
    expect(hook.status).toBe(201);
    const before = t.sqlite.prepare("SELECT COUNT(*) AS n FROM webhook_deliveries").get() as {
      n: number;
    };
    as("owner");
    const hidden = await t.request("POST", "/api/resources/invoices", {
      clientSourceId: globex,
      lines: [{ name: "Hidden", qty: 1, unitCost: 5 }],
    });
    expect(hidden.status).toBe(201);
    const mid = t.sqlite.prepare("SELECT COUNT(*) AS n FROM webhook_deliveries").get() as {
      n: number;
    };
    expect(mid.n).toBe(before.n);
    const shown = await t.request("POST", "/api/resources/invoices", {
      clientSourceId: acme,
      lines: [{ name: "Shown", qty: 1, unitCost: 5 }],
    });
    expect(shown.status).toBe(201);
    const after = t.sqlite.prepare("SELECT COUNT(*) AS n FROM webhook_deliveries").get() as {
      n: number;
    };
    expect(after.n).toBe(before.n + 1);
  });

  /** The owner's webhook, with an event for a Globex invoice, a Globex agreement and an Acme invoice. */
  async function ownersWebhook() {
    as("owner");
    const hook = await t.request("POST", "/api/integrations/webhooks", {
      url: "https://hooks.example.com/owner",
      events: ["invoice.create", "agreement.signed"],
    });
    expect(hook.status).toBe(201);
    const invoice = async (clientSourceId: string, notes: string) => {
      const res = await t.request("POST", "/api/resources/invoices", {
        clientSourceId,
        notes,
        lines: [{ name: "Advice", qty: 1, unitCost: 5 }],
      });
      expect(res.status).toBe(201);
      return res.json.data.sourceId as string;
    };
    const hidden = await invoice(globex, "Globex merger work");
    const agreement = await t.request("POST", "/api/agreements", {
      title: "Globex merger agreement",
      bodyHtml: "<p>Advice.</p>",
      clientSourceId: globex,
      signers: [{ name: "Sam Client", email: "sam@example.com" }],
    });
    expect(agreement.status, JSON.stringify(agreement.json)).toBe(201);
    queueWebhookEvents({ db: t.db, sqlite: t.sqlite }, "agreements.signed", {
      sourceId: agreement.json.data.sourceId,
    });
    const shown = await invoice(acme, "Acme work");
    return {
      id: hook.json.data.id as string,
      hidden: [hidden, agreement.json.data.sourceId as string],
      shown,
    };
  }

  it("the log and Redeliver leave out a hidden client's records", async () => {
    const hook = await ownersWebhook();
    t.sqlite.prepare("UPDATE webhook_deliveries SET status = 'succeeded'").run();
    const log = async (who: "owner" | "admin") =>
      (await as(who).request("GET", `/api/integrations/webhooks/${hook.id}/deliveries`)).json
        .data as Array<{ id: string; objectId: string }>;
    const all = await log("owner");
    expect(all.map((d) => d.objectId).sort()).toEqual([...hook.hidden, hook.shown].sort());
    const visible = await log("admin");
    expect(visible.map((d) => d.objectId)).toEqual([hook.shown]);
    expect(JSON.stringify(visible)).not.toContain("Globex");

    const redeliver = async (who: "owner" | "admin", id: string) =>
      (await as(who).request("POST", `/api/integrations/webhook-deliveries/${id}/redeliver`, {}))
        .status;
    for (const d of all)
      expect(await redeliver("admin", d.id)).toBe(d.objectId === hook.shown ? 201 : 404);
    for (const d of all) expect(await redeliver("owner", d.id)).toBe(201);
  });

  it("an event still waiting is checked again when someone else saves the webhook", async () => {
    const hook = await ownersWebhook();
    const moved = await as("admin").request("PUT", `/api/integrations/webhooks/${hook.id}`, {
      url: "https://hooks.example.net/admins-own",
    });
    expect(moved.status).toBe(200);
    const sent: string[] = [];
    await deliverWebhooks(
      { db: t.db, sqlite: t.sqlite },
      {
        fetch: async (url, init) => {
          if (url === "https://hooks.example.net/admins-own") sent.push(String(init?.body));
          return new Response("ok");
        },
        resolve: async () => ["93.184.215.14"],
      },
    );
    expect(sent.map((body) => JSON.parse(body).object_id)).toEqual([hook.shown]);
    const states = t.sqlite
      .prepare("SELECT status FROM webhook_deliveries WHERE webhook_source_id = ? ORDER BY id")
      .all(hook.id) as Array<{ status: string }>;
    expect(states.map((s) => s.status)).toEqual(["failed", "failed", "succeeded"]);
  });
});

describe("project team", () => {
  it("a member limited to some clients can't put anyone on a hidden client's project", async () => {
    const acmeProject = (
      await as("owner").request("POST", "/api/resources/projects", {
        title: "Acme Website",
        clientSourceId: acme,
      })
    ).json.data.sourceId as string;
    const assign = (who: "owner" | "admin", assignedProjectIds: string[]) =>
      as(who).request("PUT", `/api/team-members/${teamIds.employee}`, { assignedProjectIds });

    expect((await assign("admin", [globexProject])).status).toBe(403);
    expect((await assign("admin", ["no-such-project"])).status).toBe(403);
    expect((await assign("admin", [acmeProject])).status).toBe(200);
    const invited = await as("admin").request("POST", "/api/team-members", {
      firstName: "Casey",
      lastName: "Second",
      email: "second@example.com",
      role: "employee",
      assignedProjectIds: [globexProject],
    });
    expect(invited.status).toBe(403);

    // A project the owner put them on stays when the admin saves the member.
    expect((await assign("owner", [acmeProject, globexProject])).status).toBe(200);
    const kept = await assign("admin", [globexProject]);
    expect(kept.status).toBe(200);
    expect(kept.json.data.assignedProjectIds).toEqual([globexProject]);
  });
});

describe("the AI provider", () => {
  it("only someone who sees every expense picks where expenses are sent", async () => {
    const made = await as("owner").request("POST", "/api/team-members", {
      firstName: "Casey",
      lastName: "Noexpenses",
      email: "no-expenses@example.com",
      role: "admin",
      permissions: { modules: { expenses: false } },
    });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    t.setCookie("");
    const token = new URL(made.json.inviteUrl).searchParams.get("reset");
    await t.request("POST", "/api/auth/reset-password", { token, password: "a-long-password-1" });
    const noExpenses = t.getCookie();
    expect((await t.request("GET", "/api/resources/expenses")).status).toBe(403);

    const madeNoBanking = await as("owner").request("POST", "/api/team-members", {
      firstName: "Casey",
      lastName: "Nobanking",
      email: "no-banking@example.com",
      role: "admin",
      permissions: { modules: { banking: false } },
    });
    expect(madeNoBanking.status, JSON.stringify(madeNoBanking.json)).toBe(201);
    t.setCookie("");
    const tokenNoBanking = new URL(madeNoBanking.json.inviteUrl).searchParams.get("reset");
    await t.request("POST", "/api/auth/reset-password", {
      token: tokenNoBanking,
      password: "a-long-password-1",
    });
    const noBanking = t.getCookie();

    const save = (cookie: string, body: Record<string, unknown>) => {
      t.setCookie(cookie);
      return t.request("PUT", "/api/settings/ai", body);
    };
    const ai = () => readSettings(t.db).ai as Record<string, unknown>;
    for (const cookie of [noExpenses, noBanking, cookies.admin]) {
      const res = await save(cookie, { provider: "openai", apiKey: "sk-admins-own" });
      expect(res.status).toBe(403);
    }
    expect(ai()).toMatchObject({ provider: "", apiKey: "" });

    expect((await save(owner, { provider: "openai", apiKey: "sk-owners" })).status).toBe(200);
    for (const cookie of [noExpenses, noBanking, cookies.admin]) {
      expect((await save(cookie, { apiKey: "sk-admins-own" })).status).toBe(403);
      expect((await save(cookie, { apiKey: null })).status).toBe(403);
      expect((await save(cookie, { provider: "gemini" })).status).toBe(403);
      // The page saves the whole form: with the provider and key as they are, that still works.
      const same = await save(cookie, { provider: "openai", apiKey: "", autoApplyThreshold: 90 });
      expect(same.status, JSON.stringify(same.json)).toBe(200);
    }
    expect(ai()).toMatchObject({ provider: "openai", apiKey: "sk-owners" });
  });
});

describe("default Client Access (Settings → Team)", () => {
  const accessOf = async (email: string) => {
    const list = (await as("owner").request("GET", "/api/team-members")).json.data as Array<{
      email: string;
      clientAccess: unknown;
    }>;
    return list.find((m) => m.email === email)?.clientAccess;
  };

  it("only members who see every client can set it, and it's stored checked", async () => {
    expect(
      (
        await as("admin").request("PUT", "/api/settings/team", {
          defaultClientAccess: { mode: "all", clientIds: [] },
        })
      ).status,
    ).toBe(403);
    const res = await as("owner").request("PUT", "/api/settings/team", {
      defaultClientAccess: { mode: "specific", clientIds: [acme, acme, 42], extra: true },
    });
    expect(res.status).toBe(200);
    expect((await as("owner").request("GET", "/api/settings/team")).json).toEqual({
      defaultClientAccess: { mode: "specific", clientIds: [acme, "42"] },
    });
    await as("owner").request("PUT", "/api/settings/team", {
      defaultClientAccess: { mode: "specific", clientIds: [acme] },
    });
  });

  it("applies when an invite without its own access is accepted", async () => {
    const before = await accessOf("manager@example.com");
    const adminBefore = await accessOf("admin@example.com");
    t.setCookie(owner);
    const res = await t.request("POST", "/api/team-members", {
      firstName: "Casey",
      lastName: "Default",
      email: "default@example.com",
      role: "manager",
    });
    expect(res.status).toBe(201);
    // Not applied yet: the default is read when the invite is accepted.
    expect(await accessOf("default@example.com")).toEqual({ mode: "all", clientIds: [] });
    await as("owner").request("PUT", "/api/settings/team", {
      defaultClientAccess: { mode: "all", clientIds: [globex] },
    });
    const token = new URL(res.json.inviteUrl).searchParams.get("reset");
    t.setCookie("");
    expect(
      (
        await t.request("POST", "/api/auth/reset-password", {
          token,
          password: `pw-${crypto.randomUUID()}`,
        })
      ).status,
    ).toBe(200);
    const cookie = t.getCookie();
    expect(await accessOf("default@example.com")).toEqual({ mode: "all", clientIds: [globex] });
    // The new member is limited by it straight away.
    t.setCookie(cookie);
    expect((await t.request("GET", `/api/resources/clients/${globex}`)).status).toBe(404);
    // Existing members keep theirs.
    expect(await accessOf("manager@example.com")).toEqual(before);
    expect(await accessOf("admin@example.com")).toEqual(adminBefore);
  });

  it("an invite that sets its own access keeps it", async () => {
    t.setCookie(owner);
    const own = { mode: "specific", clientIds: [initech] };
    const res = await t.request("POST", "/api/team-members", {
      firstName: "Casey",
      lastName: "Own",
      email: "own@example.com",
      role: "employee",
      clientAccess: own,
    });
    expect(res.status).toBe(201);
    const token = new URL(res.json.inviteUrl).searchParams.get("reset");
    t.setCookie("");
    await t.request("POST", "/api/auth/reset-password", {
      token,
      password: `pw-${crypto.randomUUID()}`,
    });
    expect(await accessOf("own@example.com")).toEqual(own);
  });

  it("an access set on a pending invite before it's accepted wins over the default", async () => {
    t.setCookie(owner);
    const res = await t.request("POST", "/api/team-members", {
      firstName: "Casey",
      lastName: "Edited",
      email: "edited@example.com",
      role: "manager",
    });
    const picked = { mode: "specific", clientIds: [acme, initech] };
    expect(
      (
        await t.request("PUT", `/api/team-members/${res.json.data.sourceId}`, {
          clientAccess: picked,
        })
      ).status,
    ).toBe(200);
    const token = new URL(res.json.inviteUrl).searchParams.get("reset");
    t.setCookie("");
    await t.request("POST", "/api/auth/reset-password", {
      token,
      password: `pw-${crypto.randomUUID()}`,
    });
    expect(await accessOf("edited@example.com")).toEqual(picked);
  });
});
