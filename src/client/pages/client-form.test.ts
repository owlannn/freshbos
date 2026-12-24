import { describe, expect, it } from "vite-plus/test";
import {
  clientFormErrors,
  clientValuesToPayload,
  newClientValues,
  storedSecondaryContacts,
} from "./forms";

describe("new client form", () => {
  it("starts in the business currency and language (FreshBooks parity)", () => {
    expect(newClientValues({ currency: "EUR", locale: "fr-FR" })).toMatchObject({
      currencyCode: "EUR",
      language: "fr",
    });
    expect(newClientValues({ currency: "cad", locale: "en-CA" })).toMatchObject({
      currencyCode: "CAD",
      language: "en",
    });
  });
});

// Issue #416: client form errors are keyed by the field they're shown on.
describe("client form validation", () => {
  const base = newClientValues({ currency: "USD", locale: "en-US" });
  it("needs a name or a company, and a valid email when one is typed", () => {
    expect(clientFormErrors(base).name).toMatch(/name or company/);
    expect(clientFormErrors({ ...base, organization: "Acme Inc." })).toEqual({});
    expect(clientFormErrors({ ...base, firstName: "Jane", email: "jane@" })).toEqual({
      email: "Enter a valid email address, like jane@example.com.",
    });
    expect(clientFormErrors({ ...base, lastName: "Doe", email: "jane@example.com" })).toEqual({});
  });
});

describe("secondary contacts on the client form", () => {
  const base = { ...newClientValues({ currency: "USD", locale: "en-US" }), organization: "Acme" };
  const contact = { id: "c1", firstName: "Bob", lastName: "", email: "", phone: "" };

  it("refuses a half-typed email, but leaves a stored odd one alone", () => {
    const typed = { ...base, contacts: [{ ...contact, email: "bob@exam" }] };
    expect(clientFormErrors(typed).contactEmails).toEqual({
      c1: "Enter a valid email address, like jane@example.com.",
    });
    expect(clientFormErrors(typed, typed.contacts)).toEqual({});
    expect(clientFormErrors(typed, [{ ...contact, email: "bob@old" }]).contactEmails).toBeTruthy();
  });

  it("sends back a mobile number the form doesn't show, in its own field", () => {
    const contacts = storedSecondaryContacts([
      { sourceId: "both", firstName: "Ann", phone: "555-0100", mobilePhone: "555-0199" },
      { sourceId: "mobile", firstName: "Bea", mobilePhone: "555-0198" },
    ]);
    expect(contacts.map((c) => c.phone)).toEqual(["555-0100", "555-0198"]);
    expect(clientValuesToPayload({ ...base, contacts }).contacts).toMatchObject([
      { id: "both", phone: "555-0100", mobilePhone: "555-0199" },
      { id: "mobile", phone: "", mobilePhone: "555-0198" },
    ]);
  });
});
