/**
 * Client statement of account (FreshBooks: Clients → Generate Statement, and the Account Statement
 * report): one ledger of a client's invoices, payments and credits for a period, with the balance
 * brought forward from before it. The printable page, the PDF, the emailed PDF, the in-app modal and
 * its CSV export all use this one computation, so they always agree.
 *
 * How each record moves the balance the client owes:
 *  - an invoice (not a draft) adds its total;
 *  - a payment received subtracts its amount, all of it: an overpayment is money received too;
 *  - a refund of a payment adds its amount on the day it was made. The payment stays at what was
 *    received, so a statement up to an earlier day never changes;
 *  - a credit note subtracts its amount when it is issued;
 *  - an Overpayment credit is listed for information only: its money is already in the payment
 *    that overpaid, so subtracting it again would count it twice;
 *  - except an online payment that arrived for an invoice deleted meanwhile, kept as the client's
 *    credit with no payment record (src/server/payments/unapplied-payment.ts), or a payment recorded
 *    with no invoice, kept as credit the same way (#1407): that credit is the money received, so it
 *    is listed as a payment;
 *  - applying a credit to an invoice (a payment made from credit) moves credit the statement
 *    already counted, so it isn't listed;
 *  - a refund of a credit (money paid back to the client) adds its amount.
 *
 * A statement is in one currency. The client's own currency comes first; records in other
 * currencies get a statement (a section) of their own: computeClientStatements.
 */
import {
  creditRefunds,
  isCreditApplicationPayment,
  isCreditFundingPayment,
  isOverpaymentCreditType,
  overpaymentInvoiceSourceId,
} from "./credits";
import type { Translate } from "./document-i18n";
import { isRealIsoDate } from "./iso-date";
import { currencyMinor, formatCurrencyMinor } from "./money";
import { overpaymentSteps } from "./overpayment";

export type StatementInvoiceInput = {
  sourceId: string;
  invoiceNumber?: string | null;
  createDate?: string | null;
  dueDate?: string | null;
  amount?: string | number | null;
  description?: string | null;
  currencyCode?: string | null;
  status?: string | null;
  v3Status?: string | null;
  visibilityState?: number | null;
};

export type StatementPaymentInput = {
  sourceId: string;
  invoiceSourceId?: string | null;
  date?: string | null;
  amount?: string | number | null;
  type?: string | null;
  note?: string | null;
  currencyCode?: string | null;
  fromCredit?: boolean | null;
  creditNoteSourceId?: string | null;
  visibilityState?: number | null;
  /** Of a refunded online payment: what came in (`amount` is what is left), and its refunds. */
  received?: number;
  refunds?: Array<{ date: string; amount: number }>;
};

export type StatementCreditInput = {
  sourceId: string;
  creditNumber?: string | null;
  creditType?: string | null;
  date?: string | null;
  amount?: string | number | null;
  description?: string | null;
  notes?: string | null;
  currencyCode?: string | null;
  status?: string | null;
  v3Status?: string | null;
  visibilityState?: number | null;
  rawJson?: unknown;
};

export type StatementRowKind =
  | "invoice"
  | "payment"
  | "payment_refund"
  | "credit_note"
  | "overpayment_credit"
  | "credit_refund";

export type StatementRow = {
  date: string;
  kind: StatementRowKind;
  /** The invoice or credit number (a payment: its invoice's number, when it has one). */
  number: string | null;
  /**
   * The invoice the row is (an invoice) or pays (a payment), for the Invoice # link: its id, or
   * null when there is none (FreshBooks links the Invoice # on a statement, #968).
   */
  invoiceSourceId: string | null;
  /** An invoice's due date (YYYY-MM-DD): FreshBooks' Invoice Due column (#968). Null on other rows. */
  dueDate: string | null;
  /** Payment method (payments only). */
  method: string | null;
  /** Text the business typed (invoice description, payment note, credit description). */
  description: string;
  /**
   * What the row adds to the balance, in minor units of the statement's currency (every `*Minor`
   * here): cents, or fils for KWD and the other three-decimal currencies (#481). Format them with
   * formatCurrencyMinor(minor, statement.currency).
   */
  chargeMinor: number;
  /** What the row takes off the balance, in minor units. */
  creditMinor: number;
  /** An Overpayment credit's amount, shown for information (it doesn't move the balance). */
  infoMinor: number;
  /** The balance after this row, in minor units. */
  balanceMinor: number;
};

export type ClientStatement = {
  currency: string;
  /** The period (YYYY-MM-DD); null when open-ended. */
  start: string | null;
  end: string | null;
  /** Balance brought forward from before `start`. */
  openingMinor: number;
  rows: StatementRow[];
  /** Invoiced in the period. */
  invoicedMinor: number;
  /** Payments received in the period. */
  paidMinor: number;
  /** Payments refunded in the period. */
  refundedMinor: number;
  /** Credit notes issued in the period, less credit refunded. */
  creditedMinor: number;
  /** Balance at the end of the period: what the client owes (negative: credit in their favour). */
  closingMinor: number;
  /**
   * Unused client credit (credit notes, prepayments and overpayment credits not yet applied or
   * refunded) as of `end` (or all-time when `end` is null), in this statement's currency.
   * Matches the Credit Balance report on that date (#1022).
   */
  creditBalanceMinor: number;
};

const ORDER: Record<StatementRowKind, number> = {
  invoice: 0,
  payment: 1,
  credit_note: 2,
  overpayment_credit: 3,
  credit_refund: 4,
  payment_refund: 4,
};

const isDraft = (r: { status?: string | null; v3Status?: string | null }) =>
  (r.status ?? "").toLowerCase() === "draft" || (r.v3Status ?? "").toLowerCase() === "draft";
const isDeleted = (r: { visibilityState?: number | null }) => (r.visibilityState ?? 0) === 1;
const day = (d: string | null | undefined) => (d ?? "").slice(0, 10);

/** A YYYY-MM-DD date, or null for anything else. */
export function statementDate(value: unknown): string | null {
  const s = typeof value === "string" ? value.trim() : "";
  return isRealIsoDate(s) ? s : null;
}

/** The payment a credit holds because no invoice took it (online, or recorded on account), or null. */
function unappliedPaymentOf(
  cn: StatementCreditInput,
): { gateway: string | null; invoiceNumber: string | null } | null {
  const raw =
    cn.rawJson && typeof cn.rawJson === "object" ? (cn.rawJson as Record<string, any>) : {};
  const onAccount = raw.payment_on_account;
  if (onAccount && typeof onAccount === "object")
    return {
      gateway: typeof onAccount.type === "string" ? onAccount.type : null,
      invoiceNumber: null,
    };
  const u = raw.unapplied_payment;
  if (!u || typeof u !== "object") return null;
  return {
    gateway: typeof u.gateway === "string" ? u.gateway : null,
    invoiceNumber: u.invoice_number != null ? String(u.invoice_number) : null,
  };
}

const isRealDate = (s: string) => {
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};

/**
 * Why a statement period can't be used, or null when it can: each date given must be a real
 * YYYY-MM-DD date, and the start can't be after the end. Empty dates mean "no limit".
 */
export function statementPeriodProblem(
  start: string | null | undefined,
  end: string | null | undefined,
): string | null {
  const given = (v: string | null | undefined) => (v ?? "").trim();
  for (const [label, value] of [
    ["start", given(start)],
    ["end", given(end)],
  ] as const) {
    if (!value) continue;
    if (!statementDate(value) || !isRealDate(value))
      return `The ${label} date "${value.slice(0, 40)}" isn't a real date. Use YYYY-MM-DD.`;
  }
  if (given(start) && given(end) && given(start) > given(end))
    return "The start date is after the end date.";
  return null;
}

/** A payment made by applying a credit (it moves credit the statement already counted). */
export function isCreditApplication(p: StatementPaymentInput): boolean {
  return isCreditApplicationPayment(p);
}

export function computeClientStatement(input: {
  currency: string;
  /** The currency of records stored without one (the client's own); default `currency`. */
  defaultCurrency?: string | null;
  start?: string | null;
  end?: string | null;
  invoices: StatementInvoiceInput[];
  payments: StatementPaymentInput[];
  credits: StatementCreditInput[];
}): ClientStatement {
  const currency = input.currency.toUpperCase();
  const start = statementDate(input.start);
  const end = statementDate(input.end);
  const fallback = (input.defaultCurrency || currency).toUpperCase();
  const inCurrency = (c: string | null | undefined) => (c || fallback).toUpperCase() === currency;

  const invoiceNumbers = new Map<string, string>();
  const invoiceById = new Map<string, StatementInvoiceInput>();
  const liveInvoices = new Set(
    input.invoices.filter((inv) => !isDeleted(inv) && !isDraft(inv)).map((inv) => inv.sourceId),
  );
  const all: Array<Omit<StatementRow, "balanceMinor">> = [];
  for (const inv of input.invoices) {
    invoiceById.set(inv.sourceId, inv);
    invoiceNumbers.set(inv.sourceId, inv.invoiceNumber || inv.sourceId);
    if (isDeleted(inv) || isDraft(inv) || !inCurrency(inv.currencyCode)) continue;
    all.push({
      date: day(inv.createDate),
      kind: "invoice",
      number: inv.invoiceNumber || inv.sourceId,
      invoiceSourceId: inv.sourceId,
      dueDate: statementDate(day(inv.dueDate)),
      method: null,
      description: inv.description ?? "",
      chargeMinor: currencyMinor(inv.amount, currency),
      creditMinor: 0,
      infoMinor: 0,
    });
  }
  for (const p of input.payments) {
    if (
      isDeleted(p) ||
      !inCurrency(p.currencyCode) ||
      isCreditApplication(p) ||
      isCreditFundingPayment(p)
    )
      continue;
    const amount = currencyMinor(p.received ?? p.amount, currency);
    if (amount === 0) continue;
    const row = {
      number: p.invoiceSourceId
        ? (invoiceNumbers.get(p.invoiceSourceId) ?? p.invoiceSourceId)
        : null,
      // Only an invoice the statement knows (not deleted) is linked.
      invoiceSourceId:
        p.invoiceSourceId && liveInvoices.has(p.invoiceSourceId) ? p.invoiceSourceId : null,
      dueDate: null,
      infoMinor: 0,
    };
    all.push({
      ...row,
      date: day(p.date),
      kind: "payment",
      method: p.type || null,
      description: p.note ?? "",
      chargeMinor: 0,
      creditMinor: amount,
    });
    for (const refund of p.refunds ?? [])
      all.push({
        ...row,
        date: day(refund.date),
        kind: "payment_refund",
        method: null,
        description: "",
        chargeMinor: currencyMinor(refund.amount, currency),
        creditMinor: 0,
      });
  }
  for (const cn of input.credits) {
    if (isDeleted(cn) || isDraft(cn) || !inCurrency(cn.currencyCode)) continue;
    const overpayment = isOverpaymentCreditType(cn.creditType);
    const amount = currencyMinor(cn.amount, currency);
    const number = cn.creditNumber || cn.sourceId;
    const fromInvoice = overpayment ? overpaymentInvoiceSourceId(cn) : null;
    const unapplied = unappliedPaymentOf(cn);
    if (unapplied) {
      // Money that arrived for a deleted invoice: received, like any payment.
      all.push({
        date: day(cn.date),
        kind: "payment",
        number: unapplied.invoiceNumber,
        invoiceSourceId: null,
        dueDate: null,
        method: unapplied.gateway,
        description: cn.description || cn.notes || "",
        chargeMinor: 0,
        creditMinor: amount,
        infoMinor: 0,
      });
    } else
      all.push({
        date: day(cn.date),
        kind: overpayment ? "overpayment_credit" : "credit_note",
        number,
        invoiceSourceId: null,
        dueDate: null,
        method: null,
        description:
          cn.description ||
          cn.notes ||
          (fromInvoice ? `#${invoiceNumbers.get(fromInvoice) ?? fromInvoice}` : ""),
        chargeMinor: 0,
        creditMinor: overpayment ? 0 : amount,
        infoMinor: overpayment ? amount : 0,
      });
    for (const refund of creditRefunds(cn.rawJson)) {
      const refunded = currencyMinor(refund.amount, currency);
      if (refunded <= 0) continue;
      all.push({
        date: day(refund.date),
        kind: "credit_refund",
        number,
        invoiceSourceId: null,
        dueDate: null,
        method: refund.method ?? null,
        description: refund.note ?? "",
        chargeMinor: refunded,
        creditMinor: 0,
        infoMinor: 0,
      });
    }
  }
  all.sort((a, b) => a.date.localeCompare(b.date) || ORDER[a.kind] - ORDER[b.kind]);

  let openingMinor = 0;
  let balance = 0;
  let invoicedMinor = 0;
  let paidMinor = 0;
  let refundedMinor = 0;
  let creditedMinor = 0;
  const rows: StatementRow[] = [];
  for (const e of all) {
    if (start && e.date < start) {
      openingMinor += e.chargeMinor - e.creditMinor;
      continue;
    }
    if (end && e.date > end) continue;
    if (rows.length === 0) balance = openingMinor;
    balance += e.chargeMinor - e.creditMinor;
    if (e.kind === "invoice") invoicedMinor += e.chargeMinor;
    else if (e.kind === "payment") paidMinor += e.creditMinor;
    else if (e.kind === "payment_refund") refundedMinor += e.chargeMinor;
    else if (e.kind === "credit_note") creditedMinor += e.creditMinor;
    else if (e.kind === "credit_refund") creditedMinor -= e.chargeMinor;
    rows.push({ ...e, balanceMinor: balance });
  }
  // Unused client credit as of `end` (or all-time when open-ended), matching the Credit Balance
  // report (#1022): credit notes, prepayments and overpayment credits less credit applications
  // and refunds dated on or before `end`, in this statement's currency.
  const onOrBeforeEnd = (d: string) => Boolean(d) && (!end || d <= end);
  const paymentsByInvoice = new Map<string, StatementPaymentInput[]>();
  for (const p of input.payments) {
    if (isDeleted(p) || !p.invoiceSourceId) continue;
    const list = paymentsByInvoice.get(p.invoiceSourceId) ?? [];
    list.push(p);
    paymentsByInvoice.set(p.invoiceSourceId, list);
  }
  let creditBalanceMinor = 0;
  for (const cn of input.credits) {
    const overpayment = isOverpaymentCreditType(cn.creditType);
    // An overpayment credit is removed when refunds use it up, but it was there until they did.
    const removed = isDeleted(cn);
    if ((removed && !overpayment) || isDraft(cn) || !inCurrency(cn.currencyCode)) continue;
    const cnDate = day(cn.date);
    if (!cnDate) continue;
    const amount = removed ? 0 : currencyMinor(cn.amount, currency);
    if (overpayment) {
      const invId = overpaymentInvoiceSourceId(cn);
      const inv = invId ? invoiceById.get(invId) : undefined;
      const steps =
        inv && !isDeleted(inv) && inCurrency(inv.currencyCode)
          ? overpaymentSteps(
              currencyMinor(inv.amount, currency),
              amount,
              (paymentsByInvoice.get(inv.sourceId) ?? []).flatMap((p) => [
                {
                  date: day(p.date) || cnDate,
                  minor: currencyMinor(p.received ?? p.amount, currency),
                },
                ...(p.refunds ?? []).map((r) => ({
                  date: day(r.date),
                  minor: -currencyMinor(r.amount, currency),
                })),
              ]),
            )
          : [];
      let arMinor = 0;
      for (const step of steps) {
        arMinor += step.minor;
        if (onOrBeforeEnd(step.date)) creditBalanceMinor += step.minor;
      }
      const cashPart = amount - arMinor;
      if (cashPart > 0 && onOrBeforeEnd(cnDate)) creditBalanceMinor += cashPart;
    } else if (onOrBeforeEnd(cnDate)) {
      creditBalanceMinor += amount;
    }
    for (const refund of removed ? [] : creditRefunds(cn.rawJson)) {
      const rDate = day(refund.date);
      const refunded = currencyMinor(refund.amount, currency);
      if (refunded > 0 && onOrBeforeEnd(rDate)) creditBalanceMinor -= refunded;
    }
  }
  for (const p of input.payments) {
    if (isDeleted(p) || !inCurrency(p.currencyCode) || !isCreditApplication(p)) continue;
    if (!onOrBeforeEnd(day(p.date))) continue;
    creditBalanceMinor -= currencyMinor(p.amount, currency);
  }

  return {
    currency,
    start,
    end,
    openingMinor,
    rows,
    invoicedMinor,
    paidMinor,
    refundedMinor,
    creditedMinor,
    closingMinor: openingMinor + invoicedMinor - paidMinor + refundedMinor - creditedMinor,
    creditBalanceMinor,
  };
}

type StatementInput = Parameters<typeof computeClientStatement>[0];

/**
 * A statement per currency the client has records in: the client's own currency first (always),
 * then each other currency with activity or a balance in the period, alphabetically. FreshBooks
 * shows a balance per currency for a client billed in several.
 */
export function computeClientStatements(input: StatementInput): ClientStatement[] {
  const main = input.currency.toUpperCase();
  const others = statementCurrencies(input)
    .slice(1)
    .map((currency) => computeClientStatement({ ...input, currency, defaultCurrency: main }))
    .filter((st) => st.rows.length > 0 || st.openingMinor !== 0 || st.creditBalanceMinor !== 0);
  return [computeClientStatement(input), ...others];
}

/**
 * The currencies a client's statement can be in (its Currency filter, #968): the client's own
 * first, always, then each other currency they were invoiced, paid or credited in, alphabetically.
 */
export function statementCurrencies(input: StatementInput): string[] {
  const main = input.currency.toUpperCase();
  const used = new Set<string>();
  const note = (c: string | null | undefined, r: { visibilityState?: number | null }) => {
    if (!isDeleted(r) && c) used.add(c.toUpperCase());
  };
  for (const inv of input.invoices) if (!isDraft(inv)) note(inv.currencyCode, inv);
  for (const p of input.payments) note(p.currencyCode, p);
  for (const cn of input.credits) if (!isDraft(cn)) note(cn.currencyCode, cn);
  used.delete(main);
  return [main, ...[...used].sort()];
}

/** Strings a statement row needs, so the server (any client language) and the app share labels. */
export type StatementLabels = {
  invoiceNo: (number: string) => string;
  payment: string;
  paymentRefund: string;
  creditNoteNo: (number: string) => string;
  overpaymentCreditNo: (number: string) => string;
  creditRefundNo: (number: string) => string;
  appliedToInvoice: (number: string) => string;
  paymentReceived: string;
};

/** Statement labels in a document language. */
export function statementLabelsFor(T: Translate): StatementLabels {
  return {
    invoiceNo: (number) => T("invoiceNo", { number }),
    payment: T("payment"),
    paymentRefund: T("paymentRefund"),
    creditNoteNo: (number) => T("creditNoteNo", { number }),
    overpaymentCreditNo: (number) => T("overpaymentCreditNo", { number }),
    creditRefundNo: (number) => T("creditRefundNo", { number }),
    appliedToInvoice: (number) => T("appliedToInvoice", { number }),
    paymentReceived: T("paymentReceived"),
  };
}

/** The row's document label ("Invoice #0001", "Payment (Check)", "Overpayment credit #0003"…). */
export function statementRowLabel(row: StatementRow, L: StatementLabels): string {
  const n = row.number ?? "";
  switch (row.kind) {
    case "invoice":
      return L.invoiceNo(n);
    case "payment":
      return row.method ? `${L.payment} (${row.method})` : L.payment;
    case "payment_refund":
      return L.paymentRefund;
    case "credit_note":
      return L.creditNoteNo(n);
    case "overpayment_credit":
      return L.overpaymentCreditNo(n);
    case "credit_refund":
      return L.creditRefundNo(n);
  }
}

/** The row's description, with a fallback when the business didn't type one. */
export function statementRowDescription(row: StatementRow, L: StatementLabels): string {
  if (row.description) return row.description;
  if (row.kind === "payment")
    return row.number ? L.appliedToInvoice(row.number) : L.paymentReceived;
  if (row.kind === "payment_refund" && row.number) return L.invoiceNo(row.number);
  return "";
}

/** Joins a name and a sentence without doubling a period ("Acme Inc." + "." → "Acme Inc."). */
export function endSentence(text: string): string {
  const t = text.trimEnd();
  return /[.!?]$/.test(t) ? t : `${t}.`;
}

export const STATEMENT_CSV_COLUMNS = [
  "Date",
  "Document",
  "Invoice Due",
  "Description",
  "Amount",
  "Payment / Credit",
  "Balance",
];

/** CSV rows for a client statement export, including Balance Due and Credit Balance (#1022). */
export function statementCsvRows(
  st: ClientStatement,
  t: Translate,
  fallbackDate: string,
): Array<Record<string, unknown>> {
  const L = statementLabelsFor(t);
  // Minor units of the statement's currency: cents, or fils for KWD (#481).
  const amount = (minor: number) => formatCurrencyMinor(minor, st.currency);
  const rows: Array<Record<string, unknown>> = [];
  if (st.start) {
    rows.push({
      Date: st.start,
      Document: t("openingBalance"),
      Balance: amount(st.openingMinor),
    });
  }
  for (const r of st.rows) {
    rows.push({
      Date: r.date,
      Document: statementRowLabel(r, L),
      "Invoice Due": r.dueDate ?? "",
      Description: statementRowDescription(r, L),
      Amount: r.chargeMinor > 0 ? amount(r.chargeMinor) : "",
      // An Overpayment credit is shown in brackets, as on the statement: it doesn't move the balance.
      "Payment / Credit":
        r.creditMinor > 0
          ? amount(r.creditMinor)
          : r.infoMinor > 0
            ? `(${amount(r.infoMinor)})`
            : "",
      Balance: amount(r.balanceMinor),
    });
  }
  const endDate = st.end ?? fallbackDate;
  rows.push({
    Date: endDate,
    Document: `${t("balanceDue")} (${st.currency})`,
    Balance: amount(st.closingMinor),
  });
  if (st.creditBalanceMinor !== 0) {
    rows.push({
      Date: endDate,
      Document: `${t("creditBalance")} (${st.currency})`,
      Balance: amount(st.creditBalanceMinor),
    });
  }
  return rows;
}
