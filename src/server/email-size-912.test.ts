/**
 * Email size by provider (#912): a send is refused with the 413 `attachments_too_large` message
 * when the whole message, attachments base64-encoded and the document PDF included, is more than
 * the configured email provider accepts (Postmark 10 MB, Cloudflare Email Service 25 MiB, Resend
 * 40 MB), and never more than the 15 MB of files a Worker reads into memory for one email.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { files, invoices } from "../db/schema";
import {
  EMAIL_MESSAGE_LIMITS,
  emailAttachmentAllowance,
  encodedSize,
  MAX_EMAIL_ATTACHMENT_BYTES,
} from "./services/email-size";
import { writeSettingsSection } from "./settings-store";
import { configureEmailBinding } from "./services/email-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

const apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  configureEmailBinding(null);
  vi.restoreAllMocks();
  while (apps.length) apps.pop()!.close();
});

const MB = 1024 * 1024;

function pdf(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set(new TextEncoder().encode("%PDF-1.4\n% Acme Inc.\n"));
  return bytes;
}

async function invoiceThroughProvider(provider: "postmark" | "resend", sizes: number[]) {
  const t = createTestApp();
  apps.push(t);
  const setup = await t.request("POST", "/api/setup", {
    business: TEST_BUSINESS,
    owner: TEST_OWNER,
  });
  expect(setup.status).toBe(200);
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
  writeSettingsSection(t.db, "emails", {
    provider,
    apiKey: "test-key",
    smtpFrom: "billing@example.com",
  });
  const bodies: string[] = [];
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    bodies.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({ MessageID: "m1", id: "m1", ErrorCode: 0 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  const send = (body: Record<string, unknown> = {}) =>
    t.request("POST", "/api/resources/invoices/inv-1/actions/send_by_email", {
      to: "jane@example.com",
      attachPdf: true,
      ...body,
    });
  return { t, send, fetchMock, bodies };
}

describe("provider limits (#912)", () => {
  it("documents each provider's whole-message limit, attachments base64-encoded", () => {
    expect(EMAIL_MESSAGE_LIMITS.postmark).toBe(10 * MB);
    expect(EMAIL_MESSAGE_LIMITS.cloudflare).toBe(25 * MB);
    expect(EMAIL_MESSAGE_LIMITS.resend).toBe(40 * MB);
    expect(encodedSize(3)).toBe(4);
    expect(encodedSize(4)).toBe(8);
    // Postmark: about three quarters of 10 MB of files fit once encoded.
    const postmark = emailAttachmentAllowance("postmark");
    expect(encodedSize(postmark)).toBeLessThanOrEqual(10 * MB);
    expect(postmark).toBeGreaterThan(7 * MB);
    expect(postmark).toBeLessThan(7.5 * MB);
    // The others are held to what a Worker reads into memory for one email.
    expect(emailAttachmentAllowance("resend")).toBe(MAX_EMAIL_ATTACHMENT_BYTES);
    expect(emailAttachmentAllowance("cloudflare")).toBe(MAX_EMAIL_ATTACHMENT_BYTES);
    expect(emailAttachmentAllowance("smtp")).toBe(MAX_EMAIL_ATTACHMENT_BYTES);
    // Bytes already in the message (the PDF, the body) leave less room.
    expect(emailAttachmentAllowance("postmark", 1 * MB)).toBeLessThan(postmark - 0.7 * MB);
  });
});

describe("sending through Postmark (#912)", () => {
  it("refuses 8 MB of attachments by their stored sizes, naming Postmark's 10 MB limit", async () => {
    const { t, send, fetchMock } = await invoiceThroughProvider("postmark", [1000, 1000]);
    t.db
      .update(files)
      .set({ byteLength: 4 * MB })
      .run();
    const get = vi.spyOn(t.services.storage, "get");
    const refused = await send();
    expect(refused.status).toBe(413);
    expect(refused.json.code).toBe("attachments_too_large");
    expect(refused.json.provider).toBe("postmark");
    expect(refused.json.maxBytes).toBe(emailAttachmentAllowance("postmark"));
    expect(refused.json.error).toContain("add up to 8 MB");
    expect(refused.json.error).toContain("Postmark");
    expect(refused.json.error).toContain("10 MB");
    expect(refused.json.error).toContain("without the attachments");
    expect(get).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await t.request("GET", "/api/emails")).json.data).toHaveLength(0);
  });

  it("counts the invoice PDF: files that fit alone are refused once the PDF is added", async () => {
    const { t, send, fetchMock } = await invoiceThroughProvider("postmark", [
      emailAttachmentAllowance("postmark") - 64,
    ]);
    const refused = await send();
    expect(refused.status).toBe(413);
    expect(refused.json.code).toBe("attachments_too_large");
    expect(refused.json.error).toContain("Postmark");
    expect(refused.json.error).toContain("with the PDF");
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await t.request("GET", "/api/emails")).json.data).toHaveLength(0);
    // Without the files, the PDF goes out alone.
    expect((await send({ includeAttachments: false })).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("sends 6 MB of attachments, under 10 MB once encoded", async () => {
    const { send, bodies } = await invoiceThroughProvider("postmark", [3 * MB, 3 * MB]);
    expect((await send()).status).toBe(200);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].length).toBeLessThan(10 * MB);
    expect(JSON.parse(bodies[0]).Attachments).toHaveLength(3);
  });
});

describe("sending through Resend (#912)", () => {
  it("sends 12 MB, more than Postmark takes, and refuses past the 15 MB memory limit", async () => {
    const { t, send, fetchMock } = await invoiceThroughProvider("resend", [6 * MB, 6 * MB]);
    expect((await send()).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    t.db
      .update(files)
      .set({ byteLength: 9 * MB })
      .run();
    const refused = await send();
    expect(refused.status).toBe(413);
    expect(refused.json.error).toContain("add up to 18 MB, more than the 15 MB");
    expect(refused.json.maxBytes).toBe(MAX_EMAIL_ATTACHMENT_BYTES);
  });
});
