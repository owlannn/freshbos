/**
 * Cash-basis allocation (#172): how each payment on an invoice or bill splits into its pre-tax
 * amount and its tax, in integer minor units.
 *
 * Rounding each payment on its own loses or gains cents: three payments of 35.00 on a 105.00
 * invoice (100.00 + 5.00 tax) give 33.33 income each, 99.99 in all. Instead, the payments on a
 * document are put in a stable order (date, then id) and each one takes the change in the
 * rounded cumulative amount:
 *
 *   cumulative net after a payment = round(net × paid so far / total)
 *   payment's net = cumulative net after − cumulative net before;  its tax = payment − its net
 *
 * So every payment's net plus tax is exactly the payment, a fully paid document carries exactly
 * its net and tax, and because each payment's share depends only on the payments before it, any
 * date range starts from the position the earlier payments left: adjacent periods add up to the
 * combined report. A deleted payment simply isn't in the order. What is paid beyond a document's
 * total is not income, cost or tax: client credit on an invoice, a supplier credit on a bill. The Profit and Loss, the Sales Tax Summary and the
 * dashboard all read these allocations, so they agree to the cent.
 *
 * Splitting further (a payment's tax over GST and PST, its cost over a bill's categories, its
 * taxable sales over an invoice's lines, #858, #859) works the same way: the cumulative amount at
 * each position is apportioned over the parts, and a payment takes the change. The apportionment is
 * a divisor method (Webster / Sainte-Laguë, `apportionMinor`): unlike largest remainder it is
 * house-monotone, so a larger cumulative amount never takes a cent away from a part. A positive
 * payment therefore never makes a category or a tax go negative, no part goes past what was billed
 * for it, periods add up, and ties break on the parts' keys (their content), never on line order.
 *
 * Signed documents (#871, #872): an exchange invoice can carry a negative return line, so its tax
 * (or its net) can be negative or bigger than its total. Nothing is clamped: once a document is
 * settled its cash-basis net and each signed tax equal its accrual amounts exactly. Signed parts are
 * split as two monotone amounts, the positive parts' and the negative parts' (`signedPartsAt`),
 * whose difference is the step's exact signed amount, so an all-positive document is split exactly
 * as before and never shows a reversal it doesn't have.
 *
 * Amounts are minor units at the currency's scale; a whole-unit currency (JPY) counts in steps of
 * `unitMinor` (100), so no share is a fraction of a yen.
 */

export type CashEntry = {
  /** Unique within the document; breaks ties between entries on the same date. */
  id: string;
  /** YYYY-MM-DD. */
  date: string;
  /** Signed: a payment is positive, a refund negative. */
  amountMinor: number;
  /**
   * A document with a zero total that is settled without cash (an exchange invoice whose return
   * line offsets the sale, #872): this entry carries its signed net and tax, with no cash.
   */
  settles?: boolean;
};

export type CashStep = CashEntry & {
  /** Amount paid toward the document's total before and after this entry. */
  beforeMinor: number;
  afterMinor: number;
  /** The part of this entry that pays the document (all of it, unless the document is capped). */
  allocatedMinor: number;
  /** The part paid beyond the document's total (capped documents only): not net and not tax. */
  excessMinor: number;
  /** This entry's pre-tax share and its tax share (netMinor + taxMinor === allocatedMinor). */
  netMinor: number;
  taxMinor: number;
};

export type CashDocument = {
  /** The document's total (net + tax) and its pre-tax amount, in minor units. */
  grossMinor: number;
  netMinor: number;
  /** The smallest amount the currency holds, in minor units: 1, or 100 for JPY. */
  unitMinor: number;
  steps: CashStep[];
};

/** a × b / c, rounded half away from zero, without losing precision on large values. */
function mulDivRound(a: number, b: number, c: number): number {
  const num = BigInt(a) * BigInt(b);
  const den = BigInt(c);
  const neg = num < 0n !== den < 0n;
  const n = num < 0n ? -num : num;
  const d = den < 0n ? -den : den;
  const q = (n * 2n + d) / (d * 2n);
  return Number(neg ? -q : q);
}

/**
 * The share of `partMinor` (a part of `grossMinor`) that `positionMinor` paid so far carries, in
 * whole `unitMinor` steps (whole yen for JPY).
 */
export function cumulativeShareMinor(
  partMinor: number,
  grossMinor: number,
  positionMinor: number,
  unitMinor = 1,
): number {
  if (grossMinor <= 0) return 0;
  if (unitMinor <= 1) return mulDivRound(partMinor, positionMinor, grossMinor);
  return mulDivRound(partMinor, positionMinor, grossMinor * unitMinor) * unitMinor;
}

/** The share of `partMinor` one step carries: the change in its cumulative share. */
export function stepShareMinor(
  partMinor: number,
  grossMinor: number,
  step: Pick<CashStep, "beforeMinor" | "afterMinor">,
  unitMinor = 1,
): number {
  return (
    cumulativeShareMinor(partMinor, grossMinor, step.afterMinor, unitMinor) -
    cumulativeShareMinor(partMinor, grossMinor, step.beforeMinor, unitMinor)
  );
}

/** One part an amount is apportioned over: its size, and a key that orders ties by content. */
export type ApportionPart = { minor: number; key: string };

/**
 * Apportions `totalMinor` over `parts` in whole `unitMinor` steps by the Webster / Sainte-Laguë
 * divisor method: the result for a total is the `total` highest of the priorities
 * part / (k + ½), k = 0 … part − 1 (ties: the smaller key, then the smaller k), so it depends on the
 * total alone and only ever grows with it (no Alabama paradox, #858). While the total is within the
 * parts' sum each part is capped at its own size, and the whole sum gives every part exactly its
 * size; past it (parts that don't add up to the document) the priorities simply continue. A
 * negative total is apportioned by its size, negated. Parts are sizes: negative ones count as 0.
 */
export function apportionMinor(
  parts: ApportionPart[],
  totalMinor: number,
  unitMinor = 1,
): number[] {
  const unit = Math.max(1, unitMinor);
  const sign = totalMinor < 0 ? -1 : 1;
  const sizes = parts.map((p) => BigInt(Math.max(0, Math.round(p.minor / unit))));
  const total = BigInt(Math.round(Math.abs(totalMinor) / unit));
  const sum = sizes.reduce((a, b) => a + b, 0n);
  const out = sizes.map(() => 0n);
  if (total === 0n || parts.length === 0) return out.map(() => 0);
  if (sum === 0n) {
    // Nothing to weigh by: the part with the smallest key takes it all.
    const first = parts.map((p, i) => i).sort((a, b) => cmpKey(parts[a].key, parts[b].key))[0];
    out[first] = total;
    return out.map((v) => sign * Number(v) * unit);
  }
  const capped = total <= sum;
  // Webster's rounding of the exact quota, then add or remove by priority to reach the total.
  for (let i = 0; i < sizes.length; i++) {
    const q = (sizes[i] * total * 2n + sum) / (sum * 2n);
    out[i] = capped && q > sizes[i] ? sizes[i] : q;
  }
  // Priority of a part's next unit (a = what it has): size / (a + ½); compared exactly.
  const before = (i: number, j: number, ai: bigint, aj: bigint) => {
    const l = sizes[i] * (2n * aj + 1n);
    const r = sizes[j] * (2n * ai + 1n);
    if (l !== r) return l > r;
    return cmpKey(parts[i].key, parts[j].key) < 0 || (parts[i].key === parts[j].key && i < j);
  };
  let have = out.reduce((a, b) => a + b, 0n);
  if (have < total) {
    const heap: number[] = [];
    for (let i = 0; i < sizes.length; i++) {
      if (sizes[i] === 0n || (capped && out[i] >= sizes[i])) continue;
      heap.push(i);
    }
    const higher = (a: number, b: number) => before(a, b, out[a], out[b]);
    const siftDown = (start: number) => {
      let idx = start;
      const len = heap.length;
      while (true) {
        const left = idx * 2 + 1;
        const right = left + 1;
        let top = idx;
        if (left < len && higher(heap[left], heap[top])) top = left;
        if (right < len && higher(heap[right], heap[top])) top = right;
        if (top === idx) break;
        const tmp = heap[idx];
        heap[idx] = heap[top];
        heap[top] = tmp;
        idx = top;
      }
    };
    for (let i = (heap.length >> 1) - 1; i >= 0; i--) siftDown(i);
    while (have < total && heap.length > 0) {
      const best = heap[0];
      out[best] += 1n;
      have += 1n;
      if (capped && out[best] >= sizes[best]) {
        const last = heap.pop()!;
        if (heap.length > 0) {
          heap[0] = last;
          siftDown(0);
        }
      } else {
        siftDown(0);
      }
    }
  } else if (have > total) {
    // The unit ranked last among those given out: the smallest priority size / (a − ½).
    const heap: number[] = [];
    for (let i = 0; i < sizes.length; i++) {
      if (out[i] === 0n) continue;
      heap.push(i);
    }
    const lower = (a: number, b: number) => before(b, a, out[b] - 1n, out[a] - 1n);
    const siftDown = (start: number) => {
      let idx = start;
      const len = heap.length;
      while (true) {
        const left = idx * 2 + 1;
        const right = left + 1;
        let top = idx;
        if (left < len && lower(heap[left], heap[top])) top = left;
        if (right < len && lower(heap[right], heap[top])) top = right;
        if (top === idx) break;
        const tmp = heap[idx];
        heap[idx] = heap[top];
        heap[top] = tmp;
        idx = top;
      }
    };
    for (let i = (heap.length >> 1) - 1; i >= 0; i--) siftDown(i);
    while (have > total && heap.length > 0) {
      const worst = heap[0];
      out[worst] -= 1n;
      have -= 1n;
      if (out[worst] === 0n) {
        const last = heap.pop()!;
        if (heap.length > 0) {
          heap[0] = last;
          siftDown(0);
        }
      } else {
        siftDown(0);
      }
    }
  }
  return out.map((v) => sign * Number(v) * unit);
}

const cmpKey = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Each part's share of one step: the change in its apportioned share of the cumulative amount. */
export function stepPartsMinor(
  parts: ApportionPart[],
  cumulativeAt: (positionMinor: number) => number,
  step: Pick<CashStep, "beforeMinor" | "afterMinor">,
  unitMinor = 1,
): number[] {
  const after = apportionMinor(parts, cumulativeAt(step.afterMinor), unitMinor);
  const before = apportionMinor(parts, cumulativeAt(step.beforeMinor), unitMinor);
  return after.map((v, i) => v - before[i]);
}

const byDateThenId = (a: CashEntry, b: CashEntry) =>
  a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/**
 * Allocate a document's payments. With no positive total, or no tax, each payment is all net.
 * The pre-tax amount isn't clamped: an exchange with a negative taxed return line has a net above
 * its total (its tax is negative), and a full payment carries all of it (#872).
 *
 * `capAtTotal` (invoices and bills): only what pays the document, up to its total, is allocated.
 * What is paid beyond it is the step's `excessMinor`: on an invoice an overpayment, which becomes
 * client credit (a liability, #68); on a bill a supplier credit (an asset, #233). Either way it is
 * neither income, cost nor tax. Without it, every payment is allocated at the document's ratio.
 *
 * A document with a zero total settles on its `settles` entry (no cash): that step carries its
 * signed net and tax, at positions 0 → 1 (see docShareMinor).
 */
export function allocateCash(
  grossMinor: number,
  netMinor: number,
  entries: CashEntry[],
  opts: { capAtTotal?: boolean; unitMinor?: number } = {},
): CashDocument {
  const unitMinor = Math.max(1, opts.unitMinor ?? 1);
  // A zero total with a pre-tax amount (an offset exchange) settles on its `settles` entry; with
  // nothing to share out either, each payment is all net, as before.
  const zero = grossMinor === 0 && netMinor !== 0;
  const net = grossMinor > 0 || zero ? netMinor : 0;
  const counted = (paid: number) =>
    opts.capAtTotal ? Math.min(Math.max(grossMinor, 0), Math.max(0, paid)) : paid;
  let paid = 0;
  let settled = false;
  const steps: CashStep[] = [...entries].sort(byDateThenId).map((e) => {
    if (e.settles) {
      // Only a zero-total document settles this way, once.
      const settles = zero && !settled;
      settled ||= settles;
      return {
        ...e,
        beforeMinor: 0,
        afterMinor: settles ? 1 : 0,
        allocatedMinor: 0,
        excessMinor: e.amountMinor,
        netMinor: settles ? net : 0,
        taxMinor: settles ? -net : 0,
      };
    }
    const beforeMinor = settled ? 1 : counted(paid);
    paid += e.amountMinor;
    const afterMinor = settled ? 1 : counted(paid);
    const allocatedMinor = zero ? (opts.capAtTotal ? 0 : e.amountMinor) : afterMinor - beforeMinor;
    const step = {
      ...e,
      beforeMinor,
      afterMinor,
      allocatedMinor,
      excessMinor: e.amountMinor - allocatedMinor,
      netMinor: 0,
      taxMinor: 0,
    };
    step.netMinor = zero
      ? allocatedMinor
      : grossMinor > 0
        ? stepShareMinor(net, grossMinor, step, unitMinor)
        : allocatedMinor;
    step.taxMinor = allocatedMinor - step.netMinor;
    return step;
  });
  return { grossMinor, netMinor: net, unitMinor, steps };
}

/**
 * The share of `partMinor` a document carries at a position: its cumulative share of what is paid,
 * or for a zero-total document, all of it once settled (position 1). Odd in the position, so a
 * refund (a negative position) gives the share back.
 */
export function docShareMinor(doc: CashDocument, partMinor: number, positionMinor: number): number {
  if (doc.grossMinor > 0)
    return cumulativeShareMinor(partMinor, doc.grossMinor, positionMinor, doc.unitMinor);
  return positionMinor >= 1 ? partMinor : positionMinor <= -1 ? -partMinor : 0;
}

/** The cumulative tax at a position: what is paid less its pre-tax share. */
export function cumulativeTaxMinor(doc: CashDocument, positionMinor: number): number {
  if (doc.grossMinor > 0)
    return (
      positionMinor -
      cumulativeShareMinor(doc.netMinor, doc.grossMinor, positionMinor, doc.unitMinor)
    );
  return docShareMinor(doc, doc.grossMinor - doc.netMinor, positionMinor);
}

/**
 * Signed parts at a position (#872): `totalAt(position)` is the cumulative signed amount to split
 * (it reaches the parts' sum when the document is settled, and moves monotonically toward it). The
 * positive parts' cumulative amount and the negative parts' are each monotone, their difference is
 * exactly `totalAt`, and each is apportioned over its parts (apportionMinor). With no negative part
 * this is apportionMinor itself.
 */
export function signedPartsAt(
  doc: CashDocument,
  parts: ApportionPart[],
  totalAt: (positionMinor: number) => number,
  positionMinor: number,
): number[] {
  if (positionMinor < 0)
    return signedPartsAt(doc, parts, (p) => -totalAt(-p), -positionMinor).map((v) => -v || 0);
  const pos = parts.map((p) => ({ minor: Math.max(0, p.minor), key: p.key }));
  const neg = parts.map((p) => ({ minor: Math.max(0, -p.minor), key: p.key }));
  const sp = pos.reduce((s, p) => s + p.minor, 0);
  const sn = neg.reduce((s, p) => s + p.minor, 0);
  const total = totalAt(positionMinor);
  let tp: number;
  let tn: number;
  if (sn === 0) {
    tp = total;
    tn = 0;
  } else if (sp - sn >= 0) {
    tn = docShareMinor(doc, sn, positionMinor);
    tp = total + tn;
  } else {
    tp = docShareMinor(doc, sp, positionMinor);
    tn = tp - total;
  }
  const a = apportionMinor(pos, tp, doc.unitMinor);
  const b = sn === 0 ? parts.map(() => 0) : apportionMinor(neg, tn, doc.unitMinor);
  return parts.map((_, i) => a[i] - b[i]);
}

/** Each signed part's share of one step: the change in signedPartsAt over the step. */
export function stepSignedPartsMinor(
  doc: CashDocument,
  parts: ApportionPart[],
  totalAt: (positionMinor: number) => number,
  step: Pick<CashStep, "beforeMinor" | "afterMinor">,
): number[] {
  const after = signedPartsAt(doc, parts, totalAt, step.afterMinor);
  const before = signedPartsAt(doc, parts, totalAt, step.beforeMinor);
  return after.map((v, i) => v - before[i]);
}

/**
 * Split one step's tax over the document's tax lines (`partsMinor`, signed: an exchange's return
 * line reverses its taxes, #872), each keyed by its content (`keys`, e.g. its tax name) so the
 * split never depends on line order. When the parts add up to the document's tax, the cumulative
 * tax at each position is split over them (signedPartsAt), so the parts add up to the step's tax
 * exactly, none moves against its own sign on a payment (#858, #859), and a settled document
 * carries each part in full. Otherwise their combined cumulative share is split.
 */
export function stepTaxPartsMinor(
  doc: CashDocument,
  step: CashStep,
  partsMinor: number[],
  keys: string[] = partsMinor.map((_, i) => String(i).padStart(6, "0")),
): number[] {
  const total = partsMinor.reduce((s, p) => s + p, 0);
  const docTax = doc.grossMinor - doc.netMinor;
  const parts = partsMinor.map((p, i) => ({ minor: p, key: keys[i] ?? String(i) }));
  const totalAt =
    total === docTax
      ? (pos: number) => cumulativeTaxMinor(doc, pos)
      : (pos: number) => docShareMinor(doc, total, pos);
  return stepSignedPartsMinor(doc, parts, totalAt, step);
}
