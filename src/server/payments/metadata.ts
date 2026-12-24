/**
 * BosBooks's own metadata keys on Stripe objects (payment intents, checkout sessions, setup
 * intents, refunds, customers). They're written as `bosbooks_<name>`; objects made before the
 * rename carry `freshbos_<name>`, and payments still in flight (a checkout left open, an autobill
 * retried later, a refund seen through its webhook) can arrive with only those, so every read takes
 * the new key first and falls back to the old one.
 */

/** The names BosBooks keeps in a Stripe object's metadata. */
export type BosBooksMetadataName =
  | "kind"
  | "business"
  | "request_id"
  | "payment_source_id"
  | "client_source_id";

export const METADATA_PREFIX = "bosbooks_";
/** The prefix before the rename. Read, never written. */
export const LEGACY_METADATA_PREFIX = "freshbos_";

/** The key BosBooks writes for `name`, e.g. `bosbooks_kind`. */
export function metadataKey(name: BosBooksMetadataName): string {
  return `${METADATA_PREFIX}${name}`;
}

/** The value of `name` in a Stripe object's metadata, under either prefix, or undefined. */
export function metadataValue(metadata: unknown, name: BosBooksMetadataName): string | undefined {
  if (!metadata || typeof metadata !== "object") return undefined;
  const m = metadata as Record<string, unknown>;
  for (const key of [`${METADATA_PREFIX}${name}`, `${LEGACY_METADATA_PREFIX}${name}`]) {
    const value = m[key];
    if (typeof value === "string" && value) return value;
  }
  return undefined;
}

/** The `kind` BosBooks gave a Stripe object (`invoice`, `autobill`, …), under either prefix. */
export function metadataKind(metadata: unknown): string | undefined {
  return metadataValue(metadata, "kind");
}
