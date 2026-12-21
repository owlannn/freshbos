// Checkout Link Payments empty state (#1079) and CheckoutLinkModal copy URL guard (#1090).
import { describe, expect, it } from "vite-plus/test";
import { checkoutLinkPaymentsEmptyMessage, checkoutModalShareUrl } from "./payments";

describe("checkoutLinkPaymentsEmptyMessage (#1079)", () => {
  it("suggests creating a Checkout Link only when none exist", () => {
    expect(checkoutLinkPaymentsEmptyMessage(0)).toContain("Create a Checkout Link");
  });

  it("suggests sharing the link when at least one Checkout Link already exists", () => {
    const msg = checkoutLinkPaymentsEmptyMessage(1);
    expect(msg).toContain("Share your checkout link");
    expect(msg).not.toContain("Create a Checkout Link");
  });

  it("avoids suggesting creating a link while checkout links are still loading", () => {
    const msg = checkoutLinkPaymentsEmptyMessage(0, true);
    expect(msg).not.toContain("Create a Checkout Link");
    expect(msg).not.toContain("Share your checkout link");
  });
});

describe("checkoutModalShareUrl (#1090)", () => {
  const buildUrl = (slug: string) => (slug ? `https://books.example.com/checkout/${slug}` : "");

  it("returns an empty string for a new unsaved checkout link so Copy stays disabled", () => {
    expect(checkoutModalShareUrl(null, buildUrl)).toBe("");
  });

  it("returns an empty string for an edited link that has no saved slug", () => {
    expect(checkoutModalShareUrl({ urlSlug: null }, buildUrl)).toBe("");
    expect(checkoutModalShareUrl({ urlSlug: "" }, buildUrl)).toBe("");
  });

  it("returns the saved URL for an existing checkout link with a stored slug", () => {
    expect(checkoutModalShareUrl({ urlSlug: "workshop-abcdef0123456789" }, buildUrl)).toBe(
      "https://books.example.com/checkout/workshop-abcdef0123456789",
    );
  });
});
