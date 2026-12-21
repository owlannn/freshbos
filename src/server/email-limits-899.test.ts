/**
 * Email limits (#899): a send whose attachments are too big for one email is refused with a clear
 * message before any file is read, and the sent-email lists page (GET /api/emails with
 * `limit`/`offset`, GET /api/resources/sentEmails) without reading the whole history at once.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { files, invoices } from "../db/schema";
import { MAX_EMAIL_ATTACHMENT_BYTES } from "./ops/document-attachments";
import { MAX_EMAILS_PAGE } from "./ops/domain-activity";
import { writeSettingsSection } from "./settings-store";
import { createTeamMemberRecord } from "./services/auth-service";
import { configureEmailBinding } from "./services/email-service";
import type { EmailBinding } from "./services/email-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

const apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  configureEmailBinding(null);
  vi.restoreAllMocks();
  while (apps.length) apps.pop()!.close();
});

const MB = 1024 * 1024;

async function books() {
  const t = createTestApp();
  apps.push(t);
  const r = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(r.status).toBe(200);
  return t;
}

/** A "PDF" of `size` bytes. */
function pdf(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set(new TextEncoder().encode("%PDF-1.4\n% Acme Inc.\n"));
  return bytes;
}

describe("attachments too big for one email (#899)", () => {
  async function invoiceWithFiles(sizes: number[]) {
    const t = await books();
    t.db
      .insert(invoices)
      .values({
        sourceId: "inv-1",
        invoiceNumber: "0001",
        status: "sent",
        amount: "100",
        rawJson: {},
      })
      .run();
    for (const [i, size] of sizes.entries()) {
      const form = new FormData();
      form.append("file", new File([pdf(size) as BlobPart], `scope-${i}.pdf`));
      const up = await t.app.request("https://books.example.com/api/invoices/inv-1/attachments", {
        method: "POST",
        body: form,
        headers: { Cookie: t.getCookie() },
      });
      expect(up.status).toBe(201);
    }
    const sent: Parameters<EmailBinding["send"]>[0][] = [];
    configureEmailBinding({
      send: vi.fn(async (m) => {
        sent.push(m);
        return { messageId: "<m1@example.com>" };
      }),
    });
    writeSettingsSection(t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
    const send = (body: Record<string, unknown> = {}) =>
      t.request("POST", "/api/resources/invoices/inv-1/actions/send_by_email", {
        to: "jane@example.com",
        attachPdf: true,
        ...body,
      });
    return { t, sent, send };
  }

  it("refuses by the stored sizes before reading any file, and sends without them", async () => {
    const { t, sent, send } = await invoiceWithFiles([1000, 1000]);
    // The database says 9 MB each: 18 MB in all.
    t.db
      .update(files)
      .set({ byteLength: 9 * MB })
      .run();
    const get = vi.spyOn(t.services.storage, "get");

    const refused = await send();
    expect(refused.status).toBe(413);
    expect(refused.json.error).toContain("add up to 18 MB, more than the 15 MB");
    expect(refused.json.error).toContain("without the attachments");
    expect(refused.json.code).toBe("attachments_too_large");
    expect(refused.json.maxBytes).toBe(MAX_EMAIL_ATTACHMENT_BYTES);
    expect(get).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
    // Nothing was marked sent.
    expect((await t.request("GET", "/api/emails")).json.data).toHaveLength(0);

    const without = await send({ includeAttachments: false });
    expect(without.status).toBe(200);
    expect(sent[0].attachments?.map((a) => a.filename)).toEqual(["Invoice-0001.pdf"]);
  });

  it("stops reading once the files read pass the limit, when the stored sizes are unknown", async () => {
    const { t, sent, send } = await invoiceWithFiles([8 * MB, 8 * MB, 1000]);
    t.db.update(files).set({ byteLength: null }).run();
    const get = vi.spyOn(t.services.storage, "get");
    const refused = await send();
    expect(refused.status).toBe(413);
    expect(refused.json.error).toContain("add up to 16 MB");
    // The third file is never read.
    expect(get).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(0);
  });

  it("sends attachments under the limit as before", async () => {
    const { sent, send } = await invoiceWithFiles([6 * MB, 6 * MB]);
    expect((await send()).status).toBe(200);
    expect(sent[0].attachments?.map((a) => a.filename)).toEqual([
      "Invoice-0001.pdf",
      "scope-0.pdf",
      "scope-1.pdf",
    ]);
  });
});

describe("sent email history pages (#899)", () => {
  async function history(count: number) {
    const t = await books();
    const insert = t.sqlite.prepare(
      `INSERT INTO sent_emails (source_id, client_source_id, entity_type, entity_source_id,
         to_email, subject, body, status, sent_at, raw_json)
       VALUES (?, ?, ?, ?, 'jane@example.com', ?, ?, 'sent', ?, '{}')`,
    );
    for (let i = 0; i < count; i++) {
      const account = i % 10 === 9;
      insert.run(
        `em-${i}`,
        account ? null : `client-${i % 3}`,
        account ? "team_invite" : "invoice",
        account ? null : `inv-${i}`,
        account ? "You're invited" : `Invoice ${i} from Acme Inc.`,
        i === 42 ? "Thanks for the Ünique order" : "Here is your invoice.",
        // Two emails share each second: the id breaks the tie.
        new Date(Date.UTC(2026, 0, 1) + Math.floor(i / 2) * 1000).toISOString(),
      );
    }
    return t;
  }
  const ids = (rows: Array<{ sourceId: string }>) => rows.map((r) => r.sourceId);

  it("GET /api/emails pages with limit and offset, and streams everything without them", async () => {
    const t = await history(450);
    const all = await t.request("GET", "/api/emails");
    expect(all.status).toBe(200);
    expect(all.json.data).toHaveLength(450);
    expect(all.json.data[0].sourceId).toBe("em-449");

    const pages: string[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page = await t.request("GET", `/api/emails?limit=100&offset=${offset}`);
      expect(page.status).toBe(200);
      expect(page.json.data.length).toBeLessThanOrEqual(100);
      pages.push(...ids(page.json.data));
      offset = page.json.nextOffset;
    }
    expect(pages).toEqual(ids(all.json.data));

    const last = await t.request("GET", "/api/emails?limit=100&offset=400");
    expect(last.json.data).toHaveLength(50);
    expect(last.json.nextOffset).toBeNull();
    const big = await t.request("GET", `/api/emails?limit=${MAX_EMAILS_PAGE + 1}`);
    expect(big.status).toBe(400);
  });

  it("filters and searches in the page, and members never see account emails", async () => {
    const t = await history(300);
    const client = await t.request("GET", "/api/emails?clientSourceId=client-1&limit=20");
    expect(client.json.data).toHaveLength(20);
    expect(
      client.json.data.every((r: { clientSourceId: string }) => r.clientSourceId === "client-1"),
    ).toBe(true);
    const everyForClient = await t.request("GET", "/api/emails?clientSourceId=client-1");
    expect(ids(client.json.data)).toEqual(ids(everyForClient.json.data).slice(0, 20));

    // The search also matches letters SQLite can't fold.
    const accented = await t.request("GET", `/api/emails?q=${encodeURIComponent("ünique")}`);
    expect(ids(accented.json.data)).toEqual(["em-42"]);
    expect(
      ids((await t.request("GET", "/api/emails?q=INVOICE%2042%20&limit=5")).json.data),
    ).toEqual(["em-42"]);

    const owner = await t.request("GET", "/api/emails");
    expect(owner.json.data).toHaveLength(300);
    const member = createTeamMemberRecord(
      t.db,
      { email: "admin@example.com", firstName: "Admin", role: "admin" },
      { status: "Active" },
    );
    t.setCookie(t.sessionCookie(member.userSourceId));
    const seen = await t.request("GET", "/api/emails?limit=50");
    expect(seen.json.data).toHaveLength(50);
    expect(seen.json.data.some((r: { entityType: string }) => r.entityType === "team_invite")).toBe(
      false,
    );
    const memberAll = await t.request("GET", "/api/emails");
    expect(memberAll.json.data).toHaveLength(270);
    // Pages count the emails the member sees.
    const second = await t.request("GET", "/api/emails?limit=50&offset=50");
    expect(ids(second.json.data)).toEqual(ids(memberAll.json.data).slice(50, 100));
  });

  it("GET /api/resources/sentEmails reads a page in SQL, with the same filters", async () => {
    const t = await history(450);
    const all = await t.request("GET", "/api/resources/sentEmails");
    expect(all.json.data).toHaveLength(450);
    const page = await t.request("GET", "/api/resources/sentEmails?limit=25&offset=100");
    expect(ids(page.json.data)).toEqual(ids(all.json.data).slice(100, 125));
    const forClient = await t.request(
      "GET",
      "/api/resources/sentEmails?clientSourceId=client-2&limit=10",
    );
    expect(forClient.json.data).toHaveLength(10);
    expect(
      forClient.json.data.every((r: { clientSourceId: string }) => r.clientSourceId === "client-2"),
    ).toBe(true);
    const doc = await t.request("GET", "/api/resources/sentEmails?entitySourceId=inv-42&limit=10");
    expect(ids(doc.json.data)).toEqual(["em-42"]);

    const member = createTeamMemberRecord(
      t.db,
      { email: "admin@example.com", firstName: "Admin", role: "admin" },
      { status: "Active" },
    );
    t.setCookie(t.sessionCookie(member.userSourceId));
    const seen = await t.request("GET", "/api/resources/sentEmails?limit=500");
    expect(seen.json.data).toHaveLength(405);
    expect(seen.json.data.some((r: { entityType: string }) => r.entityType === "team_invite")).toBe(
      false,
    );
  });
});
