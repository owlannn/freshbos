import { moneyScale, parseMinor } from "./money";

/**
 * An invoice's payments split into what paid the invoice and what went over (FreshBooks: an
 * overpayment becomes the client's credit, and the invoice shows the total as paid, not more).
 * `applied` is never more than the total; `overpaid` is the rest. Worked in the currency's minor units.
 */
export function splitInvoicePayments(
  paid: number,
  total: number,
  currency?: string | null,
): { applied: number; overpaid: number } {
  const scale = moneyScale(currency);
  const paidMinor = parseMinor(paid, scale);
  const totalMinor = Math.max(0, parseMinor(total, scale));
  const applied = Math.min(paidMinor, totalMinor);
  const unit = 10 ** scale;
  return { applied: applied / unit, overpaid: (paidMinor - applied) / unit };
}
