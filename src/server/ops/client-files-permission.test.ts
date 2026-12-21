/**
 * A client's files need the Clients permission, as the client record does: a member with Clients
 * (and Invoices) turned off can't read, add or delete them, even with the client in scope.
 */
import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import { createTeamMemberRecord } from "../services/auth-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { opCaller } from "./domain-test-helpers";

let t: ReturnType<typeof createTestApp>;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
beforeAll(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
});
afterAll(() => t?.close());

const upload = (client: string) =>
  opCaller(t)("POST", "/api/files/upload", "files.upload", {
    filename: "contract.png",
    bytes: PNG,
    entityType: "client",
    entitySourceId: client,
    relation: "attachment",
  });

function member(email: string, modules: Record<string, boolean>) {
  const m = createTeamMemberRecord(
    t.db,
    {
      email,
      firstName: "Sam",
      role: "manager",
      customPermissions: {
        modules: {
          expenses: true,
          clients: false,
          invoices: false,
          estimates: false,
          accounting: false,
          ...modules,
        },
        capabilities: { canApproveTimeAndExpenses: true, canDeleteRecords: true },
      },
    },
    { status: "Active" },
  );
  return t.sessionCookie(m.userSourceId);
}

it("refuses a client's files to a member with Clients turned off", async () => {
  const owner = t.getCookie();
  const client = (await t.request("POST", "/api/resources/clients", { organization: "Acme Inc." }))
    .json.data.sourceId;
  const up = await upload(client);
  expect(up.status).toBe(201);
  const fileId = up.json.data.sourceId;

  t.setCookie(member("no-clients@example.com", {}));
  expect((await t.request("GET", `/api/resources/clients/${client}`)).status).toBe(403);
  const read = await opCaller(t)("GET", `/api/files/${fileId}/content`, "files.content", {
    sourceId: fileId,
  });
  expect(read.status).toBeGreaterThanOrEqual(400);
  expect((await upload(client)).status).toBeGreaterThanOrEqual(400);
  const del = await opCaller(t)("DELETE", `/api/files/${fileId}`, "files.delete", {
    sourceId: fileId,
  });
  expect(del.status).toBeGreaterThanOrEqual(400);

  // With Clients on, the same member may.
  t.setCookie(member("clients@example.com", { clients: true }));
  const allowed = await opCaller(t)("GET", `/api/files/${fileId}/content`, "files.content", {
    sourceId: fileId,
  });
  expect(allowed.status).toBe(200);
  expect((await upload(client)).status).toBe(201);
  t.setCookie(owner);
});
