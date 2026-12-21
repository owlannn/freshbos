import { describe, expect, it } from "vite-plus/test";
import { generateNowMessage } from "./generate-now";

describe("generateNowMessage", () => {
  it("says what the template did with the invoice: emailed, a draft, charged", () => {
    expect(generateNowMessage({ sent: true })).toEqual({
      message: "Generated the invoice and emailed it to the client.",
      tone: "success",
    });
    expect(generateNowMessage({ sent: false }).message).toBe(
      "Generated a draft invoice from the template.",
    );
    expect(generateNowMessage({ sent: true, autoBill: { status: "charging" } }).message).toBe(
      "Generated the invoice and emailed it to the client; charging the client's saved card.",
    );
    expect(generateNowMessage({ sent: false, sendError: "Email isn't set up" })).toEqual({
      message:
        "Generated the invoice, but it couldn't be emailed (Email isn't set up). It's a draft for you to send.",
      tone: "error",
    });
    // Charged, so it isn't a draft.
    expect(
      generateNowMessage({
        sent: false,
        sendError: "Email isn't set up",
        autoBill: { status: "charging" },
      }),
    ).toEqual({
      message:
        "Generated the invoice, but it couldn't be emailed (Email isn't set up); charging the client's saved card.",
      tone: "error",
    });
    expect(
      generateNowMessage({ sent: true, autoBill: { status: "failed", message: "Card declined" } }),
    ).toMatchObject({ tone: "error" });
  });
});

describe("generateNowMessage for a zero unbilled-only invoice", () => {
  it("says it was settled, not emailed or charged", () => {
    expect(generateNowMessage({ settledAtZero: true, sent: false })).toEqual({
      message:
        "Nothing was unbilled, so the invoice came to zero and was marked paid. It wasn't emailed or charged.",
      tone: "success",
    });
  });
});

describe("generateNowMessage with Stripe's own full stop (#766)", () => {
  it("doesn't end in a double period", () => {
    const { message } = generateNowMessage({
      sent: true,
      autoBill: { status: "failed", message: "Your card was declined." },
    });
    expect(message).toMatch(/declined\.$/);
    expect(message).not.toMatch(/\.\.$/);
  });
});
