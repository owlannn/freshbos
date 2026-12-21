/**
 * Images in agreement text are shown to every signer and drawn in the signed PDF, so saving an
 * agreement or template checks that the editor can open each file, however the HTML quotes its id.
 * Missing and unreadable files are refused alike. Signing pages and the PDF only serve files linked
 * to the agreement (relation `inline-image`).
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { expenses, fileLinks, files } from "../../db/schema";
import { createTeamMemberRecord } from "../services/auth-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { loadAgreementPdfImages, readAgreementImage } from "./agreement-images";

let t: ReturnType<typeof createTestApp>;
afterEach(() => t?.close());

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9, 9]);
const RECEIPT = "expense-attachment:900";

async function setup() {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const owner = t.getCookie();
  await t.storage.put("uploads/receipt-900", PNG, "image/png");
  t.db
    .insert(files)
    .values({
      sourceId: RECEIPT,
      originalFilename: "receipt.png",
      localPath: "uploads/receipt-900",
      mediaType: "image/png",
      storageStatus: "stored",
      rawJson: {},
    })
    .run();
  t.db.insert(expenses).values({ sourceId: "exp-owner", rawJson: {} }).run();
  t.db
    .insert(fileLinks)
    .values({
      fileSourceId: RECEIPT,
      entityType: "expense",
      entitySourceId: "exp-owner",
      relation: "receipt",
    })
    .run();
  const member = createTeamMemberRecord(
    t.db,
    {
      email: "sales@example.com",
      firstName: "Sam",
      role: "employee",
      customPermissions: {
        modules: { estimates: true },
        capabilities: { canCreateInvoices: true },
      } as never,
    },
    { status: "Active" },
  );
  return { owner, member: t.sessionCookie(member.userSourceId) };
}

const BODIES = [
  `<p>x</p><img data-file-id="${RECEIPT}">`,
  `<p>x</p><img data-file-id='${RECEIPT}'>`,
  `<p>x</p><img data-file-id=${RECEIPT}>`,
  `<p>x</p><img alt="a>b" data-file-id='${RECEIPT}'>`,
];

const inlineLinks = () =>
  t.sqlite
    .prepare("SELECT entity_type FROM file_links WHERE file_source_id = ? AND relation = ?")
    .all(RECEIPT, "inline-image");

describe("agreement images a member can't open", () => {
  it("are refused in new agreements, edits and templates, however the id is quoted", async () => {
    const { member } = await setup();
    t.setCookie(member);
    expect(
      (await t.request("GET", `/api/files/${encodeURIComponent(RECEIPT)}/content`)).status,
    ).toBe(404);

    const draft = await t.request("POST", "/api/agreements", {
      title: "Draft",
      bodyHtml: "<p>Terms.</p>",
    });
    expect(draft.status).toBe(201);
    const id = draft.json.data.sourceId as string;

    for (const bodyHtml of BODIES) {
      const created = await t.request("POST", "/api/agreements", { title: "A", bodyHtml });
      expect(created.status, bodyHtml).toBe(404);
      const updated = await t.request("PUT", `/api/agreements/${id}`, { title: "A", bodyHtml });
      expect(updated.status, bodyHtml).toBe(404);
      const template = await t.request("POST", "/api/agreements/templates", {
        name: "Standard",
        bodyHtml,
      });
      expect(template.status, bodyHtml).toBe(404);
    }
    expect(inlineLinks()).toEqual([]);
  });

  it("refuse a missing file the same way as one the member can't open", async () => {
    const { member } = await setup();
    t.setCookie(member);
    const save = (fileId: string) =>
      t.request("POST", "/api/agreements", {
        title: "A",
        bodyHtml: `<img data-file-id='${fileId}'>`,
      });
    const unreadable = await save(RECEIPT);
    const missing = await save("expense-attachment:901");
    expect(missing.status).toBe(unreadable.status);
    expect(missing.json).toEqual(unreadable.json);
  });
});

describe("signing pages and the PDF", () => {
  it("serve only images linked to the agreement", async () => {
    const { owner } = await setup();
    t.setCookie(owner);
    const created = await t.request("POST", "/api/agreements", {
      title: "A",
      bodyHtml: `<p>Terms.</p><img data-file-id="${RECEIPT}" alt="Map">`,
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const id = created.json.data.sourceId as string;
    const html = `<p>Terms.</p><img data-file-id="${RECEIPT}" alt="Map">`;
    expect(await readAgreementImage(t.db, t.storage, html, RECEIPT, id)).not.toBeNull();

    // The same text on a record that isn't linked to the file.
    expect(await readAgreementImage(t.db, t.storage, html, RECEIPT, "agr-other")).toBeNull();
    t.sqlite
      .prepare("DELETE FROM file_links WHERE file_source_id = ? AND relation = 'inline-image'")
      .run(RECEIPT);
    expect(await readAgreementImage(t.db, t.storage, html, RECEIPT, id)).toBeNull();
    expect((await loadAgreementPdfImages(t.db, t.storage, html, id)).size).toBe(0);
  });
});
