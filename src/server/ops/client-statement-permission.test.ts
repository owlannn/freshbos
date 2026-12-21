/**
 * A client statement lists the client's invoices and their payments. Invoices opens both for
 * reading (an invoice shows its payments), Payments alone never opens invoices: so a statement
 * needs Invoices, and a Payments-only member gets 403 instead of a list of invoices (#968).
 */
import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import { createTeamMemberRecord } from "../services/auth-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp>;
let client = "";
beforeAll(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  client = (await t.request("POST", "/api/resources/clients", { organization: "Acme Inc." })).json
    .data.sourceId;
});
afterAll(() => t?.close());

function member(email: string, modules: Record<string, boolean>) {
  const m = createTeamMemberRecord(
    t.db,
    {
      email,
      firstName: "Sam",
      role: "manager",
      customPermissions: { modules: { clients: true, ...modules } },
    },
    { status: "Active" },
  );
  return t.sessionCookie(m.userSourceId);
}

const statement = () => t.request("GET", `/api/clients/${client}/statement?format=json`);

it("needs Invoices: Payments alone can't list a client's invoices", async () => {
  const owner = t.getCookie();
  expect((await statement()).status).toBe(200);

  // Payments-only: it can't open invoices anywhere else, so not on a statement either.
  t.setCookie(member("payments-only@example.com", { invoices: false, payments: true }));
  expect((await statement()).status).toBe(403);
  expect((await t.request("GET", "/api/resources/invoices")).status).toBe(403);

  // Invoices-only: payments open through Invoices (an invoice lists its payments).
  t.setCookie(member("invoices-only@example.com", { invoices: true, payments: false }));
  expect((await t.request("GET", "/api/resources/payments")).status).toBe(200);
  expect((await statement()).status).toBe(200);

  t.setCookie(member("both@example.com", { invoices: true, payments: true }));
  expect((await statement()).status).toBe(200);

  t.setCookie(member("neither@example.com", { invoices: false, payments: false }));
  expect((await statement()).status).toBe(403);
  t.setCookie(owner);
});
