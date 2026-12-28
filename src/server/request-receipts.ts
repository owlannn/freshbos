/**
 * Durable idempotency receipts for money saves (payments, invoices, expenses, credits, credit
 * refunds, credit applications, retainer invoices, other income, bills, bill payments, tax
 * payments and manual journal entries).
 *
 * Each receipt is inserted into `request_receipts` inside the same SQLite transaction as the
 * money record. A refused save rolls back and leaves nothing behind, so correcting the input and
 * retrying with the same id succeeds. A repeat with the same id and details replays the saved
 * record (re-loaded and checked against the caller's current visibility); a repeat with different
 * details is refused with 409.
 *
 * Keys are scoped to `(actor, kind, requestId)` so one person's id can never show or block
 * another's, and non-money saves, edits and settings never write here.
 */
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type { DatabaseClient } from "../db/client";
import { requestReceipts } from "../db/schema";
import { stableJson } from "../shared/record-version";
import { oneAtATime } from "./payments/charge-lock";
import { OpError } from "./ops/types";

export const IDEMPOTENCY_CONFLICT_MESSAGE =
  "This was already saved once with different details, so nothing was saved this time. Open the saved record to change it. To add another one, close this form and start again (through the API, send a new clientRequestId).";

/** Money resources in `/api/resources/:resource` whose creates persist a durable receipt. */
export const MONEY_CREATE_RESOURCES: ReadonlySet<string> = new Set([
  "payments",
  "invoices",
  "expenses",
  "creditNotes",
  "otherIncomes",
  "otherIncome",
  "bills",
  "billPayments",
  "manualJournalEntries",
]);

/** Whether an action makes a money record of its own, so a repeat with the same id counts once. */
export function actionSavesMoney(resource: string, action: string): boolean {
  return (
    action === "refund_credit" ||
    action === "apply_credit" ||
    (action === "duplicate" && MONEY_CREATE_RESOURCES.has(resource))
  );
}

/** Canonical kind name so aliases like `otherIncome` and `otherIncomes` share one receipt scope. */
export function canonicalMoneyKind(resource: string): string {
  return resource === "otherIncome" ? "otherIncomes" : resource;
}

/**
 * Normalizes a request id from a request body. Blank, whitespace-only, null and
 * anything but text or a number mean "no id" (accepted as a normal unkeyed save, never 400).
 */
export function normalizeRequestId(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  return String(value).trim() || null;
}

export function digest(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

export function receiptKey(scope: readonly unknown[], requestId: string): string {
  return digest([...scope, requestId]);
}

export type StoredReceipt = {
  key: string;
  fingerprint: string;
  result: unknown;
  createdAt: string;
};

/**
 * Looks up an existing receipt for `(scope, requestId)` and checks its fingerprint against
 * `payload`. Throws 409 if the same id was already saved with different details.
 */
export function lookupReceipt(
  db: DatabaseClient,
  scope: readonly unknown[],
  requestId: string,
  payload: unknown,
): { key: string; fingerprint: string; prior: StoredReceipt | null } {
  const key = receiptKey(scope, requestId);
  const fingerprint = digest(payload);
  const row = db.select().from(requestReceipts).where(eq(requestReceipts.key, key)).get();
  if (!row) return { key, fingerprint, prior: null };
  if (row.fingerprint !== fingerprint)
    throw new OpError(409, IDEMPOTENCY_CONFLICT_MESSAGE, { code: "idempotency_conflict" });
  return {
    key,
    fingerprint,
    prior: {
      key: row.key,
      fingerprint: row.fingerprint,
      result: JSON.parse(row.resultJson),
      createdAt: row.createdAt,
    },
  };
}

/**
 * Persists a receipt inside the same database transaction as the money write.
 * The primary key on `request_receipts.key` enforces uniqueness at the database level.
 */
export function saveReceipt(
  db: DatabaseClient,
  key: string,
  fingerprint: string,
  result: unknown,
): void {
  db.insert(requestReceipts)
    .values({
      key,
      fingerprint,
      resultJson: JSON.stringify(result),
      createdAt: new Date().toISOString(),
    })
    .run();
}

/**
 * Serializes concurrent money saves carrying the same `(scope, requestId)` within one database,
 * checks the durable receipt inside the queue, and gives `create` a saver to call inside the
 * transaction that writes the money record.
 */
export function withMoneySaveReceipt<TCreate, TReplay = TCreate>(
  db: DatabaseClient,
  scope: readonly unknown[],
  rawRequestId: unknown,
  payload: unknown,
  handlers: {
    replay: (stored: unknown) => TReplay | Promise<TReplay>;
    create: (save: (result: unknown) => void) => TCreate | Promise<TCreate>;
  },
): Promise<TCreate | TReplay> {
  const requestId = normalizeRequestId(rawRequestId);
  if (!requestId) return Promise.resolve(handlers.create(() => undefined));
  const key = receiptKey(scope, requestId);
  return oneAtATime<TCreate | TReplay>(db, `money-save:${key}`, async () => {
    const found = lookupReceipt(db, scope, requestId, payload);
    if (found.prior) return handlers.replay(found.prior.result);
    return handlers.create((result) => saveReceipt(db, found.key, found.fingerprint, result));
  });
}
