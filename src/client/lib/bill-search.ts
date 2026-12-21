/**
 * URL search params of the /bills list, so filters can be linked to (Accounts Payable Aging) and
 * survive a reload. Validated by the route's `validateSearch`.
 *
 *   /bills?vendor=<vendorSourceId>&status=unpaid&currency=USD&to=2026-06-30
 *   /bills?vendor=<vendorSourceId>&aging=31-60&currency=USD&to=2026-06-30
 *   /bills?vendor=<vendorSourceId>&status=unpaid&currency=USD&from=2026-05-01&to=2026-05-30
 *   /bills?q=acme&sort=amount&dir=asc&page=2&per=15&view=archived
 *
 * The table's search, sort, page, page size and view (q, sort, dir, page, per, view) are
 * ListTable's (src/client/components/kit/list-url-state.ts), so Back brings the list back.
 */
import { AGING_RANGES } from "../../shared/receivables";
import type { AgingKey } from "../../shared/receivables";
import { validateListUrlState } from "../components/kit/list-url-state";
import type { ListUrlState } from "../components/kit/list-url-state";

export { AGING_RANGES, agingRangeFor } from "../../shared/receivables";
export type { AgingKey } from "../../shared/receivables";

export const BILL_STATUS_FILTERS = ["unpaid", "overdue", "partial", "paid", "draft"] as const;
export type BillStatusFilter = (typeof BILL_STATUS_FILTERS)[number];

export type BillListSearch = ListUrlState & {
  /** Vendor source id. */
  vendor?: string;
  /** Bill status filter: unpaid (any open bill), overdue, partial, paid, or draft. */
  status?: BillStatusFilter;
  /** Open bills that are this many days past due. */
  aging?: AgingKey;
  /** Issued on or after (YYYY-MM-DD). */
  from?: string;
  /** Issued on or before (YYYY-MM-DD). */
  to?: string;
  /** ISO 4217 currency code. */
  currency?: string;
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY = /^[A-Za-z]{3}$/;

function str(value: unknown, max = 100): string | undefined {
  if (typeof value === "number") value = String(value);
  if (typeof value !== "string") return undefined;
  const v = value.trim();
  return v && v.length <= max ? v : undefined;
}

/** Keeps only well-formed params; anything else is dropped rather than rejected. */
export function validateBillListSearch(search: Record<string, unknown>): BillListSearch {
  const out: BillListSearch = { ...validateListUrlState(search) };
  const vendor = str(search.vendor);
  if (vendor) out.vendor = vendor;
  const status = str(search.status, 40)?.toLowerCase();
  if (status && (BILL_STATUS_FILTERS as readonly string[]).includes(status))
    out.status = status as BillStatusFilter;
  const aging = str(search.aging, 20);
  if (aging && AGING_RANGES.some((r) => r.key === aging)) out.aging = aging as AgingKey;
  const from = str(search.from, 20);
  if (from && ISO_DATE.test(from)) out.from = from;
  const to = str(search.to, 20);
  if (to && ISO_DATE.test(to)) out.to = to;
  const currency = str(search.currency, 10);
  if (currency && CURRENCY.test(currency)) out.currency = currency.toUpperCase();
  return out;
}
