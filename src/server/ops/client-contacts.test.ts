/**
 * Client contacts can be edited and deleted (the client page's Contacts tab), as in FreshBooks.
 * Was a gap: PUT answered 400 "not supported" and DELETE answered 200 but kept the contact.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp>;
let clientId: string;

beforeAll(async () => {
  t = createTestApp();
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  clientId = (await t.request("POST", "/api/resources/clients", { organization: "Acme Inc." })).json
    .data.sourceId;
});

afterAll(() => t?.close());

async function addContact() {
  const res = await t.request("POST", "/api/resources/clientContacts", {
    clientSourceId: clientId,
    firstName: "Jane",
    lastName: "Doe",
    email: "jane@example.com",
    phone: "555-0100",
  });
  expect(res.status).toBe(201);
  return res.json.data.sourceId as string;
}

const contactsOfClient = async () =>
  (await t.request("GET", `/api/resources/clients/${clientId}`)).json.data.contacts as Array<
    Record<string, unknown>
  >;

describe("client contacts", () => {
  it("updates a contact's name, email and phone", async () => {
    const id = await addContact();
    const res = await t.request("PUT", `/api/resources/clientContacts/${id}`, {
      firstName: "Janet",
      email: "janet@example.com",
      phone: "555-0199",
    });
    expect(res.status).toBe(200);
    expect(res.json.data).toMatchObject({
      sourceId: id,
      clientSourceId: clientId,
      firstName: "Janet",
      lastName: "Doe",
      email: "janet@example.com",
      phone: "555-0199",
      isPrimary: false,
    });
    expect((await contactsOfClient()).find((c) => c.sourceId === id)?.email).toBe(
      "janet@example.com",
    );
  });

  it("refuses to blank out a contact entirely", async () => {
    const id = await addContact();
    const res = await t.request("PUT", `/api/resources/clientContacts/${id}`, {
      firstName: "",
      lastName: "",
      email: "",
      phone: "",
    });
    expect(res.status).toBe(400);
  });

  it("keeps the contact on its client", async () => {
    const id = await addContact();
    const res = await t.request("PUT", `/api/resources/clientContacts/${id}`, {
      clientSourceId: "some-other-client",
      firstName: "Moved",
    });
    expect(res.json.data.clientSourceId).toBe(clientId);
  });

  it("deletes a contact", async () => {
    const id = await addContact();
    expect((await t.request("DELETE", `/api/resources/clientContacts/${id}`)).status).toBe(200);
    expect((await t.request("GET", `/api/resources/clientContacts/${id}`)).status).toBe(404);
    expect((await contactsOfClient()).some((c) => c.sourceId === id)).toBe(false);
    const list = (await t.request("GET", "/api/resources/clientContacts")).json.data as Array<
      Record<string, unknown>
    >;
    expect(list.some((c) => c.sourceId === id)).toBe(false);
  });
});

describe("contacts saved with their client", () => {
  const saveContacts = (contacts: unknown[]) =>
    t.request("PUT", `/api/resources/clients/${clientId}`, { contacts });

  it("keeps a contact that has only a phone number", async () => {
    const saved = await saveContacts([{ phone: "555-0123" }, { mobilePhone: "555-0124" }, {}]);
    expect(saved.status).toBe(200);
    const kept = await contactsOfClient();
    expect(kept).toHaveLength(2);
    expect(kept.some((c) => c.phone === "555-0123" && !c.mobilePhone)).toBe(true);
    expect(kept.some((c) => c.mobilePhone === "555-0124" && !c.phone)).toBe(true);
  });

  it("refuses a new or changed email that isn't an address, and keeps a stored odd one", async () => {
    const refused = await saveContacts([{ firstName: "Bob", email: "bob@exam" }]);
    expect(refused.status).toBe(400);
    expect(refused.json.code).toBe("invalid_email");

    const id = await addContact();
    const direct = await t.request("PUT", `/api/resources/clientContacts/${id}`, {
      email: "jane@",
    });
    expect(direct.status).toBe(400);

    // As an import can leave it.
    t.sqlite
      .prepare("UPDATE client_contacts SET email = 'jane at example' WHERE source_id = ?")
      .run(id);
    const odd = { id, firstName: "Jane", email: "jane at example" };
    expect((await saveContacts([{ ...odd, phone: "555-0111" }])).status).toBe(200);
    expect((await contactsOfClient()).find((c) => c.sourceId === id)).toMatchObject({
      email: "jane at example",
      phone: "555-0111",
    });
    expect((await saveContacts([{ ...odd, email: "jane at exam" }])).status).toBe(400);
  });
});
