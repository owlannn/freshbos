/**
 * Client credits shared by the server and the browser.
 *
 * FreshBooks has two kinds of client credit:
 *  - Credit notes (goodwill, refunds, service credits): a reduction of sales.
 *  - Overpayments: money the client paid above an invoice's total. It is not income; it sits as a
 *    liability (customer credits) until it is applied to another invoice or refunded.
 *
 * An overpayment credit is created and kept in sync by the server, one per invoice. Its raw_json
 * names the invoice under `overpayment_invoice_source_id`. Refunds of any credit are kept in its
 * raw_json under `refunds`.
 */

import { toThousandths } from "./money";

export const OVERPAYMENT_CREDIT_TYPE = "overpayment";
export const OVERPAYMENT_INVOICE_KEY = "overpayment_invoice_source_id";

export type CreditRefund = {
  id: string;
  amount: string;
  date: string;
  method?: string | null;
  note?: string | null;
  createdAt?: string | null;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

function parseRaw(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return isRecord(raw) ? raw : {};
}

/** True for FreshBooks' "Overpayment" credit type (any spelling FreshBooks or a user used). */
export function isOverpaymentCreditType(type: unknown): boolean {
  const t = String(type ?? "")
    .trim()
    .toLowerCase()
    .replaceAll(/[\s_-]+/g, "");
  return t === "overpayment" || t === "overpaid";
}

/** True for FreshBooks' "Prepayment" credit type: money a client paid before there was an invoice. */
export function isPrepaymentCreditType(type: unknown): boolean {
  return (
    String(type ?? "")
      .trim()
      .toLowerCase()
      .replaceAll(/[\s_-]+/g, "") === "prepayment"
  );
}

/**
 * True for a credit that is money the client paid (an overpayment or a prepayment), held as a
 * Client Credits liability until it pays an invoice or is refunded. Any other credit is a credit
 * note: a reduction of sales.
 */
export function isMoneyOnAccountCreditType(type: unknown): boolean {
  return isOverpaymentCreditType(type) || isPrepaymentCreditType(type);
}

/** The invoice an overpayment credit came from, or null (not an overpayment, or not linked). */
export function overpaymentInvoiceSourceId(credit: {
  creditType?: unknown;
  rawJson?: unknown;
}): string | null {
  const raw = parseRaw(credit.rawJson);
  if (!isOverpaymentCreditType(credit.creditType ?? raw.credit_type)) return null;
  const v = raw[OVERPAYMENT_INVOICE_KEY];
  return v === undefined || v === null || v === "" ? null : String(v);
}

/** Refunds recorded against a credit, oldest first. */
export function creditRefunds(rawJson: unknown): CreditRefund[] {
  const list = parseRaw(rawJson).refunds;
  if (!Array.isArray(list)) return [];
  return list
    .filter(isRecord)
    .map((r) => ({
      id: String(r.id ?? ""),
      amount: String(r.amount ?? "0"),
      date: String(r.date ?? ""),
      method: r.method === undefined || r.method === null ? null : String(r.method),
      note: r.note === undefined || r.note === null ? null : String(r.note),
      createdAt: r.createdAt === undefined || r.createdAt === null ? null : String(r.createdAt),
    }))
    .filter((r) => r.id !== "");
}

/** Label for a credit's type, as FreshBooks shows it. */
export function creditTypeLabel(type: unknown): string {
  if (isOverpaymentCreditType(type)) return "Overpayment";
  const t = String(type ?? "")
    .trim()
    .toLowerCase();
  if (isPrepaymentCreditType(t)) return "Prepayment";
  return "Credit Note";
}

export type CreditPaymentShape = {
  fromCredit?: boolean | number | null;
  invoiceSourceId?: string | null;
  creditNoteSourceId?: string | null;
};

/**
 * True for FreshBooks' payment row that records the cash arriving for a prepayment credit:
 * `from_credit` is false, there is no invoice, and `creditid` names the credit it funded.
 * It is not a credit application and not uninvoiced income; the credit itself holds the cash
 * receipt and Client Credits liability, while this row supplies the payment method.
 */
export function isCreditFundingPayment(p: CreditPaymentShape): boolean {
  return !p.fromCredit && !p.invoiceSourceId && Boolean(p.creditNoteSourceId);
}

/**
 * True for a payment that spends client credit on an invoice (never true for a prepayment's
 * funding payment, which brings cash in rather than spending credit).
 */
export function isCreditApplicationPayment(p: CreditPaymentShape): boolean {
  if (isCreditFundingPayment(p)) return false;
  return Boolean(p.fromCredit) || Boolean(p.creditNoteSourceId);
}

export type CreditMatchCredit = {
  sourceId: string;
  clientSourceId?: string | null;
  currencyCode?: string | null;
  creditType?: string | null;
  amount: string | number | null;
  date?: string | null;
  status?: string | null;
  v3Status?: string | null;
  visibilityState?: number | null;
  rawJson?: unknown;
};

export type CreditMatchPayment = CreditPaymentShape & {
  sourceId: string;
  clientSourceId?: string | null;
  currencyCode?: string | null;
  amount: string | number | null;
  date?: string | null;
  visibilityState?: number | null;
};

export type CreditApplicationSlice = {
  /** The credit that funded this slice, or null when no credit could be matched. */
  creditNoteSourceId: string | null;
  /** Amount in thousandths (exact for 0-, 2- and 3-decimal currencies). */
  amountThousandths: number;
};

const compareSourceIds = (a: string, b: string): number => {
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) return Number(a) - Number(b);
  return a.localeCompare(b);
};

const isoDay = (d: string | null | undefined): string => (d ?? "").slice(0, 10);

const isDraftCredit = (cn: Pick<CreditMatchCredit, "status" | "v3Status">): boolean =>
  (cn.v3Status ?? cn.status ?? "").toLowerCase() === "draft";

/**
 * One shared rule for "which credit paid this" across reports and credit usage:
 *  - A credit application that already names `creditNoteSourceId` keeps its explicit credit
 *    (BosBooks-native applications and any import that carries `creditid`), reserving its amount
 *    against that credit first.
 *  - A credit application without `creditNoteSourceId` (FreshBooks' prepayment use) first takes
 *    from credits that FreshBooks marked as used (up to the credit's imported `paid` amount in
 *    `source_records`, minus imported uses that already name the credit), oldest first in the same
 *    client and currency on or before that date; then takes any remainder from the oldest available
 *    credit, splitting across credits if one payment spans two. FreshBooks' `paid` leaves out uses
 *    recorded in BosBooks, so those don't lower it: `importedPaymentIds` names the imported ones.
 *  - Any remainder that cannot be tied to a credit is returned with `creditNoteSourceId: null`.
 */
export function resolveCreditApplications(
  credits: readonly CreditMatchCredit[],
  payments: readonly CreditMatchPayment[],
  baseCurrency: string,
  importedPaidByCredit?: ReadonlyMap<string, number>,
  importedPaymentIds?: ReadonlySet<string>,
): Map<string, CreditApplicationSlice[]> {
  const base = baseCurrency.toUpperCase();
  const cur = (c: string | null | undefined) => (c || base).toUpperCase();

  type PoolCredit = {
    sourceId: string;
    clientSourceId: string | null;
    currencyCode: string;
    date: string;
    remaining: number;
    importedApplied: number;
    importedPaid: number | undefined;
    priorityRemaining: number;
  };
  const creditById = new Map<string, PoolCredit>();
  const byClientCurrency = new Map<string, PoolCredit[]>();
  for (const cn of credits) {
    if ((cn.visibilityState ?? 0) === 1 || isDraftCredit(cn)) continue;
    const total = Math.max(0, toThousandths(cn.amount));
    const refunded = creditRefunds(cn.rawJson).reduce(
      (sum, r) => sum + Math.max(0, toThousandths(r.amount)),
      0,
    );
    const pool: PoolCredit = {
      sourceId: cn.sourceId,
      clientSourceId: cn.clientSourceId ?? null,
      currencyCode: cur(cn.currencyCode),
      date: isoDay(cn.date),
      remaining: Math.max(0, total - refunded),
      importedApplied: 0,
      importedPaid: importedPaidByCredit?.get(cn.sourceId),
      priorityRemaining: 0,
    };
    creditById.set(pool.sourceId, pool);
    if (pool.clientSourceId) {
      const key = `${pool.clientSourceId}\u0000${pool.currencyCode}`;
      const list = byClientCurrency.get(key) ?? [];
      list.push(pool);
      byClientCurrency.set(key, list);
    }
  }
  for (const list of byClientCurrency.values()) {
    list.sort((a, b) => a.date.localeCompare(b.date) || compareSourceIds(a.sourceId, b.sourceId));
  }

  const out = new Map<string, CreditApplicationSlice[]>();
  const unlinked: CreditMatchPayment[] = [];
  for (const p of payments) {
    if ((p.visibilityState ?? 0) === 1 || !isCreditApplicationPayment(p)) continue;
    const amountThousandths = Math.max(0, toThousandths(p.amount));
    if (p.creditNoteSourceId) {
      out.set(
        p.sourceId,
        amountThousandths > 0
          ? [{ creditNoteSourceId: p.creditNoteSourceId, amountThousandths }]
          : [],
      );
      const pool = creditById.get(p.creditNoteSourceId);
      if (pool && amountThousandths > 0) {
        pool.remaining = Math.max(0, pool.remaining - amountThousandths);
        if (importedPaymentIds?.has(p.sourceId)) pool.importedApplied += amountThousandths;
      }
    } else {
      unlinked.push(p);
    }
  }

  if (unlinked.length === 0) return out;

  for (const pool of creditById.values()) {
    if (pool.importedPaid !== undefined) {
      pool.priorityRemaining = Math.min(
        pool.remaining,
        Math.max(0, pool.importedPaid - pool.importedApplied),
      );
    }
  }

  unlinked.sort(
    (a, b) =>
      isoDay(a.date).localeCompare(isoDay(b.date)) || compareSourceIds(a.sourceId, b.sourceId),
  );
  for (const p of unlinked) {
    let need = Math.max(0, toThousandths(p.amount));
    if (need === 0) {
      out.set(p.sourceId, []);
      continue;
    }
    const pDate = isoDay(p.date);
    const slices: CreditApplicationSlice[] = [];
    const addSlice = (creditNoteSourceId: string, amountThousandths: number) => {
      const existing = slices.find((s) => s.creditNoteSourceId === creditNoteSourceId);
      if (existing) existing.amountThousandths += amountThousandths;
      else slices.push({ creditNoteSourceId, amountThousandths });
    };
    const candidates = p.clientSourceId
      ? (byClientCurrency.get(`${p.clientSourceId}\u0000${cur(p.currencyCode)}`) ?? [])
      : [];
    // Phase 1: credits FreshBooks marked as used (up to imported paid minus imported explicit uses).
    for (const c of candidates) {
      if (need <= 0) break;
      if (c.priorityRemaining <= 0 || c.remaining <= 0 || !c.date) continue;
      if (pDate && c.date > pDate) continue;
      const take = Math.min(need, c.priorityRemaining, c.remaining);
      addSlice(c.sourceId, take);
      c.priorityRemaining -= take;
      c.remaining -= take;
      need -= take;
    }
    // Phase 2: fallback to the oldest credit that still has money on that date.
    for (const c of candidates) {
      if (need <= 0) break;
      if (c.remaining <= 0 || !c.date) continue;
      if (pDate && c.date > pDate) continue;
      const take = Math.min(need, c.remaining);
      addSlice(c.sourceId, take);
      c.remaining -= take;
      need -= take;
    }
    if (need > 0) {
      slices.push({ creditNoteSourceId: null, amountThousandths: need });
    }
    out.set(p.sourceId, slices);
  }
  return out;
}
