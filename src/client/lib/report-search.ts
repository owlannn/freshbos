/**
 * URL search params of a report page, so the chosen period, method and currency survive a
 * reload, Back, and a copied link. Validated by the route's `validateSearch`.
 *
 *   /reports/profit-loss?preset=lastYear&method=cash
 *   /reports/profit-loss?start=2026-03-15&end=2026-08-20&currency=EUR
 *   /reports/balance-sheet?asOf=2026-03-25
 *   /reports/profit-loss?preset=thisYear&compare=previous-year
 *   /reports/accounts-aging?preset=endOfLastQuarter
 *   /reports/invoice-details?preset=lastMonth&clients=c1,c2&sort=amount&order=desc
 *
 * `preset` is a range preset (thisMonth, lastQuarter, thisWeek…, a bare fiscal year "2023") or, on
 * an As Of report, an As Of preset (today, endOfLastMonth, endOfLastQuarter, endOfLastYear): see
 * src/shared/report-presets.ts. A preset is kept by name, so a saved link stays relative to today.
 */
import { AS_OF_PRESET_KEYS, RANGE_PRESET_KEYS } from "../../shared/report-presets";

export const REPORT_PRESETS = [...RANGE_PRESET_KEYS, ...AS_OF_PRESET_KEYS] as const;
export type ReportPreset = (typeof REPORT_PRESETS)[number];

export type ReportSearch = {
  /** A named period relative to today. Takes precedence over start/end. */
  preset?: ReportPreset | string;
  start?: string;
  end?: string;
  /** Point-in-time reports: balances as of this date. */
  asOf?: string;
  method?: "accrual" | "cash";
  currency?: string;
  /** Profit and Loss: compare with the previous period or the previous year. */
  compare?: ReportCompare;
  /** General Ledger: only this account, or sub-account as "sub:<id>" (Chart of Accounts drill-down). */
  account?: string;
  /** Audit Log: one record's changes, as "<resource>:<sourceId>" (an invoice's View Audit Log). */
  record?: string;
  /** Payments Collected: invoice payments, credit, other income or checkout links (FreshBooks' "Payment For"). */
  paymentFor?: ReportPaymentFor;
  /** Payments Collected: one or more payment methods, comma-separated ("Cash,Credit Card"), #969, #996. */
  paymentMethod?: string;
  /** Reports offering All Currencies (Payments Collected, #969): every currency, each totaled. */
  allCurrencies?: 1;
  /** Time Entry Details and Team Utilization: one team member's time (their user id), deleted members included. */
  teamMember?: string;
  /** Time Entry Details and Project Profitability: one project (a project's Reports tab). */
  project?: string;
  /** Reports with a Clients filter: the chosen clients' ids, comma-separated. */
  clients?: string;
  /** Reports with a Group By select: the grouping chosen (each report names its own). */
  groupBy?: string;
  /** Retainer Summary: the retainer client shown (#973). */
  client?: string;
  /** Retainer Summary: one retainer period, as "<retainerSourceId>:<periodStart>" (#973). */
  period?: string;
  /** Tax Payments: one tax's payments, by its name (#970). */
  tax?: string;
  /** Profit and Loss and Revenue by Client: "show" adds a % of Income column (#964). */
  percentOfIncome?: string;
  /** Compared reports: which change columns to show ("amount", "percent", "none"; both when unset). */
  changes?: string;
  /** Revenue by Client: "outstanding" for FreshBooks' Total Outstanding (#964). */
  revenueType?: string;
  /** Item Sales: one item, by the name its rows show (single-item alias for `items`, #966). */
  item?: string;
  /** Item Sales: one or more items, comma-separated with `,` and `%` percent-encoded (#1002). */
  items?: string;
  /** Invoice Details (multi-select, comma-separated) and Item Sales: invoice statuses (#966, #1002). */
  invoiceStatus?: string;
  /** Invoice Details: the date the range applies to, the issue date (default) or "paid". */
  dateField?: string;
  /** Reports with a Detail view: "details" lists the records behind each summary row. */
  view?: string;
  /** Expense Report: "internal" (expenses with no client) or "clients" (with any client). */
  limitTo?: string;
  /** Expense Report: "1" omits personal expenses (#1008). */
  excludePersonal?: string;
  /** Journal Entry: "1" includes automatic ledger postings (default: manual entries only, #1085). */
  includeAutomatic?: string;
  /** Time Entry Details: Hours / Statuses (billed, unbilled, non-billable). */
  timeStatus?: string;
  /** Customize Report: the extra columns shown, comma-separated. */
  columns?: string;
  /** Audit Log: one team member's changes, or "me" (Your Changes). */
  user?: string;
  /** Audit Log: one change type (create, delete, edit, settings, status, undelete). */
  changeType?: string;
  /** Audit Log: one entry type (invoice, expense, bank-account…). */
  entryType?: string;
  /** Audit Log: one record, by its number or id. */
  entryNumber?: string;
  /** Profitability Details: "yes" adds a per-team-member labour breakdown under each project (#1007). */
  showTeamMembers?: string;
  /** Profit and Loss: "transactionType" groups rows by source document type (#1003). */
  breakdown?: string;
  /** Sortable headers: the column key the rows are sorted by, and which way. */
  sort?: string;
  order?: "asc" | "desc";
};

/**
 * The filter params a report's Settings drawer can set (src/client/pages/reporting/report-filters.tsx),
 * each with the pattern a value must match to be kept. A new filter adds its param here, to
 * ReportSearch above, and to the API route and ReportInput (src/server/ops/domain-reporting.ts).
 */
export const REPORT_FILTER_PARAMS = {
  compare: /^(previous-period|previous-year)$/,
  paymentFor: /^(invoice|credit|other-income|checkout-links)$/,
  // Letters (any language), digits, spaces and a little punctuation: "Credit Card", "Chèque";
  // comma-separated for multi-select (#969, #996).
  paymentMethod:
    /^ *[\p{L}\p{N}.'&()/+_-][\p{L}\p{N} .'&()/+_-]{0,59}(, *[\p{L}\p{N}.'&()/+_-][\p{L}\p{N} .'&()/+_-]{0,59}){0,49}$/u,
  teamMember: /^[\w.@:-]{1,200}$/,
  clients: /^[\w.-]+(,[\w.-]+){0,99}$/,
  groupBy: /^[\w-]{1,40}$/,
  client: /^[\w.-]{1,100}$/,
  period: /^[\w.-]{1,100}:\d{4}-\d{2}-\d{2}$/,
  tax: /^[^<>"]{1,100}$/,
  percentOfIncome: /^show$/,
  changes: /^(amount|percent|none)$/,
  revenueType: /^outstanding$/,
  // An item's name, as Item Sales shows it: any text but line breaks (single-item alias).
  item: /^[^\r\n]{1,200}$/,
  // One or more item names (or ids), comma-separated with `,` and `%` percent-encoded (#1002).
  items: /^[^\r\n,]{1,300}(,[^\r\n,]{1,300}){0,49}$/,
  invoiceStatus:
    /^(draft|sent|viewed|partial|overdue|paid|auto-paid)(,(draft|sent|viewed|partial|overdue|paid|auto-paid)){0,6}$/,
  dateField: /^paid$/,
  view: /^details$/,
  limitTo: /^(internal|clients)$/,
  excludePersonal: /^(1|true)$/,
  includeAutomatic: /^(1|true)$/,
  project: /^[\w.-]{1,100}$/,
  timeStatus: /^(billed|unbilled|non-billable)$/,
  columns: /^[\w-]+(,[\w-]+){0,19}$/,
  user: /^[\w.@:-]{1,200}$/,
  changeType: /^(create|delete|edit|settings|status|undelete)$/,
  entryType: /^[a-z-]{1,40}$/,
  // Any document number an invoice accepts ("INV:2026+01"): any text but line breaks.
  entryNumber: /^[^\r\n]{1,100}$/,
  showTeamMembers: /^yes$/,
  breakdown: /^transactionType$/,
} as const satisfies Partial<Record<keyof ReportSearch, RegExp>>;
export type ReportFilterParam = keyof typeof REPORT_FILTER_PARAMS;

export const REPORT_PAYMENT_FOR = ["invoice", "credit", "other-income", "checkout-links"] as const;
export type ReportPaymentFor = (typeof REPORT_PAYMENT_FOR)[number];

export const REPORT_COMPARE = ["previous-period", "previous-year"] as const;
export type ReportCompare = (typeof REPORT_COMPARE)[number];

const CURRENCY = /^[A-Za-z]{3}$/;

/** True for a real calendar date written as YYYY-MM-DD. */
export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function str(value: unknown, max = 40): string | undefined {
  if (typeof value === "number") value = String(value);
  if (typeof value !== "string") return undefined;
  const v = value.trim();
  return v && v.length <= max ? v : undefined;
}

/** Keeps only well-formed params; anything else is dropped rather than rejected. */
export function validateReportSearch(search: Record<string, unknown>): ReportSearch {
  const out: ReportSearch = {};
  const preset = str(search.preset);
  // Named presets, plus a bare year ("2023").
  if (preset && ((REPORT_PRESETS as readonly string[]).includes(preset) || /^\d{4}$/.test(preset)))
    out.preset = preset;
  const start = str(search.start);
  if (start && isIsoDate(start)) out.start = start;
  const end = str(search.end);
  if (end && isIsoDate(end)) out.end = end;
  if (out.start && out.end && out.start > out.end) {
    delete out.start;
    delete out.end;
  }
  const asOf = str(search.asOf);
  if (asOf && isIsoDate(asOf)) out.asOf = asOf;
  const method = str(search.method);
  if (method === "cash" || method === "accrual") out.method = method;
  const currency = str(search.currency);
  if (currency && CURRENCY.test(currency)) out.currency = currency.toUpperCase();
  const compare = str(search.compare);
  if (compare && (REPORT_COMPARE as readonly string[]).includes(compare))
    out.compare = compare as ReportCompare;
  const account = str(search.account, 100);
  if (account && /^[\w:.-]+$/.test(account)) out.account = account;
  const record = str(search.record, 100);
  if (record && /^[A-Za-z]+:[\w.-]+$/.test(record)) out.record = record;
  const paymentFor = str(search.paymentFor);
  if (paymentFor && (REPORT_PAYMENT_FOR as readonly string[]).includes(paymentFor))
    out.paymentFor = paymentFor as ReportPaymentFor;
  const paymentMethod = str(search.paymentMethod, 1000);
  if (paymentMethod && REPORT_FILTER_PARAMS.paymentMethod.test(paymentMethod))
    out.paymentMethod = paymentMethod;
  const allCurrencies = str(search.allCurrencies);
  if (allCurrencies === "1" || allCurrencies === "true") out.allCurrencies = 1;
  const teamMember = str(search.teamMember, 200);
  if (teamMember && /^[\w.@:-]+$/.test(teamMember)) out.teamMember = teamMember;
  const project = str(search.project, 100);
  if (project && /^[\w.-]+$/.test(project)) out.project = project;
  const clients = str(search.clients, 4000);
  if (clients && REPORT_FILTER_PARAMS.clients.test(clients)) out.clients = clients;
  const groupBy = str(search.groupBy);
  if (groupBy && REPORT_FILTER_PARAMS.groupBy.test(groupBy)) out.groupBy = groupBy;
  const client = str(search.client, 100);
  if (client && REPORT_FILTER_PARAMS.client.test(client)) out.client = client;
  const reportPeriod = str(search.period, 120);
  if (reportPeriod && REPORT_FILTER_PARAMS.period.test(reportPeriod)) out.period = reportPeriod;
  const tax = str(search.tax, 100);
  if (tax && REPORT_FILTER_PARAMS.tax.test(tax)) out.tax = tax;
  for (const param of ["percentOfIncome", "changes", "revenueType"] as const) {
    const value = str(search[param]);
    if (value && REPORT_FILTER_PARAMS[param].test(value)) out[param] = value;
  }
  const item = str(search.item, 200);
  if (item && REPORT_FILTER_PARAMS.item.test(item)) out.item = item;
  const items = str(search.items, 4000);
  if (items && REPORT_FILTER_PARAMS.items.test(items)) out.items = items;
  const invoiceStatus = str(search.invoiceStatus, 100);
  if (invoiceStatus && REPORT_FILTER_PARAMS.invoiceStatus.test(invoiceStatus))
    out.invoiceStatus = invoiceStatus;
  for (const key of ["dateField", "view", "limitTo"] as const) {
    const value = str(search[key]);
    if (value && REPORT_FILTER_PARAMS[key].test(value)) out[key] = value;
  }
  const excludePersonal = search.excludePersonal === true ? "1" : str(search.excludePersonal);
  if (excludePersonal === "1" || excludePersonal === "true") out.excludePersonal = "1";
  const includeAutomatic = search.includeAutomatic === true ? "1" : str(search.includeAutomatic);
  if (includeAutomatic === "1" || includeAutomatic === "true") out.includeAutomatic = "1";
  const timeStatus = str(search.timeStatus);
  if (timeStatus && REPORT_FILTER_PARAMS.timeStatus.test(timeStatus)) out.timeStatus = timeStatus;
  const columns = str(search.columns, 400);
  if (columns && REPORT_FILTER_PARAMS.columns.test(columns)) out.columns = columns;
  for (const key of ["user", "changeType", "entryType", "entryNumber"] as const) {
    const value = str(search[key], 200);
    if (value && REPORT_FILTER_PARAMS[key].test(value)) out[key] = value;
  }
  const showTeamMembers = str(search.showTeamMembers);
  if (showTeamMembers && REPORT_FILTER_PARAMS.showTeamMembers.test(showTeamMembers))
    out.showTeamMembers = showTeamMembers;
  const breakdown = str(search.breakdown);
  if (breakdown && REPORT_FILTER_PARAMS.breakdown.test(breakdown)) out.breakdown = breakdown;
  const sort = str(search.sort, 60);
  if (sort && /^[\w-]+$/.test(sort)) {
    out.sort = sort;
    out.order = str(search.order) === "desc" ? "desc" : "asc";
  }
  return out;
}

/** The date-range problem to show in the settings drawer, or null when the range is fine. */
export function reportRangeError(start: string, end: string): string | null {
  if (!isIsoDate(start)) return "Enter a valid start date.";
  if (!isIsoDate(end)) return "Enter a valid end date.";
  if (start > end) return "The start date must be on or before the end date.";
  return null;
}
