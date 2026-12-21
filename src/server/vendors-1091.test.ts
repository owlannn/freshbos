/**
 * #1091: vendors validate email addresses like clients (#691), while still allowing edits to
 * existing vendors with legacy malformed emails when the email isn't being changed. Fictional data only.
 */
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { billVendors } from "../db/schema";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setup() {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  return t;
}

describe("vendor email validation (#1091)", () => {
  it("refuses malformed email on create and update (email and primary_contact_email)", async () => {
    const app = await setup();

    for (const body of [
      { name: "Acme Supplies", email: "not-an-email" },
      { name: "Acme Supplies", primary_contact_email: "nope@" },
      { name: "Acme Supplies", email: 12345 },
    ]) {
      const res = await app.request("POST", "/api/resources/billVendors", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.json.error).toBe("Enter a valid email address, like jane@example.com.");
      expect(res.json.code).toBe("invalid_email");
    }

    // Blank, omitted, or valid email is accepted.
    const blank = await app.request("POST", "/api/resources/billVendors", {
      name: "Blank Email Co.",
      email: "",
    });
    expect(blank.status).toBe(201);

    const valid = await app.request("POST", "/api/resources/billVendors", {
      name: "Globex Supplies",
      email: "jane@example.com",
    });
    expect(valid.status).toBe(201);
    const id = String(valid.json.data.sourceId);

    // Updating to a malformed email via either field is refused.
    for (const body of [{ email: "not-an-email" }, { primary_contact_email: "bad@host" }]) {
      const res = await app.request("PUT", `/api/resources/billVendors/${id}`, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.json.error).toBe("Enter a valid email address, like jane@example.com.");
      expect(res.json.code).toBe("invalid_email");
    }

    // Clearing email or setting a valid email succeeds.
    expect(
      (await app.request("PUT", `/api/resources/billVendors/${id}`, { email: "" })).status,
    ).toBe(200);
    expect(
      (
        await app.request("PUT", `/api/resources/billVendors/${id}`, {
          primary_contact_email: "billing@example.com",
        })
      ).status,
    ).toBe(200);
    expect((await app.request("GET", `/api/resources/billVendors/${id}`)).json.data.email).toBe(
      "billing@example.com",
    );
  });

  it("allows editing a vendor with a legacy malformed email when email is unchanged", async () => {
    const app = await setup();
    const created = await app.request("POST", "/api/resources/billVendors", {
      name: "Legacy Vendor",
    });
    expect(created.status).toBe(201);
    const id = String(created.json.data.sourceId);

    // Simulate an imported vendor already holding a malformed email in SQLite.
    app.db
      .update(billVendors)
      .set({
        email: "legacy-not-an-email",
        rawJson: {
          vendor_name: "Legacy Vendor",
          name: "Legacy Vendor",
          primary_contact_email: "legacy-not-an-email",
          vis_state: 0,
        },
      })
      .where(eq(billVendors.sourceId, id))
      .run();

    // Editing another field without sending email succeeds.
    const phoneOnly = await app.request("PUT", `/api/resources/billVendors/${id}`, {
      phone: "555-0100",
    });
    expect(phoneOnly.status).toBe(200);
    expect(phoneOnly.json.data.phone).toBe("555-0100");

    // Editing through a full form payload that echoes the unchanged legacy email also succeeds.
    const unchangedEmail = await app.request("PUT", `/api/resources/billVendors/${id}`, {
      name: "Legacy Vendor Renamed",
      email: "legacy-not-an-email",
      phone: "555-0101",
    });
    expect(unchangedEmail.status).toBe(200);
    expect(unchangedEmail.json.data.name).toBe("Legacy Vendor Renamed");

    // Changing the email to a different malformed value is refused.
    const changedBad = await app.request("PUT", `/api/resources/billVendors/${id}`, {
      email: "still-not-valid",
    });
    expect(changedBad.status).toBe(400);
    expect(changedBad.json.error).toBe("Enter a valid email address, like jane@example.com.");

    // Fixing it to a valid address succeeds.
    const fixed = await app.request("PUT", `/api/resources/billVendors/${id}`, {
      email: "fixed@example.com",
    });
    expect(fixed.status).toBe(200);
    expect(fixed.json.data.email).toBe("fixed@example.com");
  });
});
