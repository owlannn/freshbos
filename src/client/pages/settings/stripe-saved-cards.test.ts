/** #657: a Stripe customer no client matched can still be linked, to a client picked by hand. */
import { describe, expect, it } from "vite-plus/test";
import {
  currentDefaultOf,
  initialChoices,
  linkable,
  rowKey,
  statusText,
} from "./stripe-saved-cards";

const row = (over: Record<string, unknown>) =>
  ({
    customerId: "cus_1",
    name: "Acme Inc.",
    email: "ap@acme.example.com",
    currency: null,
    method: {
      paymentMethodId: "pm_1",
      label: "Visa ending 4242",
      expired: false,
      methodType: "card",
    },
    otherMethods: 0,
    matchedBy: null,
    candidates: [],
    status: "no_client",
    currentMethod: null,
    ...over,
  }) as Parameters<typeof linkable>[0];

describe("linkable", () => {
  it("lets an unmatched customer with a card be linked to a picked client", () => {
    expect(linkable(row({}))).toBe(true);
  });
  it("not without a card, or when it's already saved", () => {
    expect(linkable(row({ method: null, status: "no_method" }))).toBe(false);
    expect(linkable(row({ status: "linked_elsewhere" }))).toBe(false);
    expect(linkable(row({ status: "linked" }))).toBe(false);
  });
  it("matched, ambiguous and expired rows stay linkable", () => {
    const client = { sourceId: "101", name: "Acme Inc.", currency: "USD" };
    expect(linkable(row({ status: "ready", candidates: [client] }))).toBe(true);
    expect(linkable(row({ status: "ambiguous", candidates: [client, client] }))).toBe(true);
    expect(linkable(row({ status: "expired", candidates: [client] }))).toBe(true);
  });
});

describe("currentDefaultOf", () => {
  it("uses the hand-picked client's default card once it's looked up", () => {
    const r = row({});
    expect(currentDefaultOf(r, { clientSourceId: "102", label: "Amex ending 0005" })).toBe(
      "Amex ending 0005",
    );
    expect(currentDefaultOf(r, { clientSourceId: "102", label: null })).toBeNull();
    expect(currentDefaultOf(r, { clientSourceId: "102" })).toBeNull();
  });
  it("a hand pick overrides the matched client's card from the preview", () => {
    const r = row({ status: "ambiguous", currentMethod: "Visa ending 1111" });
    expect(currentDefaultOf(r, undefined)).toBe("Visa ending 1111");
    expect(currentDefaultOf(r, { clientSourceId: "104", label: null })).toBeNull();
  });
});

describe("rows per card (#1252)", () => {
  const client = { sourceId: "101", name: "Acme Inc.", currency: "USD" };
  const pm = (id: string) => ({
    paymentMethodId: id,
    label: "Visa ending 4242",
    expired: false,
    methodType: "card",
  });
  it("keys a row by customer and card", () => {
    expect(rowKey(row({ method: pm("pm_2") }))).toBe("cus_1:pm_2");
    expect(rowKey(row({ method: null, status: "no_method" }))).toBe("cus_1");
  });
  it("ticks every ready card of a matched client, even one that already has a card", () => {
    const rows = [
      row({ status: "ready", candidates: [client], method: pm("pm_1") }),
      row({
        status: "ready",
        candidates: [client],
        method: pm("pm_2"),
        currentMethod: "Amex ending 0005",
      }),
      row({ status: "expired", candidates: [client], method: pm("pm_3") }),
      row({ status: "ambiguous", candidates: [client, client], method: pm("pm_4") }),
    ];
    const { checked, picked } = initialChoices(rows);
    expect([...checked].sort()).toEqual(["cus_1:pm_1", "cus_1:pm_2"]);
    expect(picked.get("cus_1:pm_3")).toBe("101");
    expect(picked.has("cus_1:pm_4")).toBe(false);
  });
});

describe("statusText (#702)", () => {
  it("names the client a card is already saved for", () => {
    const savedOn = { sourceId: "101", name: "Acme Inc.", currency: "USD" };
    expect(statusText(row({ status: "linked_elsewhere", savedOn }), undefined)).toBe(
      "Already saved for Acme Inc.",
    );
  });
  it('drops "choose one" once a client is picked by hand', () => {
    expect(statusText(row({}), undefined)).toBe("No client with this email: choose one");
    expect(statusText(row({}), { clientSourceId: "102", label: null })).toBe("Ready to link");
    expect(
      statusText(row({ status: "ambiguous" }), {
        clientSourceId: "103",
        label: "Visa ending 1111",
      }),
    ).toBe("Ready to link");
  });
});
