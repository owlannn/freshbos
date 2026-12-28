/**
 * Sales tax payments (FreshBooks: record a sales tax remittance as a journal entry that reduces Sales
 * Taxes Payable, https://support.freshbooks.com/hc/en-us/articles/360047779491).
 *
 * A tax payment is money paid to a tax agency for one tax (GST, VAT, a state sales tax). A refund
 * from the agency (when the tax paid on expenses was more than the tax billed) is a negative amount.
 * In the ledger each one posts Dr Sales Taxes Payable (the tax's sub-account) / Cr Cash, and a refund
 * the reverse (src/server/repositories/ledger.ts), so the Balance Sheet's Sales Taxes Payable falls as
 * tax is remitted.
 *
 * A payment can name the filing period it covers, shown for information. Reports count it on its
 * payment date, the date it posts, so a locked period's Sales Tax Summary never changes when its tax
 * is paid later; the later period's summary shows the payment against the balance carried in.
 *
 * Tax payments follow the lock date (Settings → Accounting) and can be matched to a bank transaction
 * in bank reconciliation; once that reconciliation is finished their amount, date and currency are
 * locked and they can't be deleted. All money is integer minor units.
 */
import { and, desc, eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { bankTransactionMatches, bankTransactions, taxPayments } from "../../db/schema";
import { currencyDecimalsProblem } from "../../shared/currencies";
import {
  formatMinor,
  moneyDecimals,
  parseScaled,
  withoutThousandsCommas,
} from "../../shared/money";
import { businessDate, getBusinessProfile } from "../settings-store";
import {
  BooksLockedError,
  assertTransactionUnlocked,
  financialLockDate,
  isDateLocked,
} from "./lock-date";
import { transactionsMatchedTo, unmatchFromOthers } from "./bank-match-records";
import {
  assertRecordDeletable,
  assertRecordUpdatable,
  isRecordReconciled,
  unmatchEditedRecord,
} from "./reconciliation-lock";
import { inTransaction } from "./resources";

export type TaxPaymentRow = typeof taxPayments.$inferSelect;

export type TaxPayment = {
  sourceId: string;
  taxName: string;
  date: string;
  /** Decimal amount in the currency ("150.00"); negative for a refund. */
  amount: string;
  amountMinor: number;
  currencyCode: string;
  periodStart: string | null;
  periodEnd: string | null;
  /** When the tax was due to the agency (the filing due date), for information (#970). */
  dueDate: string | null;
  reference: string | null;
  notes: string | null;
  /** Matched to a bank transaction in bank reconciliation. */
  matched: boolean;
  /** Matched to a bank transaction in a finished reconciliation (amount, date and currency locked). */
  reconciled: boolean;
  /** Dated on or before the lock date: it can't be edited or deleted until the books are unlocked. */
  locked: boolean;
  createdAt: string;
  updatedAt: string;
};

export type TaxPaymentInput = {
  taxName?: string;
  date?: string;
  amount?: string | number;
  currencyCode?: string;
  periodStart?: string | null;
  periodEnd?: string | null;
  dueDate?: string | null;
  reference?: string | null;
  notes?: string | null;
};

function fail(status: 400 | 404 | 409, message: string): Error {
  return Object.assign(new Error(message), { status });
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isRealDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function requireDate(value: unknown, field: string): string {
  const v = typeof value === "string" ? value.trim().slice(0, 10) : "";
  if (!isRealDate(v)) throw fail(400, `${field} must be a date (YYYY-MM-DD)`);
  return v;
}

function optionalDate(value: unknown, field: string): string | null {
  if (value === null || value === undefined || value === "") return null;
  return requireDate(value, field);
}

function optionalText(value: unknown, max: number): string | null {
  if (value === null || value === undefined) return null;
  const v = String(value).trim();
  return v ? v.slice(0, max) : null;
}

/**
 * Parses a user-entered amount ("150", "-20.50", "1,234.50") into minor units of the currency.
 * A comma is read only as a thousands separator: "12,50" is refused with 400 rather than saved as
 * 1,250.00, like every other amount the API takes (#1404).
 */
export function parseTaxPaymentAmount(value: unknown, currencyCode: string): number {
  const decimals = moneyDecimals(currencyCode);
  const raw = typeof value === "number" ? String(value) : String(value ?? "").trim();
  if (!raw) throw fail(400, "Amount is required");
  const text = withoutThousandsCommas(raw);
  if (text === null) throw fail(400, "Enter the amount as a number, like 125.50");
  const scaled = parseScaled(text, decimals);
  if (scaled === null) throw fail(400, "Amount must be a number");
  // More decimals than the currency keeps are refused, not rounded away (#717).
  const fine = parseScaled(text, 6);
  if (fine !== null && fine % 10n ** BigInt(6 - Math.min(6, decimals)) !== 0n)
    throw fail(
      400,
      decimals === 0
        ? `${currencyCode.toUpperCase()} amounts are whole numbers: enter the amount with no decimals`
        : `Enter the amount with no more than ${decimals} decimal places`,
    );
  const minor = Number(scaled);
  if (!Number.isSafeInteger(minor)) throw fail(400, "Amount is too large");
  if (minor === 0) throw fail(400, "Amount can't be zero");
  return minor;
}

/**
 * The date a tax payment counts on in reports: its payment date, the date it posts in the ledger.
 * The period it covers is information. So paying Q4's tax in January, after Q4 is locked, leaves
 * Q4's Sales Tax Summary as it was and shows in January's (against the liability it settles).
 */
export function taxPaymentReportDate(p: Pick<TaxPaymentRow, "date">): string {
  return p.date.slice(0, 10);
}

/** The amount as a decimal number for the ledger and reports (exact for the currency's decimals). */
export function taxPaymentAmount(p: Pick<TaxPaymentRow, "amountMinor" | "currencyCode">): number {
  return Number(formatMinor(p.amountMinor, moneyDecimals(p.currencyCode)));
}

function describe(db: DatabaseClient, row: TaxPaymentRow): TaxPayment {
  const matched = transactionsMatchedTo(db, "tax_payment", row.sourceId).length > 0;
  return {
    sourceId: row.sourceId,
    taxName: row.taxName,
    date: row.date,
    amount: formatMinor(row.amountMinor, moneyDecimals(row.currencyCode)),
    amountMinor: row.amountMinor,
    currencyCode: row.currencyCode,
    periodStart: row.periodStart,
    periodEnd: row.periodEnd,
    dueDate: row.dueDate ?? null,
    reference: row.reference,
    notes: row.notes,
    matched,
    reconciled: matched && isRecordReconciled(db, "taxPayments", row.sourceId),
    locked: isDateLocked(db, row.date),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function loadRow(db: DatabaseClient, sourceId: string): TaxPaymentRow {
  const row = db.select().from(taxPayments).where(eq(taxPayments.sourceId, sourceId)).get();
  if (!row) throw fail(404, "Tax payment not found");
  return row;
}

/** Every tax payment, newest first. */
export function listTaxPayments(db: DatabaseClient): TaxPayment[] {
  return db
    .select()
    .from(taxPayments)
    .orderBy(desc(taxPayments.date), desc(taxPayments.createdAt))
    .all()
    .map((r) => describe(db, r));
}

export function getTaxPayment(db: DatabaseClient, sourceId: string): TaxPayment {
  return describe(db, loadRow(db, sourceId));
}

function assertDateUnlocked(db: DatabaseClient, date: string) {
  const lock = financialLockDate(db);
  if (lock && date <= lock) throw new BooksLockedError(lock, "tax payment", businessDate(db, lock));
}

type Normalized = Omit<TaxPaymentRow, "sourceId" | "createdAt" | "createdBy" | "updatedAt">;

function normalize(db: DatabaseClient, input: TaxPaymentInput, existing?: TaxPaymentRow) {
  const has = (k: keyof TaxPaymentInput) => input[k] !== undefined;
  const taxName = has("taxName") ? optionalText(input.taxName, 100) : (existing?.taxName ?? null);
  if (!taxName) throw fail(400, "Choose the tax this payment is for");
  const date = has("date") ? requireDate(input.date, "Date") : existing?.date;
  if (!date) throw fail(400, "Date must be a date (YYYY-MM-DD)");
  const currencyRaw = has("currencyCode")
    ? String(input.currencyCode ?? "")
        .trim()
        .toUpperCase()
    : (existing?.currencyCode ?? "");
  const currencyCode = currencyRaw || getBusinessProfile(db).currency.toUpperCase();
  if (!/^[A-Z]{3}$/.test(currencyCode)) throw fail(400, "Currency must be a 3-letter code");
  let amountMinor: number;
  if (has("amount") || !existing) {
    amountMinor = parseTaxPaymentAmount(input.amount, currencyCode);
  } else if (currencyCode !== existing.currencyCode) {
    // Keep the amount the person sees, scaled to the new currency's decimals (75.00 USD -> 75 JPY);
    // refuse amounts with more decimals than the new currency holds (75.50 USD -> JPY).
    const visible = formatMinor(existing.amountMinor, moneyDecimals(existing.currencyCode));
    const problem = currencyDecimalsProblem(visible, currencyCode);
    if (problem) throw fail(400, problem);
    amountMinor = parseTaxPaymentAmount(visible, currencyCode);
  } else {
    amountMinor = existing.amountMinor;
  }
  const periodStart = has("periodStart")
    ? optionalDate(input.periodStart, "Period start")
    : (existing?.periodStart ?? null);
  const periodEnd = has("periodEnd")
    ? optionalDate(input.periodEnd, "Period end")
    : (existing?.periodEnd ?? null);
  if (periodStart && !periodEnd) throw fail(400, "Give the end of the period this payment covers");
  if (periodStart && periodEnd && periodStart > periodEnd)
    throw fail(400, "The period start must be on or before the period end");
  const out: Normalized = {
    taxName,
    date,
    amountMinor,
    currencyCode,
    periodStart,
    periodEnd,
    dueDate: has("dueDate") ? optionalDate(input.dueDate, "Due date") : (existing?.dueDate ?? null),
    reference: has("reference")
      ? optionalText(input.reference, 200)
      : (existing?.reference ?? null),
    notes: has("notes") ? optionalText(input.notes, 2000) : (existing?.notes ?? null),
  };
  return out;
}

export function createTaxPayment(
  db: DatabaseClient,
  input: TaxPaymentInput,
  actor?: { userSourceId: string } | null,
): TaxPayment {
  return inTransaction(db, () => {
    const values = normalize(db, input);
    assertDateUnlocked(db, values.date);
    const now = new Date().toISOString();
    const sourceId = `taxpay-${crypto.randomUUID()}`;
    db.insert(taxPayments)
      .values({
        ...values,
        sourceId,
        createdAt: now,
        createdBy: actor?.userSourceId ?? null,
        updatedAt: now,
      })
      .run();
    return getTaxPayment(db, sourceId);
  });
}

export function updateTaxPayment(
  db: DatabaseClient,
  sourceId: string,
  input: TaxPaymentInput,
): TaxPayment {
  return inTransaction(db, () => {
    const existing = loadRow(db, sourceId);
    assertTransactionUnlocked(db, "taxPayments", sourceId);
    const values = normalize(db, input, existing);
    assertDateUnlocked(db, values.date);
    const decimals = moneyDecimals(existing.currencyCode);
    assertRecordUpdatable(
      db,
      "taxPayments",
      sourceId,
      {
        amount: formatMinor(existing.amountMinor, decimals),
        date: existing.date,
        currencyCode: existing.currencyCode,
      },
      {
        amount: formatMinor(values.amountMinor, moneyDecimals(values.currencyCode)),
        date: values.date,
        currencyCode: values.currencyCode,
      },
    );
    db.update(taxPayments)
      .set({ ...values, updatedAt: new Date().toISOString() })
      .where(eq(taxPayments.sourceId, sourceId))
      .run();
    if (
      existing.amountMinor !== values.amountMinor ||
      existing.currencyCode.toUpperCase() !== values.currencyCode.toUpperCase()
    ) {
      unmatchEditedRecord(db, "taxPayments", sourceId);
    }
    return getTaxPayment(db, sourceId);
  });
}

/** Deletes a tax payment. A bank transaction matched to it goes back to unmatched. */
export function deleteTaxPayment(db: DatabaseClient, sourceId: string): { deleted: true } {
  return inTransaction(db, () => {
    loadRow(db, sourceId);
    assertTransactionUnlocked(db, "taxPayments", sourceId);
    assertRecordDeletable(db, "taxPayments", sourceId);
    unmatchFromOthers(db, "tax_payment", sourceId);
    for (const id of transactionsMatchedTo(db, "tax_payment", sourceId)) {
      assertTransactionUnlocked(db, "bankTransactions", id);
      db.delete(bankTransactionMatches)
        .where(eq(bankTransactionMatches.bankTransactionSourceId, id))
        .run();
      db.update(bankTransactions)
        .set({ status: "unmatched" })
        .where(eq(bankTransactions.sourceId, id))
        .run();
    }
    db.delete(taxPayments).where(eq(taxPayments.sourceId, sourceId)).run();
    return { deleted: true as const };
  });
}
