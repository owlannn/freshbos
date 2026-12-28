/**
 * Duplicate expense detection (#301), shared by the Expenses page, the duplicate check before saving
 * (/api/expenses/duplicates/check), emailed receipts and bank feeds.
 *
 * Two expenses look like duplicates when they cost the same, in the same currency, within a few
 * days, from the same or a similar merchant ("AMZN Mktp US" and "Amazon" are one merchant), or
 * when they carry the same receipt file. Each match has a score (0-100) and the reasons behind it,
 * so the app can say why it was flagged. How close is close enough is the business's sensitivity
 * (Settings → Expenses: strict, balanced or loose, or off).
 */
import { fromMinor } from "./business";

export const DUPLICATE_SENSITIVITIES = ["off", "strict", "balanced", "loose"] as const;
export type DuplicateSensitivity = (typeof DUPLICATE_SENSITIVITIES)[number];
export const DEFAULT_DUPLICATE_SENSITIVITY: DuplicateSensitivity = "balanced";

/** How far apart two dates may be, and the lowest score that is flagged, per sensitivity. */
export const SENSITIVITY_RULES: Record<
  Exclude<DuplicateSensitivity, "off">,
  { days: number; minScore: number; label: string; description: string }
> = {
  strict: {
    days: 0,
    minScore: 95,
    label: "Strict",
    description: "Same amount, same date and the same merchant (or the same receipt file).",
  },
  balanced: {
    days: 3,
    minScore: 70,
    label: "Balanced",
    description:
      "Same amount within 3 days, from the same or a similar merchant (or the same receipt file).",
  },
  loose: {
    days: 7,
    minScore: 55,
    label: "Loose",
    description: "Same amount within a week, from a similar merchant (or the same receipt file).",
  },
};

export function normalizeSensitivity(value: unknown): DuplicateSensitivity {
  return (DUPLICATE_SENSITIVITIES as readonly string[]).includes(String(value))
    ? (value as DuplicateSensitivity)
    : DEFAULT_DUPLICATE_SENSITIVITY;
}

/** The widest date window any sensitivity uses: what a server query needs to look at. */
export const MAX_DUPLICATE_DAYS = 7;

// ---------------------------------------------------------------------------
// Merchants
// ---------------------------------------------------------------------------

/** Short forms bank feeds and card statements use for well-known merchants. */
const MERCHANT_ALIASES: Record<string, string> = {
  amzn: "amazon",
  "amazon com": "amazon",
  "amazon mktplace": "amazon",
  "amazon marketplace": "amazon",
  goog: "google",
  msft: "microsoft",
  "apple com bill": "apple",
  "apple com": "apple",
  wmt: "walmart",
  "wal mart": "walmart",
  "uber trip": "uber",
  "uber eats": "uber eats",
  "starbucks coffee": "starbucks",
};

/** Words that say nothing about who was paid. */
const NOISE_WORDS = new Set([
  "inc",
  "llc",
  "ltd",
  "limited",
  "corp",
  "corporation",
  "co",
  "company",
  "the",
  "com",
  "net",
  "org",
  "io",
  "www",
  "gmbh",
  "sarl",
  "plc",
  "pty",
  "bv",
  "us",
  "usa",
  "ca",
  "uk",
  "mktp",
  "mktplace",
  "marketplace",
  "pos",
  "purchase",
  "debit",
  "credit",
  "card",
  "visa",
  "mastercard",
  "ach",
  "payment",
  "pmt",
  "online",
  "store",
  "bill",
  "recurring",
  "sq",
  "tst",
  "sp",
  "pp",
  "paypal",
]);

const MAX_MERCHANT_LENGTH = 300;
const MERCHANT_ALIAS_RES = Object.entries(MERCHANT_ALIASES).map(
  ([from, to]) => [new RegExp(`\\b${from}\\b`, "g"), to] as const,
);

/**
 * A merchant name reduced to what identifies it: lowercase, accents, card processor prefixes
 * ("SQ *", "TST*", "PAYPAL *"), store numbers, reference codes and words like Inc or Mktp dropped,
 * and well-known short forms spelled out. "AMZN Mktp US*2K4AB1" and "Amazon.com, Inc." are both
 * "amazon".
 */
export function normalizeMerchant(name: string | null | undefined): string {
  let s = String(name ?? "")
    .slice(0, MAX_MERCHANT_LENGTH)
    .normalize("NFKD")
    .replaceAll(/[̀-ͯ]/g, "")
    .toLowerCase();
  // A reference after "*" ("AMZN Mktp US*2K4AB1", "SQ *JOES COFFEE" keeps the name before or after).
  s = s.replaceAll(/\*\s*[a-z0-9]*\d[a-z0-9]*/g, " ");
  s = s
    .replaceAll(/https?:\/\/\S+/g, " ")
    // "Joe's" is "joes".
    .replaceAll(/['\u2019`]/g, "")
    .replaceAll(/[^a-z0-9]+/g, " ")
    // Store numbers, card digits and dates.
    .replaceAll(/\b[a-z]*\d[a-z0-9]*\b/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
  for (const [re, to] of MERCHANT_ALIAS_RES) {
    s = s.replaceAll(re, to);
  }
  const words = s.split(" ").filter((w) => w && !NOISE_WORDS.has(w));
  // "amazon amazon" (an alias next to the name) is one word.
  return words.filter((w, i) => w !== words[i - 1]).join(" ");
}

type PreparedMerchant = {
  norm: string;
  compact: string;
  words: string[];
  wordSet: Set<string>;
  bigrams: Map<string, number>;
  bigramTotal: number;
};

function prepareMerchant(name: string | null | undefined): PreparedMerchant | null {
  const norm = normalizeMerchant(name);
  if (!norm) return null;
  const words = norm.split(" ");
  const compact = norm.replaceAll(" ", "");
  const bg = bigrams(norm);
  let bigramTotal = 0;
  for (const n of bg.values()) bigramTotal += n;
  return { norm, compact, words, wordSet: new Set(words), bigrams: bg, bigramTotal };
}

function preparedMerchantSimilarity(
  x: PreparedMerchant | null,
  y: PreparedMerchant | null,
): number | null {
  if (!x || !y) return null;
  if (x.norm === y.norm) return 1;
  const [short, longSet] =
    x.words.length <= y.words.length ? [x.words, y.wordSet] : [y.words, x.wordSet];
  if (short.every((w) => longSet.has(w))) return 0.9;
  if (x.compact === y.compact) return 1;
  let common = 0;
  for (const [g, n] of x.bigrams) common += Math.min(n, y.bigrams.get(g) ?? 0);
  const total = x.bigramTotal + y.bigramTotal;
  return total ? (2 * common) / total : 0;
}

function bigrams(s: string): Map<string, number> {
  const out = new Map<string, number>();
  const t = s.replaceAll(" ", "");
  for (let i = 0; i < t.length - 1; i++) {
    const g = t.slice(i, i + 2);
    out.set(g, (out.get(g) ?? 0) + 1);
  }
  return out;
}

/**
 * How alike two merchant names are, 0 to 1: 1 for the same normalized name, 0.9 when one is part of
 * the other ("Joe's Coffee" and "Joe's Coffee Downtown"), otherwise the share of letter pairs they
 * have in common. Null when either name is missing.
 */
export function merchantSimilarity(
  a: string | null | undefined,
  b: string | null | undefined,
): number | null {
  return preparedMerchantSimilarity(prepareMerchant(a), prepareMerchant(b));
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

/** An expense (saved or about to be) as duplicate detection sees it. */
export type DuplicateCandidate = {
  sourceId?: string;
  /** YYYY-MM-DD. */
  date: string | null;
  /** The total paid, in minor units (cents). */
  /** In thousandths (#460). */
  amountMinor: number;
  currency: string;
  vendor: string | null;
  /** SHA-256 of each receipt file attached. */
  receiptHashes?: string[];
};

export type DuplicateMatch = {
  sourceId: string;
  /** 0-100: how sure the match is. */
  score: number;
  /** Why it was flagged, in words ("Same amount", "2 days apart", "Similar merchant"...). */
  reasons: string[];
};

const DAY_MS = 86_400_000;

/**
 * Caps on scoring, so thousands of look-alike expenses (same amount, same days) can't stall the
 * Expenses page or an import: pairs scored per same-amount group, and rows scored per candidate.
 * Real books come nowhere near them: a pair is only scored when the dates are within a week.
 */
export const MAX_DUPLICATE_BUCKET_PAIRS = 20_000;
export const MAX_SCORED_PER_ROW = 100;

type PreparedCandidate<T extends DuplicateCandidate = DuplicateCandidate> = {
  raw: T;
  currency: string;
  day: number | null;
  merchant: PreparedMerchant | null;
  hashes: Set<string>;
};

function parseDay(date: string | null | undefined): number | null {
  if (!date) return null;
  const ms = Date.parse(`${date.slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(ms) ? Math.round(ms / DAY_MS) : null;
}

function prepareCandidate<T extends DuplicateCandidate>(c: T): PreparedCandidate<T> {
  return {
    raw: c,
    currency: c.currency.toUpperCase(),
    day: parseDay(c.date),
    merchant: prepareMerchant(c.vendor),
    hashes: new Set((c.receiptHashes ?? []).filter(Boolean)),
  };
}

function scorePrepared(
  a: PreparedCandidate,
  b: PreparedCandidate,
  sensitivity: DuplicateSensitivity,
): { score: number; reasons: string[] } | null {
  if (sensitivity === "off") return null;
  const rules = SENSITIVITY_RULES[sensitivity];
  if (a.hashes.size && b.hashes.size) {
    for (const h of a.hashes) {
      if (b.hashes.has(h)) return { score: 100, reasons: ["The same receipt file is attached"] };
    }
  }

  if (a.raw.amountMinor <= 0 || a.raw.amountMinor !== b.raw.amountMinor) return null;
  if (a.currency !== b.currency) return null;
  if (a.day === null || b.day === null) return null;
  const days = Math.abs(a.day - b.day);
  if (days > rules.days) return null;

  const reasons = ["Same amount"];
  let score = 40;
  if (days === 0) {
    score += 35;
    reasons.push("Same date");
  } else {
    score += 35 * (1 - days / (rules.days + 1));
    reasons.push(`${days} day${days === 1 ? "" : "s"} apart`);
  }
  const similar = preparedMerchantSimilarity(a.merchant, b.merchant);
  if (similar === null) {
    score += 10;
    reasons.push("No merchant on one of them");
  } else if (similar >= 0.99) {
    score += 25;
    reasons.push("Same merchant");
  } else if (similar >= 0.6) {
    score += 25 * similar;
    reasons.push(`Similar merchant (${a.raw.vendor?.trim()} / ${b.raw.vendor?.trim()})`);
  } else {
    score -= 30;
    reasons.push("Different merchants");
  }
  return { score: Math.round(Math.max(0, Math.min(100, score))), reasons };
}

/**
 * Scores one pair. The same receipt file is always a duplicate (100). Otherwise the amounts and
 * currencies must be equal, and the dates no further apart than the sensitivity allows: the score
 * is 40 for the amount, up to 35 for the dates (all of it on the same day) and up to 25 for the
 * merchant; two clearly different merchants take 30 off. Null when it isn't a match at all.
 */
export function scoreDuplicate(
  a: DuplicateCandidate,
  b: DuplicateCandidate,
  sensitivity: DuplicateSensitivity = DEFAULT_DUPLICATE_SENSITIVITY,
): { score: number; reasons: string[] } | null {
  return scorePrepared(prepareCandidate(a), prepareCandidate(b), sensitivity);
}

/** Whether a scored pair is flagged at this sensitivity. */
export function isFlagged(score: number, sensitivity: DuplicateSensitivity): boolean {
  return sensitivity !== "off" && score >= SENSITIVITY_RULES[sensitivity].minScore;
}

/** Existing expenses that `candidate` looks like a duplicate of, best match first. */
export function findDuplicatesOf(
  candidate: DuplicateCandidate,
  existing: DuplicateCandidate[],
  sensitivity: DuplicateSensitivity = DEFAULT_DUPLICATE_SENSITIVITY,
): DuplicateMatch[] {
  if (sensitivity === "off") return [];
  const prepA = prepareCandidate(candidate);
  const out: DuplicateMatch[] = [];
  for (const e of existing) {
    if (!e.sourceId || (candidate.sourceId && e.sourceId === candidate.sourceId)) continue;
    const s = scorePrepared(prepA, prepareCandidate(e), sensitivity);
    if (s && isFlagged(s.score, sensitivity)) out.push({ sourceId: e.sourceId, ...s });
  }
  return out.sort((x, y) => y.score - x.score);
}

/** Whether two prepared rows could match at all: the same receipt file, or dated close enough. */
function mayMatch(a: PreparedCandidate, b: PreparedCandidate, days: number): boolean {
  if (a.day !== null && b.day !== null && Math.abs(a.day - b.day) <= days) return true;
  if (a.hashes.size && b.hashes.size) for (const h of a.hashes) if (b.hashes.has(h)) return true;
  return false;
}

/**
 * Prepares a pool of existing expenses once so many candidates (e.g. a statement import batch) can
 * be matched against it without re-normalizing the pool on every row. Each candidate is scored only
 * against rows of the same amount and currency dated within the sensitivity's window (or with the
 * same receipt file), at most MAX_SCORED_PER_ROW of them.
 */
export function createDuplicateMatcher(
  existing: DuplicateCandidate[],
  sensitivity: DuplicateSensitivity = DEFAULT_DUPLICATE_SENSITIVITY,
): (candidate: DuplicateCandidate) => DuplicateMatch[] {
  if (sensitivity === "off") return () => [];
  type Prepared = PreparedCandidate<DuplicateCandidate & { sourceId: string }>;
  const maxDays = SENSITIVITY_RULES[sensitivity].days;
  const buckets = new Map<string, { dated: Prepared[]; byHash: Map<string, Prepared[]> }>();
  for (const e of existing) {
    if (!e.sourceId) continue;
    const prep = prepareCandidate(e as DuplicateCandidate & { sourceId: string });
    const key = `${prep.currency}|${prep.raw.amountMinor}`;
    let bucket = buckets.get(key);
    if (!bucket) buckets.set(key, (bucket = { dated: [], byHash: new Map() }));
    if (prep.day !== null) bucket.dated.push(prep);
    for (const h of prep.hashes) {
      const list = bucket.byHash.get(h) ?? [];
      list.push(prep);
      bucket.byHash.set(h, list);
    }
  }
  for (const bucket of buckets.values()) bucket.dated.sort((x, y) => x.day! - y.day!);
  return (candidate) => {
    const prepA = prepareCandidate(candidate);
    const bucket = buckets.get(`${prepA.currency}|${prepA.raw.amountMinor}`);
    if (!bucket) return [];
    const picked = new Set<Prepared>();
    for (const h of prepA.hashes) for (const p of bucket.byHash.get(h) ?? []) picked.add(p);
    if (prepA.day !== null) {
      const { dated } = bucket;
      // The first row dated on or after day - maxDays.
      let lo = 0;
      let hi = dated.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (dated[mid].day! < prepA.day - maxDays) lo = mid + 1;
        else hi = mid;
      }
      for (let k = lo; k < dated.length && dated[k].day! <= prepA.day + maxDays; k++) {
        if (picked.size >= MAX_SCORED_PER_ROW) break;
        picked.add(dated[k]);
      }
    }
    const out: DuplicateMatch[] = [];
    for (const prepB of picked) {
      if (candidate.sourceId && prepB.raw.sourceId === candidate.sourceId) continue;
      const s = scorePrepared(prepA, prepB, sensitivity);
      if (s && isFlagged(s.score, sensitivity)) out.push({ sourceId: prepB.raw.sourceId, ...s });
    }
    return out.sort((x, y) => y.score - x.score);
  };
}

/**
 * A match at least this sure is treated as the same expense: an import skips it unless the user
 * ticks it (#338). Same amount, same merchant and at most a day apart scores 90 or more.
 */
export const HIGH_CONFIDENCE_DUPLICATE_SCORE = 90;

/** Whether a match is sure enough to skip by default. */
export function isHighConfidenceDuplicate(score: number): boolean {
  return score >= HIGH_CONFIDENCE_DUPLICATE_SCORE;
}

/**
 * Rows of one import (a CSV file) that repeat an earlier row of the same file: for each row, the
 * best flagged match among the rows before it (`index` is that row's position), or null. Rows are
 * compared within the same amount and currency, so a file of thousands of rows stays fast.
 */
export function duplicatesWithinBatch(
  rows: DuplicateCandidate[],
  sensitivity: DuplicateSensitivity = DEFAULT_DUPLICATE_SENSITIVITY,
): Array<{ index: number; score: number; reasons: string[] } | null> {
  const out: Array<{ index: number; score: number; reasons: string[] } | null> = rows.map(
    () => null,
  );
  if (sensitivity === "off") return out;
  const prepared = rows.map(prepareCandidate);
  const maxDays = SENSITIVITY_RULES[sensitivity].days;
  const seen = new Map<string, number[]>();
  prepared.forEach((row, i) => {
    const key = `${row.currency}|${row.raw.amountMinor}`;
    const earlier = seen.get(key) ?? [];
    let best: { index: number; score: number; reasons: string[] } | null = null;
    let scored = 0;
    for (const j of earlier) {
      // Only rows that could match are scored, and at most MAX_SCORED_PER_ROW of them.
      if (!mayMatch(row, prepared[j], maxDays)) continue;
      if (++scored > MAX_SCORED_PER_ROW) break;
      const s = scorePrepared(row, prepared[j], sensitivity);
      if (s && isFlagged(s.score, sensitivity) && (!best || s.score > best.score)) {
        best = { index: j, ...s };
      }
    }
    out[i] = best;
    earlier.push(i);
    seen.set(key, earlier);
  });
  return out;
}

export type DuplicateGroup = {
  /** Sorted expense ids: what "Keep all" stores, so a reviewed group stays dismissed. */
  signature: string;
  sourceIds: string[];
  /** The best score between any two members, and the reasons for it. */
  score: number;
  reasons: string[];
};

/**
 * Groups of expenses that look like duplicates of each other (a pair, or a chain of pairs).
 * Candidates are compared within the same amount and currency (or the same receipt file), so this
 * stays fast on thousands of expenses.
 */
export function findDuplicateGroups(
  expenses: DuplicateCandidate[],
  sensitivity: DuplicateSensitivity = DEFAULT_DUPLICATE_SENSITIVITY,
): DuplicateGroup[] {
  if (sensitivity === "off") return [];
  const rows = expenses
    .filter((e): e is DuplicateCandidate & { sourceId: string } => Boolean(e.sourceId))
    .map(prepareCandidate);
  const parent = new Map<string, string>(rows.map((e) => [e.raw.sourceId, e.raw.sourceId]));
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root)!;
    parent.set(id, root);
    return root;
  };
  const best = new Map<string, { score: number; reasons: string[] }>();
  const link = (
    a: PreparedCandidate<DuplicateCandidate & { sourceId: string }>,
    b: PreparedCandidate<DuplicateCandidate & { sourceId: string }>,
  ) => {
    const s = scorePrepared(a, b, sensitivity);
    if (!s || !isFlagged(s.score, sensitivity)) return;
    const ra = find(a.raw.sourceId);
    const rb = find(b.raw.sourceId);
    if (ra !== rb) parent.set(rb, ra);
    const root = find(a.raw.sourceId);
    const prev = [best.get(ra), best.get(rb), best.get(root)].filter(Boolean) as Array<{
      score: number;
      reasons: string[];
    }>;
    const top = [s, ...prev].sort((x, y) => y.score - x.score)[0];
    best.set(root, top);
  };
  const buckets = new Map<
    string,
    Array<PreparedCandidate<DuplicateCandidate & { sourceId: string }>>
  >();
  for (const e of rows) {
    const key = `${e.currency}|${e.raw.amountMinor}`;
    const list = buckets.get(key) ?? [];
    list.push(e);
    buckets.set(key, list);
  }
  const maxDays = SENSITIVITY_RULES[sensitivity].days;
  for (const list of buckets.values()) {
    if (list.length < 2) continue;
    list.sort((x, y) => String(x.raw.date).localeCompare(String(y.raw.date)));
    let checked = 0;
    for (let i = 0; i < list.length && checked < MAX_DUPLICATE_BUCKET_PAIRS; i++) {
      for (let j = i + 1; j < list.length && checked < MAX_DUPLICATE_BUCKET_PAIRS; j++) {
        if (list[i].day !== null && list[j].day !== null && list[j].day! - list[i].day! > maxDays) {
          break;
        }
        // Every pair looked at counts towards the cap, skipped ones too: identical rows are all
        // skipped once grouped, and must not loop past it.
        checked += 1;
        // Once two entries are already in the same group with a max score, skip redundant scoring.
        const ri = find(list[i].raw.sourceId);
        if (ri === find(list[j].raw.sourceId) && (best.get(ri)?.score ?? 0) >= 100) continue;
        link(list[i], list[j]);
      }
    }
  }
  // The same receipt file, whatever the amounts say.
  const byHash = new Map<
    string,
    Array<PreparedCandidate<DuplicateCandidate & { sourceId: string }>>
  >();
  for (const e of rows) {
    for (const h of e.hashes) {
      const list = byHash.get(h) ?? [];
      list.push(e);
      byHash.set(h, list);
    }
  }
  for (const list of byHash.values()) for (let i = 1; i < list.length; i++) link(list[0], list[i]);

  const members = new Map<string, string[]>();
  for (const e of rows) {
    const root = find(e.raw.sourceId);
    const list = members.get(root) ?? [];
    list.push(e.raw.sourceId);
    members.set(root, list);
  }
  const groups: DuplicateGroup[] = [];
  for (const [root, ids] of members) {
    if (ids.length < 2) continue;
    const sorted = [...ids].sort();
    const top = best.get(root) ?? { score: 0, reasons: [] };
    groups.push({ signature: sorted.join(","), sourceIds: sorted, ...top });
  }
  return groups;
}

/** "This looks like the $42.50 Acme expense from Mar 3": the warning before saving. */
export function duplicateHeadline(
  existing: { vendor?: string | null; date?: string | null; amountMinor: number; currency: string },
  format: { money: (amount: number, currency: string) => string; date: (iso: string) => string },
): string {
  const amount = format.money(fromMinor(existing.amountMinor, 3), existing.currency);
  const vendor = existing.vendor?.trim();
  const date = existing.date ? ` from ${format.date(existing.date)}` : "";
  return `This looks like the ${amount}${vendor ? ` ${vendor}` : ""} expense${date}.`;
}

/**
 * The New Expense body for Duplicate (#276): a copy of every field the expense has (category,
 * taxes, client, project, billable, personal and markup), dated `date`. Accepts either snake_case
 * rows from GET /api/expenses/:id or camelCase rows from getResource. The amount is the total paid
 * and the taxes keep their amounts, so the copy books exactly what the original does.
 */
export function duplicateExpenseBody(
  expense: Record<string, unknown>,
  taxes: ReadonlyArray<Record<string, unknown>>,
  date: string,
): Record<string, unknown> {
  const text = (v: unknown) => (v === null || v === undefined || v === "" ? null : String(v));
  const ordered = [...taxes].sort((a, b) => Number(a.slot ?? 0) - Number(b.slot ?? 0)).slice(0, 2);
  const body: Record<string, unknown> = {
    vendor: text(expense.vendor),
    categorySourceId: text(expense.category_source_id ?? expense.categorySourceId),
    date,
    notes: text(expense.notes) ?? "",
    amount: String(expense.amount ?? "0"),
    taxInclusive: true,
    currencyCode: text(expense.currency_code ?? expense.currencyCode) ?? undefined,
    clientSourceId: text(expense.client_source_id ?? expense.clientSourceId),
    projectSourceId: text(expense.project_source_id ?? expense.projectSourceId),
    billable: Boolean(Number(expense.billable ?? 0)),
    isPersonal: Boolean(Number(expense.is_personal ?? expense.isPersonal ?? 0)),
    markupPercent: Number(expense.markup_percent ?? expense.markupPercent ?? 0) || 0,
  };
  ordered.forEach((t, i) => {
    body[`taxName${i + 1}`] = text(t.tax_name ?? t.taxName);
    body[`taxPercent${i + 1}`] = text(t.tax_percent ?? t.taxPercent);
    body[`taxAmount${i + 1}`] = text(t.tax_amount ?? t.taxAmount);
  });
  const compounded = expense.compounded_tax ?? expense.compoundedTax;
  if (ordered.length === 2 && compounded !== undefined && compounded !== null)
    body.compoundedTax = Boolean(Number(compounded));
  return body;
}
