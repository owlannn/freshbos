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

/** Money on an invoice, in minor units: a payment as received, or a refund of one (negative). */
export type OverpaymentMove = { date: string; minor: number };

/**
 * What an invoice's payments held beyond its total, as changes by date: a later payment adds only its
 * own excess (#212, reported by ApicVir), and a refund takes it back on the refund's day (#712), so a
 * report as of an earlier date keeps the credit it had then. `creditMinor` is the overpayment credit
 * now (0 once it's removed): one that isn't what the payments leave (imported) is the most it can be.
 */
export function overpaymentSteps(
  totalMinor: number,
  creditMinor: number,
  moves: OverpaymentMove[],
): OverpaymentMove[] {
  const byDay = new Map<string, number>();
  for (const m of moves) byDay.set(m.date, (byDay.get(m.date) ?? 0) + m.minor);
  const excess = (paidMinor: number) => Math.max(0, paidMinor - totalMinor);
  const now = excess(moves.reduce((sum, m) => sum + m.minor, 0));
  const most = now === creditMinor ? Infinity : creditMinor;
  const out: OverpaymentMove[] = [];
  let paid = 0;
  let held = 0;
  for (const [date, minor] of [...byDay].sort(([a], [b]) => a.localeCompare(b))) {
    paid += minor;
    const next = Math.min(excess(paid), most);
    if (next !== held) out.push({ date, minor: next - held });
    held = next;
  }
  return out;
}
