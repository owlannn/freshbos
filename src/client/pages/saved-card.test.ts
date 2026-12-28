import { describe, expect, it } from "vite-plus/test";
import {
  autoPayDeclinedText,
  autoPayRetryingText,
  failureReason,
  pendingChargeText,
  savedMethodText,
  templateMethodChoice,
} from "./saved-card";
import type { SavedMethod } from "./saved-card";

describe("AutoPay banner", () => {
  // Was a bug: "…pay with the invoice's link.. It won't be retried automatically".
  it("doesn't double the full stop after a message that has one", () => {
    expect(
      failureReason(
        "The client's bank wants them to confirm this payment, so they need to pay with the invoice's link.",
      ),
    ).toBe(
      "The client's bank wants them to confirm this payment, so they need to pay with the invoice's link",
    );
    expect(failureReason("Your card was declined")).toBe("Your card was declined");
    expect(failureReason(null)).toBe("the payment didn't go through");
    expect(failureReason("  ")).toBe("the payment didn't go through");
  });

  // Was a nit: "…pay with the invoice's link. It won't be retried automatically; the client can pay
  // with the invoice's link."
  it("says to use the invoice's link once", () => {
    const old = autoPayDeclinedText(
      "The client's bank wants them to confirm this payment, so they need to pay with the invoice's link.",
    );
    expect(old.match(/invoice's link/g)).toHaveLength(1);
    expect(
      autoPayDeclinedText("The client's bank wants them to confirm this payment themselves."),
    ).toBe(
      "AutoPay declined: The client's bank wants them to confirm this payment themselves. It won't be retried automatically; the client can pay with the invoice's link.",
    );
  });
});

describe("pending charge notice", () => {
  it("shows a Charge Card bank debit while it clears, not only AutoPay's (#363)", () => {
    const text = pendingChargeText(
      { kind: "charge", method: "bank", amount: "100.00" },
      "Bank account ending 6789",
      "CAD",
    );
    expect(text).toMatch(
      /^Payment processing: .*100\.00 from Bank account ending 6789 is being debited\./,
    );
    expect(text).toContain("Bank payments take a few business days to clear");
    expect(pendingChargeText({ method: "bank" }, "The saved bank account")).toMatch(
      /^AutoPay: The saved bank account is being debited\./,
    );
  });
});

describe("saved cards on a recurring template (#1252)", () => {
  const card = (id: string, isDefault: boolean, last4: string): SavedMethod => ({
    id,
    isDefault,
    kind: "card",
    brand: "visa",
    label: `Visa ending ${last4}`,
    last4,
    expMonth: 4,
    expYear: 2031,
    savedAt: "2026-01-01T00:00:00Z",
  });
  const methods = [card("cpm_a", true, "4242"), card("cpm_b", false, "1881")];

  it("charges the chosen card, else the default", () => {
    expect(templateMethodChoice(methods, "cpm_b")).toEqual({ method: methods[1], removed: false });
    expect(templateMethodChoice(methods, "")).toEqual({ method: methods[0], removed: false });
    expect(templateMethodChoice(methods, null)).toEqual({ method: methods[0], removed: false });
  });

  it("falls back to the default when the chosen card was removed, and says so", () => {
    expect(templateMethodChoice(methods, "cpm_gone")).toEqual({
      method: methods[0],
      removed: true,
    });
    expect(templateMethodChoice([], "cpm_gone")).toEqual({ method: null, removed: true });
  });

  it("names a card with its expiry", () => {
    expect(savedMethodText(methods[0]!)).toBe("Visa ending 4242 (expires 04/31)");
  });
});

describe("AutoPay retry notice", () => {
  const declined = { message: "Your card has insufficient funds." };
  it("names the card and when it's tried again", () => {
    expect(autoPayRetryingText(declined, "Visa ending 4242", "Jan 2, 2027 9:00 AM")).toBe(
      "AutoPay failed: Your card has insufficient funds. Visa ending 4242 will be tried again on Jan 2, 2027 9:00 AM. The client was emailed.",
    );
  });

  it("doesn't promise a charge once the invoice was moved to another client", () => {
    const text = autoPayRetryingText(
      { ...declined, retryWontCharge: "client" },
      "Visa ending 4242",
      null,
    );
    expect(text).not.toMatch(/will be tried again/);
    expect(text).toMatch(/moved to another client/);
  });

  it("says the retry charges only the amount that was declined", () => {
    expect(
      autoPayRetryingText({ ...declined, retryAmount: "100.00" }, "Visa ending 4242", null, "USD"),
    ).toMatch(
      /will be tried again within 24 hours for .*100\.00, the amount that stayed unpaid since AutoPay started\./,
    );
  });

  it("doesn't promise a charge once the invoice was paid another way", () => {
    const text = autoPayRetryingText(
      { ...declined, retryWontCharge: "paid" },
      "Visa ending 4242",
      null,
    );
    expect(text).not.toMatch(/will be tried again/);
    expect(text).toMatch(/was paid another way, so it won't be charged again automatically/);
  });
});
