import { invalidDateMessage, isRealIsoDay } from "../../shared/iso-date";
import { parseScaled } from "../../shared/money";
import { z } from "zod";
import {
  MAX_LINE_DESCRIPTION_LENGTH,
  MAX_LINES_ROW_BYTES,
  utf8ByteLength,
} from "../../shared/text-limits";

/**
 * Input validation for the generic resource API (create/update). It checks the shape of
 * the common fields every resource shares (dates, currency codes, money and quantity
 * values, line items) before anything is written, so a malformed request fails with a
 * clear 400 instead of half-writing a document. Unknown fields pass through untouched;
 * each resource handler still applies its own defaults.
 */

const isBlank = (v: unknown) => v === undefined || v === null || v === "";

/** A number, text that is one, or a money object holding either. */
const numberOr = (text: z.ZodString) =>
  z.union([
    z.number().finite(),
    text,
    z.object({ amount: z.union([z.number().finite(), text]) }).passthrough(),
  ]);

const numeric = numberOr(
  z
    .string()
    .trim()
    .regex(/^-?\d+(\.\d+)?$/, "must be a number"),
);

/**
 * A percent, for fields that were never checked. Text the writers can't read ("12,5", "5%") would be
 * saved as 0, so it is refused; what they do read (".5", "5.", blank for none) stays accepted.
 */
const looseNumber = numberOr(
  z.string().refine((s) => !s.trim() || parseScaled(s) !== null, "must be a number"),
);

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/, "must be a date (YYYY-MM-DD)")
  .refine(isRealIsoDay, { error: (iss) => invalidDateMessage(String(iss.input)) });

/** A start a time entry can be saved with: a real YYYY-MM-DD day, alone or in an ISO timestamp. */
export const isEntryStart = (v: string): boolean =>
  isoDate.safeParse(v).success && !Number.isNaN(Date.parse(v));

const currency = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{3}$/, "must be a 3-letter ISO 4217 currency code");

const optional = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (isBlank(v) ? undefined : v), schema.optional());

/**
 * Size limits for text and rows written through the resource API (docs/limits.md). They are far above
 * what real invoices, imports and time billing produce, and keep one record from holding enough text
 * or rows to stall the business's database while it is read.
 */
export const MAX_DOCUMENT_NUMBER_LENGTH = 100;
/** Names, vendors, emails, titles, references and other one-line fields. */
export const MAX_SHORT_TEXT_LENGTH = 500;
/** A line's name (an item, or a project and service from billed time). */
export const MAX_LINE_NAME_LENGTH = 1_000;
/** Notes, terms and descriptions. */
export const MAX_LONG_TEXT_LENGTH = 100_000;
/** A line's description: far longer, for grouped time billing (src/shared/text-limits.ts). */
export { MAX_LINE_DESCRIPTION_LENGTH, MAX_LINES_ROW_BYTES };
export const MAX_RESOURCE_LINES = 5_000;
export const MAX_TOTAL_OCCURRENCES = 1_000;

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/**
 * A text field as the write will store it: the writers turn whatever is sent into text with
 * String(), so a list or number is measured the same way (["x…"] is stored as x…). Objects that the
 * writers read fields from (an invoice's `email` settings) count as their own text only when they
 * are lists.
 */
const asStoredText = (v: unknown): string | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return String(v);
  if (Array.isArray(v)) return String(v);
  return undefined;
};

const maxText = (max: number) =>
  z.preprocess(asStoredText, z.string().max(max, `must be at most ${max} characters`).optional());

const documentNumber = z.preprocess(
  asStoredText,
  z
    .string()
    .trim()
    .max(MAX_DOCUMENT_NUMBER_LENGTH, `must be at most ${MAX_DOCUMENT_NUMBER_LENGTH} characters`)
    .refine((s) => !CONTROL_CHAR_RE.test(s), "cannot contain control characters")
    .optional(),
);

const totalOccurrencesField = z.preprocess(
  (v) => (isBlank(v) ? undefined : typeof v === "string" ? Number(v) : v),
  z
    .number()
    .finite()
    .min(0, `must be between 0 and ${MAX_TOTAL_OCCURRENCES}`)
    .max(MAX_TOTAL_OCCURRENCES, `must be between 0 and ${MAX_TOTAL_OCCURRENCES}`)
    .optional(),
);

const SHORT_TEXT_FIELDS = [
  "vendor",
  "vendor_name",
  "vendorName",
  "tname",
  "categoryName",
  "category_name",
  "sourceName",
  "source",
  "sku",
  "code",
  "taxNumber",
  "tax_number",
  "name",
  "fname",
  "lname",
  "firstName",
  "lastName",
  "first_name",
  "last_name",
  "organization",
  "companyName",
  "company_name",
  "email",
  "phone",
  "title",
  "category",
  "poNumber",
  "po_number",
  "taxName1",
  "taxName2",
  "tax_name1",
  "tax_name2",
  "tax_name_1",
  "tax_name_2",
  "accountName",
  "account_name",
  "reference",
] as const;

const DOCUMENT_NUMBER_FIELDS = [
  "invoiceNumber",
  "invoice_number",
  "estimateNumber",
  "estimate_number",
  "creditNumber",
  "credit_number",
  "billNumber",
  "bill_number",
  "number",
  "profileNumber",
  "profile_number",
] as const;

const LONG_TEXT_FIELDS = [
  "notes",
  "note",
  "terms",
  "description",
  "memo",
  "comment",
  "comments",
] as const;

const DATE_FIELDS = [
  "date",
  "createDate",
  "create_date",
  "dueDate",
  "due_date",
  "issueDate",
  "issue_date",
  "userEnteredDate",
  "startDate",
  "endDate",
  "nextDate",
  "datePaid",
] as const;

const MONEY_FIELDS = [
  "amount",
  "rate",
  "unitCost",
  "unit_cost",
  "qty",
  "quantity",
  "discountValue",
  "discount_value",
  "discountTotal",
  "discount_total",
  "taxPercent1",
  "taxPercent2",
  "taxRate1",
  "taxRate2",
  "taxAmount1",
  "taxAmount2",
  "duration",
] as const;

/** Percents the writers read from a record. */
const PERCENT_FIELDS = [
  "discountPercent",
  "discount_percent",
  "depositPercent",
  "depositPercentage",
  "markupPercent",
  "markup_percent",
  "taxPercent",
  "tax_percent",
  "tax_percent1",
] as const;

/** The names a line's tax rate and unit price are read under, besides those in lineSchema. */
const LINE_NUMBER_FIELDS = [
  "taxPercent1",
  "taxPercent2",
  "tax_percent1",
  "tax_percent2",
  "tax_rate_1",
  "tax_rate_2",
  "taxPercent",
  "tax_percent",
  "unitCostAmount",
] as const;

const lineSchema = z
  .object({
    name: maxText(MAX_LINE_NAME_LENGTH),
    description: maxText(MAX_LINE_DESCRIPTION_LENGTH),
    category: maxText(MAX_SHORT_TEXT_LENGTH),
    sku: maxText(MAX_SHORT_TEXT_LENGTH),
    notes: maxText(MAX_LONG_TEXT_LENGTH),
    note: maxText(MAX_LONG_TEXT_LENGTH),
    memo: maxText(MAX_LONG_TEXT_LENGTH),
    taxName1: maxText(MAX_SHORT_TEXT_LENGTH),
    taxName2: maxText(MAX_SHORT_TEXT_LENGTH),
    tax_name1: maxText(MAX_SHORT_TEXT_LENGTH),
    tax_name2: maxText(MAX_SHORT_TEXT_LENGTH),
    tax_name_1: maxText(MAX_SHORT_TEXT_LENGTH),
    tax_name_2: maxText(MAX_SHORT_TEXT_LENGTH),
    qty: optional(numeric),
    quantity: optional(numeric),
    unitCost: optional(numeric),
    unit_cost: optional(numeric),
    rate: optional(numeric),
    amount: optional(numeric),
    taxRate1: optional(numeric),
    taxRate2: optional(numeric),
    taxAmount1: optional(numeric),
    taxAmount2: optional(numeric),
    debit: optional(numeric),
    credit: optional(numeric),
    ...Object.fromEntries(LINE_NUMBER_FIELDS.map((k) => [k, optional(looseNumber)])),
  })
  .passthrough();

const bodySchema = z
  .object({
    ...Object.fromEntries(SHORT_TEXT_FIELDS.map((k) => [k, maxText(MAX_SHORT_TEXT_LENGTH)])),
    ...Object.fromEntries(DOCUMENT_NUMBER_FIELDS.map((k) => [k, documentNumber])),
    ...Object.fromEntries(LONG_TEXT_FIELDS.map((k) => [k, maxText(MAX_LONG_TEXT_LENGTH)])),
    ...Object.fromEntries(DATE_FIELDS.map((k) => [k, optional(isoDate)])),
    ...Object.fromEntries(MONEY_FIELDS.map((k) => [k, optional(numeric)])),
    ...Object.fromEntries(PERCENT_FIELDS.map((k) => [k, optional(looseNumber)])),
    // FreshBooks' shape, { rate, type }; a plain `discount` isn't read.
    discount: z.preprocess(
      (v) => (typeof v === "object" && v !== null && "rate" in v ? v : undefined),
      z
        .object({ rate: optional(looseNumber) })
        .passthrough()
        .optional(),
    ),
    totalOccurrences: totalOccurrencesField,
    total_occurrences: totalOccurrencesField,
    numberOfInvoices: totalOccurrencesField,
    currencyCode: optional(currency),
    currency_code: optional(currency),
    lines: optional(
      z
        .array(lineSchema)
        .max(MAX_RESOURCE_LINES, `cannot have more than ${MAX_RESOURCE_LINES} lines`),
    ),
  })
  .passthrough();

const taxNameOf = (v: unknown): string => (typeof v === "string" ? v.trim().toLowerCase() : "");

/**
 * True when a record or line names the same tax in both tax slots (QST + QST charges it twice).
 * FreshBooks only lets each tax be picked once per line.
 */
export function hasDuplicateTax(row: Record<string, unknown>): boolean {
  const a = taxNameOf(row.taxName1 ?? row.tax_name1 ?? row.tax_name_1);
  const b = taxNameOf(row.taxName2 ?? row.tax_name2 ?? row.tax_name_2);
  return a !== "" && a === b;
}

/** Other names the writers accept for a document's lines (recurring templates, journal entries). */
const LINE_ALIASES = ["linesJson", "lines_json", "details", "entries"] as const;

/** The lines sent under another name (a list, or a JSON string of one), if any. */
function linesFromAlias(body: Record<string, unknown>): unknown[] | undefined {
  for (const key of LINE_ALIASES) {
    let sent = body[key];
    if (typeof sent === "string") {
      try {
        sent = JSON.parse(sent);
      } catch {
        continue;
      }
    }
    if (Array.isArray(sent)) return sent;
  }
  return undefined;
}

/** Refuses lines whose stored JSON would push the document's lines row past its byte budget. */
export function assertLinesRowFits(lines: unknown[]): void {
  const bytes = utf8ByteLength(JSON.stringify(lines));
  if (bytes > MAX_LINES_ROW_BYTES)
    throw Object.assign(
      new Error(
        `Invalid input: lines: the lines are too large to save (${bytes} bytes; the limit is ${MAX_LINES_ROW_BYTES} bytes). Shorten a line description.`,
      ),
      { status: 400 },
    );
}

/** Throws an Error (mapped to HTTP 400 by the routes) describing every invalid field. */
export function validateResourceBody(input: Record<string, unknown>): void {
  const aliasLines = input.lines === undefined ? linesFromAlias(input) : undefined;
  const body = aliasLines ? { ...input, lines: aliasLines } : input;
  const result = bodySchema.safeParse(body);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`);
    throw new Error(`Invalid input: ${problems.join("; ")}`);
  }
  if (hasDuplicateTax(body))
    throw new Error(
      "Invalid input: the same tax can't be charged twice. Pick a different second tax.",
    );
  if (Array.isArray(body.lines)) {
    assertLinesRowFits(body.lines);
    body.lines.forEach((line, i) => {
      if (line && typeof line === "object" && hasDuplicateTax(line as Record<string, unknown>))
        throw new Error(
          `Invalid input: line ${i + 1} has the same tax twice. Pick a different second tax.`,
        );
    });
  }
}
