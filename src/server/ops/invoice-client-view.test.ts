/**
 * GET /api/invoices/:id/client-view (#1223): a member who may read an invoice but not hold its
 * client link (an Accountant) sees what the client sees. No share token is made or handed over, and
 * looking changes nothing. All data is fictional.
 */
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { invoices } from "../../db/schema";
import { clearPayPalTokens } from "../paypal";
import { createTypedResource } from "../repositories/resources";
import { createTeamMemberRecord } from "../services/auth-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

const PDF = new TextEncoder().encode("%PDF-1.4\n%fictional\n");

let t: ReturnType<typeof createTestApp>;
let owner = "";
let client = "";
let otherClient = "";
let invoice = "";
let paypal: ReturnType<typeof vi.fn>;

const as = (cookie: string, method: string, path: string, body?: unknown) => {
  t.setCookie(cookie);
  return t.request(method, path, body);
};
const view = (cookie: string, id = invoice) => as(cookie, "GET", `/api/invoices/${id}/client-view`);
const signedIn = (body: Record<string, unknown>) =>
  t.sessionCookie(
    createTeamMemberRecord(
      t.db,
      { firstName: "Casey", email: `m-${crypto.randomUUID()}@example.com`, ...body },
      { status: "Active" },
    ).userSourceId,
  );
const makeInvoice = (clientSourceId: string, over: Record<string, unknown> = {}) =>
  String(
    (
      createTypedResource(t.db, "invoices", {
        clientSourceId,
        status: "sent",
        createDate: "2027-01-01",
        dueDate: "2027-01-31",
        notes: "Thank you",
        lines: [{ name: "Consulting", qty: 2, unitCost: 50 }],
        ...over,
      }) as Record<string, unknown>
    ).sourceId,
  );
/** Every row of every table. */
const snapshot = () => {
  const names = t.sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as Array<{ name: string }>;
  return Object.fromEntries(
    names.map(({ name }) => [name, t.sqlite.prepare(`SELECT * FROM "${name}"`).all()]),
  );
};
const tokens = () => t.sqlite.prepare("SELECT * FROM public_tokens").all().length;

beforeEach(async () => {
  clearPayPalTokens();
  paypal = vi.fn(async () => Response.json({ message: "no" }, { status: 400 }));
  vi.stubGlobal("fetch", paypal);
  t = createTestApp();
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  owner = t.getCookie();
  // PayPal is on: the client is offered a way to pay, and an unfinished order is looked up on a view.
  const saved = await t.request("PUT", "/api/settings/payments", {
    password: TEST_OWNER.password,
    paypal: true,
    paypalClientId: "client-id",
    paypalClientSecret: "client-secret",
    paypalWebhookId: "WH-1",
    paypalSandbox: true,
  });
  expect(saved.status, JSON.stringify(saved.json)).toBe(200);
  const add = async (organization: string) =>
    (await t.request("POST", "/api/resources/clients", { organization })).json.data
      .sourceId as string;
  client = await add("Globex");
  otherClient = await add("Initech");
  invoice = makeInvoice(client);
  createTypedResource(t.db, "payments", {
    invoiceSourceId: invoice,
    amount: 30,
    type: "Check",
    date: "2027-01-05",
  });
  const form = new FormData();
  form.append("file", new File([PDF as BlobPart], "Scope.pdf"));
  const uploaded = await t.app.request(
    `https://books.example.com/api/invoices/${invoice}/attachments`,
    { method: "POST", body: form, headers: { Cookie: owner } },
  );
  expect(uploaded.status).toBe(201);
});

afterEach(() => {
  t.close();
  vi.unstubAllGlobals();
});

describe("an invoice as its client sees it, for read-only Invoices access", () => {
  it("shows an accountant the client's page, with signed-in file addresses and no token", async () => {
    const accountant = signedIn({ role: "accountant" });
    const first = await view(accountant);
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    expect(tokens()).toBe(0);

    // A link the client already has isn't handed over either.
    const { token } = (await as(owner, "GET", `/api/invoices/${invoice}/share-link`)).json;
    const seen = (await view(accountant)).json.data;
    expect(JSON.stringify(seen)).not.toContain(token);
    expect(JSON.stringify(seen)).not.toMatch(/"token"|\/api\/public\/invoices|\/view\/invoice/);
    expect(tokens()).toBe(1);

    // Otherwise it is what the client gets: document, style, totals, payments, what's offered.
    const theirs = (await as("", "GET", `/api/public/invoices/${token}`)).json.data;
    const { token: _page, pdfUrl: _pdf, attachments: files, ...page } = theirs;
    const { token: _invoice, ...doc } = page.invoice;
    const { pdfUrl, attachments, ...mine } = seen;
    expect(mine).toEqual({ ...page, invoice: doc });
    expect(mine.payments).toEqual([expect.objectContaining({ amount: "30.00", type: "Check" })]);
    expect(mine.onlinePayment.available).toBe(true);

    // Its files open with the member's own session.
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({ id: files[0].id, filename: "Scope.pdf" });
    for (const url of [pdfUrl, attachments[0].url]) {
      expect(url).toMatch(new RegExp(`^/api/invoices/${invoice}/`));
      const res = await t.app.request(`https://books.example.com${url}`, {
        headers: { Cookie: accountant },
      });
      expect(res.status, url).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("application/pdf");
      await res.arrayBuffer();
    }
  });

  it("changes nothing: no token, no viewed mark, no payment looked up or captured", async () => {
    const row = t.db.select().from(invoices).where(eq(invoices.sourceId, invoice)).get()!;
    const order = { id: "ORDER1", tipMinor: 0, chargeMinor: 7000, at: "2027-01-06T00:00:00Z" };
    t.db
      .update(invoices)
      .set({ rawJson: { ...(row.rawJson as object), paypal_orders: [order] } })
      .where(eq(invoices.sourceId, invoice))
      .run();
    const accountant = signedIn({ role: "accountant" });
    await view(accountant); // The session's own bookkeeping, if any, is done.
    paypal.mockClear();

    const before = snapshot();
    expect((await view(accountant)).status).toBe(200);
    expect(snapshot()).toEqual(before);
    expect(paypal).not.toHaveBeenCalled();

    // The client's own view does ask PayPal, so the check above means something.
    const { token } = (await as(owner, "GET", `/api/invoices/${invoice}/share-link`)).json;
    await as("", "GET", `/api/public/invoices/${token}`);
    expect(paypal).toHaveBeenCalled();
  });

  it("answers as the invoice does without Invoices access, or for a client they can't see", async () => {
    const employee = signedIn({ role: "employee" });
    const limited = signedIn({
      role: "accountant",
      clientAccess: { mode: "specific", clientIds: [otherClient] },
    });
    for (const [cookie, status] of [
      [employee, 403],
      [limited, 404],
      ["", 401],
    ] as const) {
      expect((await as(cookie, "GET", `/api/resources/invoices/${invoice}`)).status).toBe(status);
      const res = await view(cookie);
      expect(res.status).toBe(status);
      expect(res.json.data).toBeUndefined();
    }
    // The client they do see.
    expect((await view(limited, makeInvoice(otherClient))).status).toBe(200);
  });

  it("works for a read-only token, which still gets no link", async () => {
    const created = await as(owner, "POST", "/api/auth/tokens", { name: "Reader", readOnly: true });
    const read = (path: string) =>
      t.request("GET", path, undefined, {
        Cookie: "",
        Authorization: `Bearer ${created.json.token}`,
      });
    expect((await read(`/api/invoices/${invoice}/share-link`)).status).toBe(403);
    const res = await read(`/api/invoices/${invoice}/client-view`);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.json)).not.toContain('"token"');
    expect(tokens()).toBe(0);
  });

  it("shows a draft without marking it sent, and not a deleted or unknown invoice", async () => {
    const accountant = signedIn({ role: "accountant" });
    const draft = makeInvoice(client, { status: "draft" });
    const seen = await view(accountant, draft);
    expect(seen.status).toBe(200);
    expect(seen.json.data.invoice.status).toBe("draft");
    expect(seen.json.data.onlinePayment.available).toBe(false);

    expect((await as(owner, "DELETE", `/api/resources/invoices/${draft}`)).status).toBe(200);
    expect((await view(accountant, draft)).status).toBe(404);
    expect((await view(accountant, "nope")).status).toBe(404);
  });

  it("leaves members who send invoices their link", async () => {
    const manager = signedIn({ role: "manager" });
    const link = await as(manager, "GET", `/api/invoices/${invoice}/share-link`);
    expect(link.status).toBe(200);
    expect(link.json.url).toMatch(/\/view\/invoice\//);
    const accountant = signedIn({ role: "accountant" });
    expect((await as(accountant, "GET", `/api/invoices/${invoice}/share-link`)).status).toBe(403);
  });
});
