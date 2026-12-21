/**
 * Report filters (#962): what each report's Settings drawer offers, and the pieces it is built from.
 *
 * How a report declares its filters
 * ---------------------------------
 * Add (or extend) its entry in REPORT_FILTERS below, keyed by report id. Everything is optional;
 * a report with no entry gets the defaults (the Date Range presets, Currency, sortable headers).
 *
 *   "invoice-details": {
 *     presets: DEFAULT_RANGE_PRESETS,   // Date Range presets, in order (TIME_RANGE_PRESETS adds weeks)
 *     asOfPresets: AS_OF_PRESET_KEYS,   // As Of reports (report-modes.ts) offer these instead
 *     currency: false,                  // hide Currency on a report that ignores it
 *     sortable: false,                  // headers don't sort (a running balance column)
 *     fields: [
 *       { kind: "clients" },                                     // ?clients=id1,id2 (multi-select)
 *       { kind: "clients", internal: true },                     // …plus "Internal" (no client)
 *       { kind: "groupBy", options: [{ value: "client", label: "Client" }] }, // ?groupBy=client
 *       { kind: "select", param: "paymentFor", label: "Payment For", allLabel: "All Payments",
 *         options: [{ value: "invoice", label: "Invoices" }] },    // ?paymentFor=invoice
 *       { kind: "multiSelect", param: "invoiceStatus", label: "Invoice Status",
 *         allLabel: "All Statuses", options: [...] },              // ?invoiceStatus=paid,overdue
 *       { kind: "text", param: "entryNumber", label: "Entry Number" }, // ?entryNumber=INV-1
 *       { kind: "toggles", param: "columns", label: "Customize Report",
 *         options: [{ value: "rate", label: "Billable Rate" }] },  // ?columns=rate (checkboxes)
 *     ],
 *   },
 *
 * A field's param must be listed in REPORT_FILTER_PARAMS (src/client/lib/report-search.ts, which
 * keeps it in the URL), and the API must pass it on: the route (src/routes/api/reports/$type.ts) and
 * ReportInput (src/server/ops/domain-reporting.ts) hand it to runReport as `params.<param>`. The
 * report page then shows the field in the drawer, keeps it in the URL, sends it to the API and with
 * Send…, and Reset all clears it. `clients` and `groupBy` are wired end to end already; the server
 * ignores them until a report reads them.
 *
 * The presets are FreshBooks' (This/Last Month, Quarter, Year, Week; As Of: Today, End of Last
 * Month/Quarter/Year): see src/shared/report-presets.ts, and src/client/pages/reporting/report-period.ts
 * for how the period is kept in the URL.
 */
import type { CSSProperties, ReactNode } from "react";
import { X } from "lucide-react";
import { DatePicker } from "../../components/date-input";
import { ClientPicker } from "../../components/client-picker";
import { useClientsByIds } from "../../lib/client-picker";
import type { ReportFilterParam, ReportSearch } from "../../lib/report-search";
import {
  AS_OF_PRESET_KEYS,
  DEFAULT_RANGE_PRESETS,
  TIME_RANGE_PRESETS,
} from "../../../shared/report-presets";
import type { AsOfPresetKey, PresetOption, RangePresetKey } from "../../../shared/report-presets";
import { isAsOfReport, usesAccountingMethod } from "./report-modes";
import { DEFAULT_RANGE_PRESET } from "./report-period";
import { AUDIT_CHANGE_TYPES } from "../../../shared/audit-filters";
import { joinEncodedValues, splitEncodedValues } from "../../../shared/report-multi-value";
import type { PeriodMode, ReportPeriod } from "./report-period";

export type FilterOption = { value: string; label: string };

/** What a field's options may be built from: the report the API returned (team members…). */
export type ReportFilterData = {
  teamMembers?: Array<{ value: string; label: string }>;
  projects?: Array<{ value: string; label: string }>;
  /** Time Entry Details: the caller may see team rates, so the rate columns are offered. */
  rateColumns?: boolean;
  /** Retainer Summary (#973): the retainer clients, and every period of their retainers. */
  retainerClients?: Array<{ value: string; label: string }>;
  retainerPeriods?: Array<{ value: string; label: string; client: string }>;
  /** Payments Collected: the payment methods in its data (#969). */
  paymentMethods?: Array<{ value: string; label: string }>;
  taxes?: Array<{ value: string; label: string }>;
  /** Choices that come from the report's data, by URL param (Item Sales' items). */
  filterOptions?: Record<string, FilterOption[]>;
  /** Audit Log: the entry types the caller may see. */
  auditEntryTypes?: Array<{ value: string; label: string }>;
};

/** The drawer's filter values as being edited (before Apply). */
export type DraftFilters = Partial<Record<ReportFilterParam, string>>;

/** A field's options: fixed, or built from the report and the drawer's other choices. */
type Options =
  | FilterOption[]
  | ((report: ReportFilterData | undefined, draft: DraftFilters) => FilterOption[]);
const optionsOf = (options: Options, report: ReportFilterData | undefined, draft: DraftFilters) =>
  typeof options === "function" ? options(report, draft) : options;

export type ReportFilterField =
  /** One choice from a list; `allLabel` is the "no filter" choice (its value is ""). */
  | {
      kind: "select";
      param: ReportFilterParam;
      label: string;
      allLabel?: string;
      /** Built from the report, and the drawer's other choices (Period follows Client). */
      options: Options;
    }
  /**
   * Any number of choices from a list: chosen values as removable chips, plus a select to add
   * another. None chosen means all (`allLabel`). Values are comma-joined by default; `parse` and
   * `format` can encode values that may contain commas (#996, #1002).
   */
  | {
      kind: "multiSelect";
      param: ReportFilterParam;
      label: string;
      allLabel: string;
      addLabel?: string;
      options: Options;
      parse?: (value: string) => string[];
      format?: (values: string[]) => string;
      caseInsensitive?: boolean;
    }
  /**
   * Any number of clients (FreshBooks' Clients filter): ?clients=id1,id2. None = all clients.
   * `internal` also offers Internal: work for no client, as the id "internal".
   */
  | { kind: "clients"; label?: string; internal?: boolean; deleted?: boolean }
  /** Free text (the Audit Log's Entry Number): ?param=text. */
  | { kind: "text"; param: ReportFilterParam; label: string; placeholder?: string }
  /** Checkboxes (Customize Report's columns): ?param=a,b. None ticked = left out of the URL. */
  | { kind: "toggles"; param: ReportFilterParam; label: string; options: Options }
  /** Single boolean checkbox (Expense Report's Exclude Personal Expenses): ?param=1 when ticked. */
  | { kind: "checkbox"; param: ReportFilterParam; label: string }
  /** Group By: one of `options`; the first is the default (left out of the URL). */
  | { kind: "groupBy"; label?: string; options: FilterOption[] };

/**
 * A quick filter (FreshBooks' chips above a report). A period chip sets the period and comparison
 * (QUICK_FILTER_KEYS) and keeps the rest; a `toggle` chip turns one setting on or off and keeps
 * everything else, the period included.
 */
export type QuickFilter =
  | { label: string; search: ReportSearch; toggle?: undefined }
  | { label: string; toggle: "percentOfIncome"; value: string };
export const QUICK_FILTER_KEYS = [
  "preset",
  "start",
  "end",
  "compare",
] as const satisfies ReadonlyArray<keyof ReportSearch>;

/** The search a quick filter makes from the current one. */
export function applyQuickFilter(search: ReportSearch, quick: QuickFilter): ReportSearch {
  const next: ReportSearch = { ...search };
  if (quick.toggle) {
    if (search[quick.toggle] === quick.value) delete next[quick.toggle];
    else next[quick.toggle] = quick.value;
    return next;
  }
  for (const key of QUICK_FILTER_KEYS) delete next[key];
  return { ...next, ...quick.search };
}

/** True when the current search is what the quick filter sets (no period = This Year). */
export function isQuickFilterActive(search: ReportSearch, quick: QuickFilter): boolean {
  if (quick.toggle) return search[quick.toggle] === quick.value;
  const current: ReportSearch =
    search.preset || search.start || search.end
      ? search
      : { ...search, preset: DEFAULT_RANGE_PRESET };
  return QUICK_FILTER_KEYS.every((key) => (current[key] ?? "") === (quick.search[key] ?? ""));
}

export type ReportFilterDecl = {
  /** Chips above the report that apply common settings in one click. */
  quickFilters?: QuickFilter[];
  presets?: readonly RangePresetKey[];
  asOfPresets?: readonly AsOfPresetKey[];
  /** Show the Currency select (default true). */
  currency?: boolean;
  /** The Currency select offers All Currencies (?allCurrencies=1), each currency totaled apart. */
  allCurrencies?: boolean;
  /** Headers sort the rows (default true). */
  sortable?: boolean;
  fields?: ReportFilterField[];
};

const AGING_GROUP_BY: FilterOption[] = [
  { value: "overdue", label: "Overdue" },
  { value: "outstanding", label: "Outstanding" },
];
/**
 * Profit and Loss and Revenue by Client (#964): FreshBooks' Break Down Totals, Compare Totals and
 * the Comparisons options, and its quick filters.
 */
const BREAK_DOWN_TOTALS: ReportFilterField = {
  kind: "groupBy",
  label: "Break Down Totals",
  options: [
    { value: "auto", label: "Automatic (by month, up to a year)" },
    { value: "month", label: "By Month" },
    { value: "quarter", label: "By Quarter" },
    { value: "year", label: "By Year" },
    { value: "total", label: "Totals Only" },
  ],
};
const COMPARISON_FIELDS: ReportFilterField[] = [
  {
    kind: "select",
    param: "compare",
    label: "Compare Totals",
    allLabel: "Don't compare",
    options: [
      { value: "previous-period", label: "Previous Period" },
      { value: "previous-year", label: "Previous Year" },
    ],
  },
  {
    kind: "select",
    param: "changes",
    label: "Change Columns (when comparing)",
    allLabel: "Amount Change and % Change",
    options: [
      { value: "amount", label: "Amount Change" },
      { value: "percent", label: "% Change" },
      { value: "none", label: "None" },
    ],
  },
  {
    kind: "select",
    param: "percentOfIncome",
    label: "% of Income",
    allLabel: "Hide",
    options: [{ value: "show", label: "Show" }],
  },
];
const INCOME_QUICK_FILTERS: QuickFilter[] = [
  { label: "This Year", search: { preset: "thisYear" } },
  { label: "Last Quarter", search: { preset: "lastQuarter" } },
  { label: "This Year vs Last Year", search: { preset: "thisYear", compare: "previous-year" } },
  { label: "% of Income", toggle: "percentOfIncome", value: "show" },
];
/** Summary rows, or the records behind them (FreshBooks' Detail view): ?view=details. */
const DETAIL_VIEW: ReportFilterField = {
  kind: "select",
  param: "view",
  label: "View",
  allLabel: "Summary",
  options: [{ value: "details", label: "Details" }],
};

/** Profitability's Project filter: one of the projects the report says the member may see. */
const PROJECT_FIELD: ReportFilterField = {
  kind: "select",
  param: "project",
  label: "Project",
  allLabel: "All Projects",
  options: (report) => report?.projects ?? [],
};

export const REPORT_FILTERS: Record<string, ReportFilterDecl> = {
  "profit-loss": {
    quickFilters: INCOME_QUICK_FILTERS,
    fields: [
      {
        kind: "select",
        param: "breakdown",
        label: "Breakdown",
        allLabel: "By Account",
        options: [{ value: "transactionType", label: "By Transaction type" }],
      },
      BREAK_DOWN_TOTALS,
      ...COMPARISON_FIELDS,
    ],
  },
  "revenue-by-client": {
    quickFilters: INCOME_QUICK_FILTERS,
    fields: [
      { kind: "clients" },
      {
        kind: "select",
        param: "revenueType",
        label: "Type",
        allLabel: "Revenue (by Accounting Method)",
        options: [{ value: "outstanding", label: "Total Outstanding" }],
      },
      BREAK_DOWN_TOTALS,
      ...COMPARISON_FIELDS,
    ],
  },
  // FreshBooks: https://support.freshbooks.com/hc/en-us/articles/115006895767 (#969).
  "payments-collected": {
    allCurrencies: true,
    fields: [
      { kind: "clients" },
      {
        kind: "multiSelect",
        param: "paymentMethod",
        label: "Payment Method",
        allLabel: "All Methods of Payment",
        addLabel: "Add another method…",
        options: (report) => report?.paymentMethods ?? [],
        caseInsensitive: true,
      },
      {
        kind: "select",
        param: "paymentFor",
        label: "Payment For",
        allLabel: "All Payments",
        options: [
          { value: "invoice", label: "Invoices" },
          { value: "credit", label: "Credit" },
          { value: "other-income", label: "Other Income" },
          { value: "checkout-links", label: "Checkout Links" },
        ],
      },
    ],
  },
  // FreshBooks' Time Entry Details (#975): Group By, Limit To (Clients, Project, Team Member,
  // Hours / Statuses) and Customize Report.
  "time-entry-details": {
    presets: TIME_RANGE_PRESETS,
    fields: [
      {
        kind: "groupBy",
        options: [
          { value: "none", label: "None" },
          { value: "member", label: "Team Member" },
          { value: "client", label: "Client" },
          { value: "project", label: "Project" },
          { value: "service", label: "Service" },
          { value: "week", label: "Week" },
        ],
      },
      { kind: "clients", internal: true },
      {
        kind: "select",
        param: "project",
        label: "Project",
        allLabel: "All Projects",
        options: (report) => report?.projects ?? [],
      },
      {
        kind: "select",
        param: "timeStatus",
        label: "Hours / Statuses",
        allLabel: "All Hours",
        options: [
          { value: "billed", label: "Billed" },
          { value: "unbilled", label: "Unbilled" },
          { value: "non-billable", label: "Non-Billable" },
        ],
      },
      {
        kind: "select",
        param: "teamMember",
        label: "Team Member",
        allLabel: "All Team Members",
        options: (report) => report?.teamMembers ?? [],
      },
      {
        kind: "toggles",
        param: "columns",
        label: "Customize Report",
        // Team rates are for owners and admins (#935): the server leaves them out for others.
        options: (report) =>
          report?.rateColumns
            ? [
                { value: "rate", label: "Billable Rate" },
                { value: "cost-rate", label: "Cost Rate" },
                { value: "cost", label: "Total Cost" },
              ]
            : [],
      },
    ],
  },
  // FreshBooks' Group By on both aging reports (#967): Overdue (days past due) or Outstanding
  // (days since issue). Overdue stays the default, so Current keeps what isn't due yet.
  "accounts-aging": { fields: [{ kind: "groupBy", options: AGING_GROUP_BY }] },
  "accounts-payable-aging": { fields: [{ kind: "groupBy", options: AGING_GROUP_BY }] },
  "tax-payments": {
    fields: [
      {
        kind: "select",
        param: "tax",
        label: "Tax",
        allLabel: "All Taxes",
        options: (report) => report?.taxes ?? [],
      },
    ],
  },
  // FreshBooks' Item Sales and Invoice Details filters (#966, #1002).
  "item-sales": {
    fields: [
      { kind: "clients" },
      {
        kind: "multiSelect",
        param: "items",
        label: "Items",
        allLabel: "All Items",
        addLabel: "Add another item…",
        options: (report) => report?.filterOptions?.items ?? report?.filterOptions?.item ?? [],
        parse: splitEncodedValues,
        format: joinEncodedValues,
      },
      {
        kind: "select",
        param: "invoiceStatus",
        label: "Invoice Status",
        allLabel: "All Statuses",
        options: [
          { value: "paid", label: "Paid" },
          { value: "auto-paid", label: "Auto-Paid" },
        ],
      },
      DETAIL_VIEW,
    ],
  },
  "invoice-details": {
    fields: [
      {
        kind: "select",
        param: "dateField",
        label: "Date",
        allLabel: "Issue Date",
        options: [{ value: "paid", label: "Paid Date" }],
      },
      { kind: "clients" },
      {
        kind: "multiSelect",
        param: "invoiceStatus",
        label: "Invoice Status",
        allLabel: "All Statuses (except Draft)",
        addLabel: "Add another status…",
        options: [
          { value: "draft", label: "Draft" },
          { value: "sent", label: "Sent" },
          { value: "viewed", label: "Viewed" },
          { value: "partial", label: "Partially Paid" },
          { value: "overdue", label: "Overdue" },
          { value: "paid", label: "Paid" },
          { value: "auto-paid", label: "Auto-Paid" },
        ],
      },
      DETAIL_VIEW,
    ],
  },
  // FreshBooks' Expense report (#965): Group By, Limit To and a Detail view.
  "expense-report": {
    fields: [
      {
        kind: "groupBy",
        options: [
          { value: "category", label: "Category" },
          { value: "merchant", label: "Merchant" },
          { value: "source", label: "Source" },
          { value: "client", label: "Client" },
          { value: "project", label: "Project" },
        ],
      },
      {
        kind: "select",
        param: "limitTo",
        label: "Limit To",
        allLabel: "All Expenses",
        options: [
          { value: "internal", label: "Internal (no client)" },
          { value: "clients", label: "All Clients" },
        ],
      },
      { kind: "clients" },
      {
        kind: "select",
        param: "project",
        label: "Project",
        allLabel: "All Projects",
        options: (report) => report?.filterOptions?.project ?? [],
      },
      {
        kind: "checkbox",
        param: "excludePersonal",
        label: "Exclude Personal Expenses",
      },
      DETAIL_VIEW,
    ],
  },
  // FreshBooks' Recurring Revenue Annual and Details (#972): rolling months, and from today.
  "recurring-revenue": {
    presets: ["last12Months", "next12Months", ...DEFAULT_RANGE_PRESETS],
    fields: [{ kind: "clients" }],
  },
  "recurring-revenue-details": {
    presets: [
      "thisMonthFromToday",
      "thisQuarterFromToday",
      "thisYearFromToday",
      ...DEFAULT_RANGE_PRESETS,
    ],
    fields: [{ kind: "clients" }],
  },
  // FreshBooks' Retainer Summary (#973): a client, one of its retainer periods, and how to group
  // the period's time. With no client it lists the retainers. Grouped time reads top to bottom.
  "retainer-summary": {
    sortable: false,
    fields: [
      {
        kind: "select",
        param: "client",
        label: "Client",
        allLabel: "All Retainers",
        options: (report) => report?.retainerClients ?? [],
      },
      {
        kind: "select",
        param: "period",
        label: "Period",
        allLabel: "Current Period",
        options: (report, draft) =>
          (report?.retainerPeriods ?? []).filter((p) => draft.client && p.client === draft.client),
      },
      {
        kind: "groupBy",
        options: [
          { value: "team-member", label: "Team Member" },
          { value: "client", label: "Client" },
          { value: "project", label: "Project" },
          { value: "service", label: "Service" },
        ],
      },
    ],
  },
  // FreshBooks: Limit To → Team Member (#974).
  // No All Time: capacity needs a real period to measure against.
  "team-utilization": {
    presets: TIME_RANGE_PRESETS.filter((p) => p !== "allTime"),
    currency: false,
    fields: [
      {
        kind: "select",
        param: "teamMember",
        label: "Team Member",
        allLabel: "All Team Members",
        options: (report) => report?.teamMembers ?? [],
      },
    ],
  },
  // Profitability (#971, FreshBooks): As Of, Group By Client or Project, Limit To client and project.
  "profitability-summary": {
    fields: [
      {
        kind: "groupBy",
        options: [
          { value: "project", label: "Project" },
          { value: "client", label: "Client" },
        ],
      },
      { kind: "clients" },
      PROJECT_FIELD,
    ],
  },
  // Its rows are a project's breakdown: they read top to bottom, under each project (#971, #1007).
  "profitability-details": {
    sortable: false,
    fields: [
      { kind: "clients" },
      PROJECT_FIELD,
      {
        kind: "select",
        param: "showTeamMembers",
        label: "Show team members",
        allLabel: "No",
        options: [{ value: "yes", label: "Yes" }],
      },
    ],
  },
  // FreshBooks' Audit Log filters (#976). The server lists only events of records the member's
  // modules open, and offers only those entry types.
  "audit-log": {
    currency: false,
    fields: [
      {
        kind: "select",
        param: "user",
        label: "User",
        allLabel: "All",
        options: (report) => [
          { value: "me", label: "Your Changes" },
          ...(report?.teamMembers ?? []),
        ],
      },
      // Deleted clients too: their records' events are still here (#1012 review).
      { kind: "clients", label: "Client", deleted: true },
      {
        kind: "select",
        param: "changeType",
        label: "Change Type",
        allLabel: "All Change Types",
        options: AUDIT_CHANGE_TYPES.map(({ value, label }) => ({ value, label })),
      },
      {
        kind: "select",
        param: "entryType",
        label: "Entry Type",
        allLabel: "All Entry Types",
        options: (report) => report?.auditEntryTypes ?? [],
      },
      { kind: "text", param: "entryNumber", label: "Entry Number", placeholder: "Invoice number…" },
    ],
  },
  // A running balance only reads top to bottom.
  "general-ledger": { sortable: false },
  "journal-entry": {
    sortable: false,
    fields: [
      {
        kind: "checkbox",
        param: "includeAutomatic",
        label: "Include automatic ledger postings",
      },
    ],
  },
  "manual-journal-entry": { sortable: false },
};

/** Old report ids that are the same report. */
const FILTER_ALIASES: Record<string, string> = {
  "time-entry": "time-entry-details",
  "project-profitability": "profitability-summary",
};

export type ResolvedReportFilters = Required<Omit<ReportFilterDecl, "asOfPresets">> &
  PeriodMode & { method: boolean };

/** A report's filters with the defaults filled in. */
export function reportFilters(reportId: string): ResolvedReportFilters {
  const decl = REPORT_FILTERS[FILTER_ALIASES[reportId] ?? reportId] ?? {};
  return {
    asOf: isAsOfReport(reportId),
    presets: decl.presets ?? DEFAULT_RANGE_PRESETS,
    asOfPresets: decl.asOfPresets ?? AS_OF_PRESET_KEYS,
    quickFilters: decl.quickFilters ?? [],
    currency: decl.currency ?? true,
    allCurrencies: decl.allCurrencies ?? false,
    sortable: decl.sortable ?? true,
    fields: decl.fields ?? [],
    method: usesAccountingMethod(reportId),
  };
}

/** The URL param a field sets. */
export function fieldParam(field: ReportFilterField): ReportFilterParam {
  return field.kind === "select" ||
    field.kind === "multiSelect" ||
    field.kind === "toggles" ||
    field.kind === "checkbox" ||
    field.kind === "text"
    ? field.param
    : field.kind;
}

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

const labelStyle: CSSProperties = {
  display: "block",
  fontSize: 13,
  fontWeight: 700,
  color: "var(--text)",
  marginBottom: 6,
};
const smallLabelStyle: CSSProperties = {
  display: "block",
  fontSize: 11.5,
  color: "var(--text-muted)",
  marginBottom: 4,
};

export function FilterLabel({ htmlFor, children }: { htmlFor?: string; children: ReactNode }) {
  return (
    <label htmlFor={htmlFor} style={labelStyle}>
      {children}
    </label>
  );
}

/**
 * Date Range (or As Of): the presets, then Custom with its dates. Picking a preset fills in its
 * dates; editing a date switches to Custom.
 */
export function ReportPeriodField({
  mode,
  options,
  value,
  onChange,
  error,
}: {
  mode: PeriodMode;
  options: PresetOption[];
  value: ReportPeriod;
  onChange: (next: ReportPeriod) => void;
  error?: string | null;
}) {
  const known = options.some((o) => o.value === value.preset);
  const pick = (preset: string) => {
    const found = options.find((o) => o.value === preset);
    onChange(found ? { preset, start: found.start, end: found.end } : { ...value, preset });
  };
  const errorNote = error ? (
    <div role="alert" style={{ fontSize: 12, color: "var(--danger-text)", marginTop: 8 }}>
      {error}
    </div>
  ) : null;
  const presetSelect = (
    <select
      id="report-date-preset"
      className="input"
      value={known ? value.preset : "custom"}
      onChange={(e) => pick(e.target.value)}
      style={{ width: "100%" }}
    >
      {options.map((p) => (
        <option key={p.value} value={p.value}>
          {p.label}
        </option>
      ))}
      <option value="custom">Custom</option>
    </select>
  );
  if (mode.asOf) {
    return (
      <div>
        <FilterLabel htmlFor="report-date-preset">As of</FilterLabel>
        {presetSelect}
        <div style={{ marginTop: 10 }}>
          <label htmlFor="report-as-of" style={smallLabelStyle}>
            Date
          </label>
          <DatePicker
            id="report-as-of"
            value={value.end}
            onChange={(v) => onChange({ preset: "custom", start: v, end: v })}
            style={{ width: "100%" }}
          />
        </div>
        <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 6 }}>
          Balances include every transaction up to and including this date.
        </div>
        {errorNote}
      </div>
    );
  }
  return (
    <div>
      <FilterLabel htmlFor="report-date-preset">Date Range</FilterLabel>
      {presetSelect}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, marginTop: 10 }}>
        <div>
          <span style={smallLabelStyle}>Start Date</span>
          <DatePicker
            aria-label="Start Date"
            value={value.start}
            onChange={(v) => onChange({ ...value, preset: "custom", start: v })}
          />
        </div>
        <div>
          <span style={smallLabelStyle}>End Date</span>
          <DatePicker
            aria-label="End Date"
            value={value.end}
            onChange={(v) => onChange({ ...value, preset: "custom", end: v })}
          />
        </div>
      </div>
      {errorNote}
    </div>
  );
}

/** One choice from a list, with an optional "all" choice whose value is "". */
export function OptionSelect({
  id,
  label,
  value,
  onChange,
  options,
  allLabel,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: FilterOption[];
  allLabel?: string;
}) {
  return (
    <div>
      <FilterLabel htmlFor={id}>{label}</FilterLabel>
      <select
        id={id}
        className="input"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        style={{ width: "100%" }}
      >
        {allLabel !== undefined && <option value="">{allLabel}</option>}
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  );
}

/** Group By: one of the report's groupings; the first is the default ("" in the URL). */
export function GroupBySelect({
  value,
  onChange,
  options,
  label = "Group By",
}: {
  value: string;
  onChange: (value: string) => void;
  options: FilterOption[];
  label?: string;
}) {
  const fallback = options[0]?.value ?? "";
  return (
    <OptionSelect
      id="report-group-by"
      label={label}
      value={value || fallback}
      onChange={(v) => onChange(v === fallback ? "" : v)}
      options={options}
    />
  );
}

/** "id1,id2" ⇄ ["id1", "id2"]. */
export const splitIds = (value: string): string[] =>
  value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
export const joinIds = (ids: string[]): string => Array.from(new Set(ids)).join(",");

/**
 * Any number of choices from a list: the chosen values as removable chips, and a select to add
 * another. None chosen means all (`allLabel`).
 */
export function MultiSelectField({
  id,
  label,
  value,
  onChange,
  options,
  allLabel,
  addLabel = "Add another…",
  parse = splitIds,
  format = joinIds,
  caseInsensitive = false,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: FilterOption[];
  allLabel: string;
  addLabel?: string;
  parse?: (value: string) => string[];
  format?: (values: string[]) => string;
  caseInsensitive?: boolean;
}) {
  const norm = (s: string) => (caseInsensitive ? s.toLowerCase() : s);
  const chosen: string[] = [];
  const chosenNorm = new Set<string>();
  for (const v of parse(value)) {
    const key = norm(v);
    if (!chosenNorm.has(key)) {
      chosenNorm.add(key);
      chosen.push(v);
    }
  }
  const labelOf = (v: string) => options.find((o) => norm(o.value) === norm(v))?.label ?? v;
  const remaining = options.filter((o) => !chosenNorm.has(norm(o.value)));
  const allChosen = chosen.length > 0 && remaining.length === 0;
  return (
    <div>
      <FilterLabel htmlFor={id}>{label}</FilterLabel>
      {chosen.length > 0 && (
        <ul
          aria-label={`Chosen ${label.toLowerCase()}`}
          style={{
            listStyle: "none",
            margin: "0 0 8px",
            padding: 0,
            display: "flex",
            flexWrap: "wrap",
            gap: 6,
          }}
        >
          {chosen.map((v) => {
            const name = labelOf(v);
            return (
              <li
                key={norm(v)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  padding: "3px 4px 3px 10px",
                  borderRadius: 999,
                  background: "var(--accent-soft)",
                  fontSize: 12.5,
                }}
              >
                <span>{name}</span>
                <button
                  type="button"
                  aria-label={`Remove ${name}`}
                  onClick={() => onChange(format(chosen.filter((x) => norm(x) !== norm(v))))}
                  style={{
                    background: "none",
                    border: 0,
                    padding: 2,
                    cursor: "pointer",
                    color: "var(--text-muted)",
                    display: "inline-flex",
                  }}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <select
        id={id}
        className="input"
        value=""
        disabled={allChosen}
        onChange={(e) => {
          const picked = e.target.value;
          if (picked && !chosenNorm.has(norm(picked))) onChange(format([...chosen, picked]));
        }}
        style={{ width: "100%" }}
      >
        <option value="">
          {chosen.length === 0 ? allLabel : allChosen ? "All selected" : addLabel}
        </option>
        {remaining.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  );
}

/**
 * Clients (FreshBooks: single or multi-select): the chosen clients as removable chips, and a
 * search to add another. None chosen means all clients. The value is "id1,id2".
 */
export const INTERNAL_CLIENT = "internal";

export function ClientsFilter({
  value,
  onChange,
  label = "Clients",
  internal = false,
  deleted = false,
}: {
  value: string;
  onChange: (value: string) => void;
  label?: string;
  internal?: boolean;
  /** Deleted clients too (the Audit Log: their records' history stays). */
  deleted?: boolean;
}) {
  const ids = splitIds(value);
  const picked = useClientsByIds(ids.filter((id) => id !== INTERNAL_CLIENT));
  const nameOf = (id: string) =>
    internal && id === INTERNAL_CLIENT
      ? "Internal"
      : (picked.data?.find((c) => c.sourceId === id)?.name ?? id);
  return (
    <div>
      <FilterLabel htmlFor="report-clients">{label}</FilterLabel>
      {ids.length > 0 && (
        <ul
          aria-label={`Chosen ${label.toLowerCase()}`}
          style={{
            listStyle: "none",
            margin: "0 0 8px",
            padding: 0,
            display: "flex",
            flexWrap: "wrap",
            gap: 6,
          }}
        >
          {ids.map((id) => (
            <li
              key={id}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                padding: "3px 4px 3px 10px",
                borderRadius: 999,
                background: "var(--accent-soft)",
                fontSize: 12.5,
              }}
            >
              <span>{nameOf(id)}</span>
              <button
                type="button"
                aria-label={`Remove ${nameOf(id)}`}
                onClick={() => onChange(joinIds(ids.filter((x) => x !== id)))}
                style={{
                  background: "none",
                  border: 0,
                  padding: 2,
                  cursor: "pointer",
                  color: "var(--text-muted)",
                  display: "inline-flex",
                }}
              >
                <X size={13} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <ClientPicker
        id="report-clients"
        value=""
        includeArchived
        includeDeleted={deleted}
        placeholder={ids.length ? "Add another client…" : "All Clients"}
        ariaLabel={ids.length ? "Add another client" : "Choose clients"}
        onChange={(id) => {
          if (id) onChange(joinIds([...ids, id]));
        }}
      />
      {internal && (
        <label
          style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 8, fontSize: 13 }}
        >
          <input
            type="checkbox"
            checked={ids.includes(INTERNAL_CLIENT)}
            onChange={(e) =>
              onChange(
                joinIds(
                  e.target.checked
                    ? [...ids, INTERNAL_CLIENT]
                    : ids.filter((x) => x !== INTERNAL_CLIENT),
                ),
              )
            }
          />
          Internal (no client)
        </label>
      )}
    </div>
  );
}

/** Checkboxes, each adding its value to a comma-separated list (Customize Report's columns). */
export function TogglesField({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: FilterOption[];
}) {
  const on = new Set(splitIds(value));
  if (options.length === 0) return null;
  return (
    <fieldset style={{ border: 0, margin: 0, padding: 0 }}>
      <legend style={labelStyle}>{label}</legend>
      {options.map((o) => (
        <label
          key={o.value}
          style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, marginBottom: 4 }}
        >
          <input
            type="checkbox"
            checked={on.has(o.value)}
            onChange={(e) => {
              const next = new Set(on);
              if (e.target.checked) next.add(o.value);
              else next.delete(o.value);
              // In the options' order, so the URL doesn't depend on the clicking order.
              onChange(
                options
                  .filter((x) => next.has(x.value))
                  .map((x) => x.value)
                  .join(","),
              );
            }}
          />
          {o.label}
        </label>
      ))}
    </fieldset>
  );
}

/** A declared field, drawn with its piece. */
export function ReportFilterFieldView({
  field,
  value,
  onChange,
  report,
  draft = {},
}: {
  field: ReportFilterField;
  value: string;
  onChange: (value: string) => void;
  report: ReportFilterData | undefined;
  draft?: DraftFilters;
}) {
  switch (field.kind) {
    case "clients":
      return (
        <ClientsFilter
          value={value}
          onChange={onChange}
          label={field.label}
          internal={field.internal}
          deleted={field.deleted}
        />
      );
    case "text":
      return (
        <div>
          <FilterLabel htmlFor={`report-${field.param}`}>{field.label}</FilterLabel>
          <input
            id={`report-${field.param}`}
            className="input"
            value={value}
            placeholder={field.placeholder}
            maxLength={100}
            onChange={(e) => onChange(e.target.value.trimStart())}
            style={{ width: "100%" }}
          />
        </div>
      );
    case "toggles":
      return (
        <TogglesField
          label={field.label}
          value={value}
          onChange={onChange}
          options={optionsOf(field.options, report, draft)}
        />
      );
    case "checkbox":
      return (
        <label
          htmlFor={`report-${field.param}`}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            fontSize: 13,
            fontWeight: 600,
            color: "var(--text)",
            cursor: "pointer",
          }}
        >
          <input
            id={`report-${field.param}`}
            type="checkbox"
            checked={value === "1" || value === "true"}
            onChange={(e) => onChange(e.target.checked ? "1" : "")}
          />
          {field.label}
        </label>
      );
    case "groupBy":
      return (
        <GroupBySelect
          value={value}
          onChange={onChange}
          options={field.options}
          label={field.label}
        />
      );
    case "select":
      return (
        <OptionSelect
          id={`report-${field.param}`}
          label={field.label}
          value={value}
          onChange={onChange}
          allLabel={field.allLabel}
          options={optionsOf(field.options, report, draft)}
        />
      );
    case "multiSelect":
      return (
        <MultiSelectField
          id={`report-${field.param}`}
          label={field.label}
          value={value}
          onChange={onChange}
          allLabel={field.allLabel}
          addLabel={field.addLabel}
          options={optionsOf(field.options, report, draft)}
          parse={field.parse}
          format={field.format}
          caseInsensitive={field.caseInsensitive}
        />
      );
  }
}
