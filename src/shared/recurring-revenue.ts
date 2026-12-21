/**
 * Shared recurring-revenue math used by both Recurring Revenue reports
 * (`src/server/repositories/reports.ts`) and the Recurring Templates summary
 * (`src/client/pages/invoices.tsx`) so both places always agree (#980, #1084).
 */
import { lineAmountIn, moneyScale, parseMinor } from "./money";

const FREQUENCY_LABELS: Record<string, string> = {
  daily: "d",
  weekly: "w",
  "every 2 weeks": "2w",
  biweekly: "2w",
  "every 4 weeks": "4w",
  monthly: "m",
  "every 2 months": "2m",
  quarterly: "3m",
  "every 6 months": "6m",
  "semi-annually": "6m",
  yearly: "y",
  annually: "y",
  "every 2 years": "2y",
};

const NAMED_OCCURRENCES_PER_YEAR: Record<string, number> = {
  daily: 365,
  weekly: 52,
  biweekly: 26,
  "bi-weekly": 26,
  fortnightly: 26,
  semimonthly: 24,
  "semi-monthly": 24,
  monthly: 12,
  bimonthly: 6,
  "bi-monthly": 6,
  quarterly: 4,
  semiannually: 2,
  "semi-annually": 2,
  biannually: 2,
  yearly: 1,
  annually: 1,
  annual: 1,
};

const UNIT_PER_YEAR = { d: 365, w: 52, m: 12, y: 1 } as const;

function parseFrequencyCode(
  frequency: string | null | undefined,
): { count: number; unit: "d" | "w" | "m" | "y" } | null {
  const trimmed = (frequency ?? "").trim();
  const code = FREQUENCY_LABELS[trimmed.toLowerCase()] ?? trimmed;
  const m = /^(\d*)\s*([dwmy])$/i.exec(code);
  if (!m) return null;
  const count = Number(m[1] || 1);
  if (!Number.isFinite(count) || count < 1 || count > 366) return null;
  return { count, unit: m[2].toLowerCase() as "d" | "w" | "m" | "y" };
}

/** Billing occurrences per year for a recurring frequency string (defaults to monthly = 12). */
export function occurrencesPerYear(freq: string | null | undefined): number {
  const f = (freq ?? "").trim().toLowerCase();
  if (!f) return 12;
  if (NAMED_OCCURRENCES_PER_YEAR[f]) return NAMED_OCCURRENCES_PER_YEAR[f];
  const p = parseFrequencyCode(f);
  if (p) return UNIT_PER_YEAR[p.unit] / p.count;
  const m = f.match(/^(\d*)\s*([dwmy])/);
  if (m) {
    const k = Number(m[1] || 1) || 1;
    const per = UNIT_PER_YEAR[m[2] as "d" | "w" | "m" | "y"];
    return per / k;
  }
  return 12;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function num(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "string") {
    const parsed = Number(v.replaceAll(",", "").trim());
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

export type RecurringRevenueTemplate = {
  amount?: string | number | null;
  discountTotal?: string | number | null;
  currencyCode?: string | null;
  frequency?: string | null;
  linesJson?: unknown;
  rawJson?: unknown;
};

/**
 * A template's before-tax share of its invoiced total: its line subtotal less any discount,
 * divided by its total amount. Sales tax is excluded from recurring revenue (#980, #1084).
 */
export function recurringNetShare(
  profile: RecurringRevenueTemplate,
  fallbackCurrency = "USD",
): number {
  const raw = isRecord(profile.rawJson) ? profile.rawJson : null;
  const lines =
    Array.isArray(profile.linesJson) && profile.linesJson.length > 0
      ? (profile.linesJson as Array<Record<string, unknown>>)
      : Array.isArray(raw?.lines)
        ? (raw.lines as Array<Record<string, unknown>>)
        : [];
  const code = (
    profile.currencyCode ||
    (raw?.currency_code as string) ||
    fallbackCurrency
  ).toUpperCase();
  const decimals = moneyScale(code);
  const totalMinor = parseMinor(num(profile.amount), decimals);
  if (lines.length === 0 || totalMinor <= 0) return 1;
  const subtotalMinor = lines.reduce((sum, l) => {
    const cost = l.unitCost ?? l.unit_cost ?? l.rate ?? 0;
    const unitCost = isRecord(cost) ? cost.amount : cost;
    return (
      sum +
      parseMinor(
        lineAmountIn(num(l.qty ?? l.quantity ?? 1), num(unitCost as string | number), code),
        decimals,
      )
    );
  }, 0);
  const rawDiscount = raw?.discount_total;
  const discount =
    profile.discountTotal ?? (isRecord(rawDiscount) ? rawDiscount.amount : rawDiscount);
  const netMinor = subtotalMinor - parseMinor(num(discount), decimals);
  if (subtotalMinor <= 0 || netMinor >= totalMinor) return 1;
  return Math.max(0, netMinor) / totalMinor;
}

/**
 * Annualized before-tax recurring revenue in the currency's minor units (using at least 2 decimals,
 * matching the report engine).
 */
export function recurringAnnualMinor(
  profile: RecurringRevenueTemplate,
  fallbackCurrency = "USD",
): number {
  const raw = isRecord(profile.rawJson) ? profile.rawJson : null;
  const code = (
    profile.currencyCode ||
    (raw?.currency_code as string) ||
    fallbackCurrency
  ).toUpperCase();
  const decimals = moneyScale(code);
  const freq = profile.frequency || (raw?.frequency as string | null | undefined);
  const netShare = recurringNetShare(profile, code);
  return Math.round(
    parseMinor(num(profile.amount), decimals) * netShare * occurrencesPerYear(freq),
  );
}

/**
 * Monthly before-tax recurring revenue grouped by currency, sorted with `primaryCurrency` first
 * and remaining currencies alphabetically. Matches Recurring Revenue Annual & Details reports.
 */
export function recurringMonthlyByCurrency(
  profiles: readonly RecurringRevenueTemplate[],
  primaryCurrency = "USD",
): Array<[string, number]> {
  const lead = primaryCurrency.toUpperCase();
  const annualByCur = new Map<string, number>();
  for (const p of profiles) {
    const raw = isRecord(p.rawJson) ? p.rawJson : null;
    const cur = (p.currencyCode || (raw?.currency_code as string) || lead).toUpperCase();
    const annual = recurringAnnualMinor(p, cur);
    if (!Number.isFinite(annual)) continue;
    annualByCur.set(cur, (annualByCur.get(cur) ?? 0) + annual);
  }
  return [...annualByCur.entries()]
    .map(([cur, annualMinor]): [string, number] => {
      const decimals = moneyScale(cur);
      const factor = 10 ** decimals;
      return [cur, Math.round(annualMinor / 12) / factor];
    })
    .sort((a, b) => (a[0] === lead ? -1 : b[0] === lead ? 1 : a[0].localeCompare(b[0])));
}
