import { describe, expect, it } from "vite-plus/test";
import { emailSafeFileName, emailSafeName, nameHasLink } from "./email-text";

describe("names typed outside the business", () => {
  it("refuses a web address in a name whatever its TLD, case or script, and IP addresses", () => {
    for (const name of [
      "Sam. Card declined, update it at pay-acme.CO",
      "Sam, see pay-acme.finance",
      "payé.com",
      "Pay at 192.0.2.10 today",
      "acme。example",
      // The accent typed as its own character, and a domain in an Indic script.
      "pay\u0065\u0301.com",
      "\u092D\u0941\u0917\u0924\u093E\u0928.\u0939\u093F\u0928\u094D\u0926\u0940",
      // Full-width letters read the same once normalised.
      "\uFF50\uFF41\uFF59.\uFF43\uFF4F\uFF4D",
      "Go.Com",
    ]) {
      expect(nameHasLink(name), name).toBe(true);
      expect(emailSafeName(name), name).toBeNull();
    }
  });

  it("keeps ordinary names", () => {
    for (const name of [
      "Acme Inc.",
      "J.R. Smith",
      "Jane O'Neil",
      "Smith & Co.",
      "Dr. Lee",
      "Version 2.5",
      "J.Smith",
      "Dr.Lee",
      "St.John Smith",
    ])
      expect(emailSafeName(name), name).toBe(name);
  });

  it("allows a file name's extension, not a web address before it", () => {
    expect(emailSafeFileName("invoice.pdf")).toBe("invoice.pdf");
    expect(emailSafeFileName("Site photos 2026.jpeg")).toBe("Site photos 2026.jpeg");
    expect(emailSafeFileName("pay-acme.com.pdf")).toBeNull();
    expect(emailSafeFileName("pay-acme.CO")).toBeNull();
    // Only the extensions BosBooks accepts for upload count as one.
    expect(emailSafeFileName("Card declined, update at pay-acme.finance")).toBeNull();
    expect(emailSafeFileName("Q3 budget.xlsx")).toBe("Q3 budget.xlsx");
    expect(emailSafeFileName("notes.txt")).toBe("notes.txt");
  });
});
