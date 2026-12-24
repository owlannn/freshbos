/**
 * BosBooks's Stripe metadata keys were `freshbos_*` before the rename: new objects get
 * `bosbooks_*`, and objects made earlier (still in flight, or read back later) keep working.
 */
import { describe, expect, it } from "vite-plus/test";
import { isImportAdjustmentLine } from "../../shared/late-payments";
import { BUSINESS_METADATA_KEY, businessTagOfStripeObject, parseStripeRefund } from "../stripe";
import { metadataKey, metadataKind, metadataValue } from "./metadata";
import { paymentRefunds } from "./refunds";

describe("BosBooks's Stripe metadata keys", () => {
  it("writes bosbooks_* keys", () => {
    expect(metadataKey("kind")).toBe("bosbooks_kind");
    expect(BUSINESS_METADATA_KEY).toBe("bosbooks_business");
  });

  it("reads the new key first, then the key from before the rename", () => {
    expect(metadataKind({ bosbooks_kind: "invoice" })).toBe("invoice");
    expect(metadataKind({ freshbos_kind: "autobill" })).toBe("autobill");
    expect(metadataKind({ bosbooks_kind: "invoice", freshbos_kind: "autobill" })).toBe("invoice");
    expect(metadataKind({ bosbooks_kind: "", freshbos_kind: "autobill" })).toBe("autobill");
    expect(metadataKind({})).toBeUndefined();
    expect(metadataKind(null)).toBeUndefined();
    expect(metadataKind({ freshbos_kind: 1 })).toBeUndefined();
    expect(metadataValue({ freshbos_client_source_id: "c-1" }, "client_source_id")).toBe("c-1");
  });

  it("finds the business on objects tagged either way", () => {
    expect(businessTagOfStripeObject({ metadata: { bosbooks_business: "b-acme" } })).toBe("b-acme");
    expect(businessTagOfStripeObject({ metadata: { freshbos_business: "b-acme" } })).toBe("b-acme");
    expect(businessTagOfStripeObject({ metadata: {} })).toBeNull();
  });

  it("reads a refund's request and payment ids under either key", () => {
    const base = { id: "re_1", amount: 1000, currency: "usd", status: "succeeded" };
    expect(
      parseStripeRefund({
        ...base,
        metadata: { freshbos_request_id: "req-old", freshbos_payment_source_id: "p-1" },
      }),
    ).toMatchObject({ requestId: "req-old", paymentSourceId: "p-1" });
    expect(
      parseStripeRefund({
        ...base,
        metadata: { bosbooks_request_id: "req-new", bosbooks_payment_source_id: "p-2" },
      }),
    ).toMatchObject({ requestId: "req-new", paymentSourceId: "p-2" });
  });
});

describe("values stored before the rename", () => {
  it("reads a refund made in the app before the rename as made in BosBooks", () => {
    const refunds = paymentRefunds({
      stripe_refunds: [
        {
          id: "re_old",
          amount: "5.00",
          status: "succeeded",
          date: "2026-01-02",
          source: "freshbos",
        },
        {
          id: "re_new",
          amount: "1.00",
          status: "succeeded",
          date: "2026-01-03",
          source: "bosbooks",
        },
        {
          id: "re_dash",
          amount: "2.00",
          status: "succeeded",
          date: "2026-01-04",
          source: "stripe",
        },
      ],
    });
    expect(refunds.map((r) => r.source)).toEqual(["bosbooks", "bosbooks", "stripe"]);
  });

  it("knows the importer's adjustment line under either key", () => {
    expect(isImportAdjustmentLine({ rawJson: { bosbooks_import_adjustment: true } })).toBe(true);
    expect(isImportAdjustmentLine({ rawJson: { freshbos_import_adjustment: true } })).toBe(true);
    expect(isImportAdjustmentLine({ rawJson: { late_fee: true } })).toBe(false);
  });
});
