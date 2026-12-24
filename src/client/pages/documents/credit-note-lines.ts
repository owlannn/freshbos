// Credit note line items: the New Credit Note form's lines (with up to two taxes each, as on
// invoices) and the lines a saved credit note's preview shows. Taxable credit notes reduce the
// tax owed (Sales Tax Summary), so the taxes must be entered per line, like FreshBooks.
import { fromMinor, toMinor } from "../../../shared/business";
import { formatUnitCost, moneyScale } from "../../../shared/money";
import type { PaperLineItem } from "../../components/kit";
import { computeDocumentTotals, storedDocumentTotals } from "./totals";
import type { DocumentTotals } from "./totals";
import { lineTaxPercent } from "./line-taxes";

type Raw = Record<string, unknown>;

/** One line of the New Credit Note form. Amounts are typed strings. */
export type CreditLineDraft = {
  id: string;
  name: string;
  description: string;
  qty: string;
  rate: string;
  taxName1: string;
  taxPercent1: number | null;
  taxName2: string;
  taxPercent2: number | null;
  projectSourceId: string;
};

export function emptyCreditLine(id: string): CreditLineDraft {
  return {
    id,
    name: "",
    description: "",
    qty: "1",
    rate: "",
    taxName1: "",
    taxPercent1: null,
    taxName2: "",
    taxPercent2: null,
    projectSourceId: "",
  };
}

/** The project a credit note or invoice line is assigned to, or "". */
export function creditLineProjectId(line: unknown): string {
  if (!line || typeof line !== "object") return "";
  const l = line as Raw;
  const raw = l.rawJson && typeof l.rawJson === "object" ? (l.rawJson as Raw) : {};
  const id = l.project_id ?? l.projectSourceId ?? raw.project_id ?? raw.projectSourceId;
  return id != null && String(id).trim() !== "" ? String(id).trim() : "";
}

type ProjectOptionLike = {
  sourceId: string;
  clientSourceId?: string | null;
  title?: string | null;
  visibilityState?: number | null;
  internal?: boolean | number | null;
  rawJson?: Raw | null;
};

/**
 * The projects a credit note line can be assigned to: only the selected client's non-deleted
 * projects whose billing currency matches the credit note's currency (a project bills in its
 * client's currency, else the business's base currency). Any project already assigned on an
 * edited credit note stays offered so the picker never blanks out.
 */
export function creditNoteProjectChoices<T extends ProjectOptionLike>(
  projects: readonly T[],
  opts: {
    clientSourceId: string;
    creditCurrency: string;
    clientCurrency?: string | null;
    businessCurrency: string;
    keepIds?: ReadonlySet<string>;
  },
): T[] {
  const client = opts.clientSourceId.trim();
  const keep = opts.keepIds;
  const targetCurrency = opts.creditCurrency.trim().toUpperCase();
  const projectCurrency = (opts.clientCurrency || opts.businessCurrency).trim().toUpperCase();
  const currencyMatches = Boolean(targetCurrency) && targetCurrency === projectCurrency;
  return projects.filter((p) => {
    if (keep?.has(p.sourceId)) return true;
    if (!client || !currencyMatches) return false;
    const raw = (p.rawJson ?? {}) as Raw;
    if (p.internal || raw.internal) return false;
    if (Number(p.visibilityState ?? 0) === 1 || Number(raw.vis_state ?? 0) === 1) return false;
    const pClient = String(p.clientSourceId ?? raw.client_id ?? "");
    return pClient === client;
  });
}

/** Resets any line's project that isn't in `validProjectIds`, keeping the same array when unchanged. */
export function clearInvalidCreditLineProjects(
  lines: CreditLineDraft[],
  validProjectIds: ReadonlySet<string>,
): CreditLineDraft[] {
  let changed = false;
  const next = lines.map((l) => {
    if (!l.projectSourceId || validProjectIds.has(l.projectSourceId)) return l;
    changed = true;
    return { ...l, projectSourceId: "" };
  });
  return changed ? next : lines;
}

/**
 * Turns a source invoice's lines into credit note draft lines, defaulting each line's project
 * from the invoice line's `project_id` / `projectSourceId` (falling back to the invoice's own
 * project link). When `validProjectIds` is given, only valid projects are preselected.
 */
export function creditDraftsFromInvoice(
  invoice: {
    projectSourceId?: string | null;
    lines?: unknown;
    rawJson?: Raw | null;
  },
  validProjectIds?: ReadonlySet<string>,
): CreditLineDraft[] {
  const raw = invoice.rawJson && typeof invoice.rawJson === "object" ? invoice.rawJson : {};
  const invoiceProject = creditLineProjectId({
    projectSourceId: invoice.projectSourceId,
    rawJson: raw,
  });
  const stored = Array.isArray(invoice.lines)
    ? (invoice.lines as Raw[])
    : Array.isArray(raw.lines)
      ? (raw.lines as Raw[])
      : [];
  const drafts = stored
    .filter((l) => l && typeof l === "object" && !l.lateFee && !l.late_fee)
    .map((l, i) => {
      const lineRaw = l.rawJson && typeof l.rawJson === "object" ? (l.rawJson as Raw) : {};
      const unit =
        l.unitCost ??
        l.rate ??
        l.unit_cost ??
        l.unitCostAmount ??
        lineRaw.unitCost ??
        lineRaw.unit_cost;
      const rate = num(unit && typeof unit === "object" ? (unit as Raw).amount : unit);
      const qty = num(l.qty ?? l.quantity ?? lineRaw.qty ?? lineRaw.quantity) || 1;
      const taxName1 = l.taxName1 ? String(l.taxName1) : "";
      const taxName2 = l.taxName2 ? String(l.taxName2) : "";
      const candidateProject = creditLineProjectId(l) || invoiceProject;
      const projectSourceId =
        candidateProject && (!validProjectIds || validProjectIds.has(candidateProject))
          ? candidateProject
          : "";
      return {
        id: `line-${i + 1}`,
        name: String(l.name ?? lineRaw.name ?? ""),
        description: String(l.description ?? lineRaw.description ?? ""),
        qty: String(qty),
        rate: rate ? String(rate) : "",
        taxName1,
        taxPercent1: taxName1 ? lineTaxPercent(l, 1) || lineTaxPercent(lineRaw, 1) || 0 : null,
        taxName2,
        taxPercent2: taxName2 ? lineTaxPercent(l, 2) || lineTaxPercent(lineRaw, 2) || 0 : null,
        projectSourceId,
      };
    });
  return drafts.length > 0 ? drafts : [emptyCreditLine("line-1")];
}

function num(v: unknown): number {
  const n = Number(typeof v === "string" ? v.trim() : v);
  return Number.isFinite(n) ? n : 0;
}

/** The form's totals (the same rules as invoices and the server: tax per line, compound second). */
export function creditDraftTotals(
  lines: readonly CreditLineDraft[],
  isCompound?: (taxName: string) => boolean,
  currency?: string,
): DocumentTotals {
  return computeDocumentTotals(
    lines.map((l) => ({
      name: l.name,
      rate: num(l.rate),
      qty: num(l.qty),
      taxName1: l.taxName1 || null,
      taxPercent1: l.taxName1 ? l.taxPercent1 : null,
      taxName2: l.taxName2 || null,
      taxPercent2: l.taxName2 ? l.taxPercent2 : null,
    })),
    { isCompound, currency },
  );
}

/** The lines as the create API takes them (`lines` with taxNameN/taxPercentN, like invoices). */
export function creditDraftToApiLines(lines: readonly CreditLineDraft[], currencyCode: string) {
  return lines
    .filter((l) => num(l.rate) !== 0 || l.name.trim() || l.description.trim())
    .map((l) => {
      const qty = num(l.qty) || 1;
      const unitCost = num(l.rate);
      const tax = (slot: 1 | 2) => {
        const name = (slot === 1 ? l.taxName1 : l.taxName2).trim();
        const pct = slot === 1 ? l.taxPercent1 : l.taxPercent2;
        return name
          ? {
              [`taxName${slot}`]: name,
              [`taxPercent${slot}`]: pct ?? 0,
              [`taxRate${slot}`]: pct ?? 0,
              [`taxAmount${slot}`]: String(pct ?? 0),
            }
          : { [`taxName${slot}`]: null };
      };
      const projectSourceId = l.projectSourceId.trim();
      return {
        name: l.name.trim() || "Credit",
        description: l.description.trim(),
        qty,
        unitCost,
        unit_cost: { amount: formatUnitCost(unitCost), code: currencyCode },
        ...tax(1),
        ...tax(2),
        ...(projectSourceId ? { projectSourceId, project_id: projectSourceId } : {}),
      };
    });
}

/** A form problem to show, or null when the lines can be saved. */
export function creditDraftProblem(
  lines: readonly CreditLineDraft[],
  currency?: string,
): string | null {
  const used = lines.filter((l) => num(l.rate) !== 0 || l.name.trim() || l.description.trim());
  if (used.length === 0) return "Add a line with an amount.";
  for (const l of used) {
    if (!(num(l.qty) > 0)) return "Each line's quantity must be more than zero.";
    if (!(num(l.rate) > 0)) return "Each line needs a rate greater than zero.";
    if (l.taxName1 && l.taxName1.trim().toLowerCase() === l.taxName2.trim().toLowerCase())
      return "The same tax can't be added twice to a line.";
  }
  if (!(creditDraftTotals(used, undefined, currency).total > 0))
    return "The credit must be more than zero.";
  return null;
}

/**
 * The lines a saved credit note shows: its stored lines with their taxes, when they add up to its
 * amount. Otherwise (an imported credit without line detail) one line for the whole amount.
 */
export function creditNotePreviewLines(
  creditNote: {
    amount?: unknown;
    linesJson?: unknown;
    lines?: unknown;
    currencyCode?: string | null;
  },
  fallback: { name: string; description: string },
): { lines: PaperLineItem[]; totals: Pick<DocumentTotals, "subtotal" | "taxes" | "total"> } {
  const amount = num(
    creditNote.amount && typeof creditNote.amount === "object"
      ? (creditNote.amount as Raw).amount
      : creditNote.amount,
  );
  const stored = Array.isArray(creditNote.linesJson)
    ? (creditNote.linesJson as Raw[])
    : Array.isArray(creditNote.lines)
      ? (creditNote.lines as Raw[]).map((l) => (l.rawJson as Raw | undefined) ?? l)
      : [];
  const lines: PaperLineItem[] = stored.map((l, i) => {
    const unit = l.unitCost ?? l.rate ?? l.unit_cost ?? l.unitCostAmount;
    const rate = num(unit && typeof unit === "object" ? (unit as Raw).amount : unit);
    const qty = num(l.qty ?? l.quantity) || 1;
    const taxName1 = l.taxName1 ? String(l.taxName1) : undefined;
    const taxName2 = l.taxName2 ? String(l.taxName2) : undefined;
    const projectSourceId = creditLineProjectId(l) || undefined;
    return {
      id: `cn-${i + 1}`,
      name: String(l.name ?? fallback.name),
      description: l.description ? String(l.description) : "",
      rate,
      qty,
      taxName1,
      taxPercent1: taxName1 ? lineTaxPercent(l, 1) || undefined : undefined,
      taxName2,
      taxPercent2: taxName2 ? lineTaxPercent(l, 2) || undefined : undefined,
      ...((l.compoundedTax ?? l.compounded_tax) ? { compoundedTax: true } : {}),
      ...(projectSourceId ? { projectSourceId } : {}),
    };
  });
  const scale = moneyScale(creditNote.currencyCode);
  if (lines.length) {
    const totals = computeDocumentTotals(lines, { currency: creditNote.currencyCode });
    if (toMinor(totals.total, scale) === toMinor(amount, scale)) {
      return {
        lines: lines.map((l, i) => ({ ...l, lineTotal: totals.lineTotals[i] })),
        totals,
      };
    }
    // An imported credit can round each tax once across its lines. The raw lines hold rates,
    // the normalized rows hold the actual amounts credited.
    const rows = creditNote.lines;
    if (Array.isArray(rows) && rows.length === lines.length) {
      const saved = storedDocumentTotals(
        rows.map((row, i) => ({
          ...row,
          taxRate1: lines[i].taxPercent1,
          taxRate2: lines[i].taxPercent2,
        })),
        {},
      );
      if (toMinor(saved.total, scale) === toMinor(amount, scale)) {
        return {
          lines: lines.map((l, i) => ({ ...l, lineTotal: num(rows[i].amount) })),
          totals: saved,
        };
      }
    }
  }
  const whole = fromMinor(toMinor(amount, scale), scale);
  return {
    lines: [
      {
        id: "cn-1",
        name: fallback.name,
        description: fallback.description,
        rate: whole,
        qty: 1,
        lineTotal: whole,
      },
    ],
    totals: { subtotal: whole, taxes: [], total: whole },
  };
}

/**
 * A saved credit note's lines as form lines, to edit it. A credit without line detail (some
 * imports) becomes one line for its whole amount.
 */
export function creditNoteToDrafts(creditNote: {
  amount?: unknown;
  currencyCode?: string | null;
  linesJson?: unknown;
  lines?: unknown;
  description?: unknown;
}): CreditLineDraft[] {
  const { lines } = creditNotePreviewLines(creditNote, {
    name: "Credit",
    description: creditNote.description ? String(creditNote.description) : "",
  });
  return lines.map((l, i) => ({
    id: `line-${i + 1}`,
    name: l.name ?? "",
    description: l.description ?? "",
    qty: String(l.qty ?? 1),
    rate: String(l.rate ?? ""),
    taxName1: l.taxName1 ?? "",
    taxPercent1: l.taxName1 ? (l.taxPercent1 ?? 0) : null,
    taxName2: l.taxName2 ?? "",
    taxPercent2: l.taxName2 ? (l.taxPercent2 ?? 0) : null,
    projectSourceId: l.projectSourceId ?? "",
  }));
}
