/**
 * Import Invoices (Invoices → More Actions) reads another invoicing app's CSV export (#1251). Rows
 * with the same invoice number are one invoice with a line each; a row without a number is a draft of
 * its own. Everything is worked out before anything is created: which invoices are ready, which can't
 * be imported and why, and which would differ from the file (only imported when the person says so).
 *
 * Header names come from the apps' public docs: QuickBooks' import guide (*InvoiceNo, ItemRate…),
 * Harvest's line item export (Item Unit Price…), Invoice Ninja's export (Item Cost, Invoice Public
 * Notes…), and the field names of the Zoho Invoice, Xero and Wave APIs.
 */
import { isKnownCurrency } from "../../shared/currencies";
import { computeDocumentMath } from "../../shared/document-math";
import { fieldDateFormat, parseFieldDate } from "../../shared/field-date-format";
import {
  currencyMinor,
  formatCurrencyMinor,
  normalizeUnitCost,
  parseLocalizedAmount,
  roundMinorToCurrency,
} from "../../shared/money";
import type { ClientRow } from "./api";

export type InvoiceCsvField =
  | "number"
  | "client"
  | "email"
  | "issueDate"
  | "dueDate"
  | "item"
  | "description"
  | "quantity"
  | "rate"
  | "amount"
  | "taxName"
  | "taxPercent"
  | "total"
  | "currency"
  | "notes";

/** The columns, as the window lists them. Aliases are written as `norm` leaves a header. */
export const INVOICE_CSV_COLUMNS: Array<{
  key: InvoiceCsvField;
  label: string;
  aliases: string[];
}> = [
  {
    key: "number",
    label: "Invoice number",
    aliases: ["invoicenumber", "invoiceno", "invoice#", "invoiceid", "invoiceinvoicenumber"],
  },
  {
    key: "client",
    label: "Client",
    aliases: [
      "client",
      "clientname",
      "customer",
      "customername",
      "contactname",
      "organization",
      "company",
    ],
  },
  {
    key: "email",
    label: "Client email",
    aliases: ["clientemail", "customeremail", "contactemail", "emailaddress", "email"],
  },
  {
    key: "issueDate",
    label: "Issue date",
    aliases: ["issuedate", "invoicedate", "date"],
  },
  { key: "dueDate", label: "Due date", aliases: ["duedate", "invoiceduedate", "due"] },
  {
    key: "item",
    label: "Item",
    aliases: ["item", "itemname", "itemproductservice", "itemproduct", "product", "itemtype"],
  },
  {
    key: "description",
    label: "Description",
    aliases: ["itemdescription", "itemnotes", "description", "line", "details", "memo"],
  },
  { key: "quantity", label: "Quantity", aliases: ["itemquantity", "quantity", "qty"] },
  {
    key: "rate",
    label: "Rate",
    aliases: [
      "itemrate",
      "itemunitprice",
      "itemcost",
      "unitamount",
      "unitprice",
      "unitcost",
      "rate",
      "price",
    ],
  },
  {
    key: "amount",
    label: "Amount",
    aliases: ["itemamount", "itemtotal", "itemlinetotal", "lineamount", "linetotal", "amount"],
  },
  {
    key: "taxName",
    label: "Tax name",
    aliases: ["taxname", "itemtaxname1", "taxname1", "taxtype"],
  },
  {
    key: "taxPercent",
    label: "Tax percent",
    aliases: ["taxpercent", "taxpercentage", "tax%", "taxrate", "itemtaxrate1", "taxrate1"],
  },
  { key: "total", label: "Invoice total", aliases: ["invoicetotal", "invoiceamount", "total"] },
  {
    key: "currency",
    label: "Currency",
    aliases: ["currency", "currencycode", "clientcurrency", "cur"],
  },
  { key: "notes", label: "Notes", aliases: ["notes", "invoicepublicnotes", "publicnotes", "memo"] },
];

export type InvoiceCsvMapping = Record<InvoiceCsvField, string>;

type CsvRow = Record<string, string>;

const lc = (v: string) => v.trim().toLowerCase();
/** "*InvoiceNo", "invoice_no" and "Invoice No" are the same header. */
const norm = (header: string) => header.toLowerCase().replaceAll(/[^\p{L}\p{N}#%]+/gu, "");

/** The column each field is read from ("" for none), from the file's header names. */
export function guessInvoiceColumns(rows: CsvRow[]): InvoiceCsvMapping {
  const headers = Object.keys(rows[0] ?? {});
  const mapping = {} as InvoiceCsvMapping;
  const used = new Set<string>();
  for (const { key, aliases } of INVOICE_CSV_COLUMNS) {
    const found = aliases
      .map((a) => headers.find((h) => norm(h) === a && !used.has(h)))
      .find((h) => h !== undefined);
    mapping[key] = found ?? "";
    if (found) used.add(found);
  }
  // One row per invoice with only its total: the total is the amount. Not when a number repeats:
  // each line would then be charged the whole invoice.
  const numbers = rows.map((r) => r[mapping.number] ?? "").filter(Boolean);
  if (!mapping.amount && !mapping.rate && new Set(numbers).size === numbers.length)
    mapping.amount = mapping.total;
  return mapping;
}

export type DateOrder = "day" | "month";
const DATE_FORMATS = {
  day: fieldDateFormat("en-US", "dd/mm/yyyy"),
  month: fieldDateFormat("en-US", "mm/dd/yyyy"),
};
/** Some exports write a time after the date. */
const withoutTime = (text: string) => text.trim().replace(/[T ]\d{1,2}:\d{2}.*$/, "");
const readDate = (text: string, order: DateOrder) =>
  parseFieldDate(withoutTime(text), DATE_FORMATS[order]);

/**
 * Whether the file's dates are day/month or month/day, from all of them: "ask" when they could be
 * either (or are mixed), null when it makes no difference (YYYY-MM-DD, 05/05/2026).
 */
export function invoiceDateOrder(
  rows: CsvRow[],
  mapping: InvoiceCsvMapping,
): DateOrder | "ask" | null {
  let day = false;
  let month = false;
  let either = false;
  for (const row of rows)
    for (const column of [mapping.issueDate, mapping.dueDate]) {
      const text = column ? (row[column] ?? "") : "";
      const asDay = readDate(text, "day");
      const asMonth = readDate(text, "month");
      if (asDay === asMonth) continue;
      if (!asMonth) day = true;
      else if (!asDay) month = true;
      else either = true;
    }
  if (day !== month) return day ? "day" : "month";
  return day || either ? "ask" : null;
}

export type InvoiceImportLine = {
  name: string;
  description: string;
  qty: number;
  unitCost: number;
  taxName1: string | null;
  taxPercent1: number;
};

export type PlannedInvoice = {
  /** The file line it starts on. */
  line: number;
  /** "" for a row without a number: a draft that takes the next one. */
  number: string;
  clientName: string;
  email: string;
  /** The client it goes to; undefined for one that will be created. */
  client?: ClientRow;
  issueDate: string;
  dueDate: string;
  currency: string;
  notes: string;
  lines: InvoiceImportLine[];
  /** What BosBooks works out, as stored text, and what the file says ("" when it doesn't). */
  total: string;
  fileTotal: string;
  /** Its number is already used, by an archived or deleted invoice too: skipped, not an error. */
  exists: boolean;
  /** Why it can't be imported. */
  problem?: string;
  /** Why it wouldn't be the same as in the file: only imported when the person says so. */
  differs?: string;
};

/** Money columns the import doesn't read. */
const UNREAD_MONEY =
  /^(?!is).*discount|surcharge|shippingcharge|adjustment|tax(rate|percent|percentage)[23]$/;
const TAX_AMOUNT = /^(item|line|invoice|total)?(sales)?tax(es|amount|total)?1?$/;
const VOID = /^(void|voided|cancell?ed|deleted)$/;

export type InvoiceImportOptions = {
  /** The file line each row starts on (parseCsvRecords). */
  lines: readonly number[];
  mapping: InvoiceCsvMapping;
  dateOrder: DateOrder | null;
  defaultCurrency: string;
  locale: string;
  /** Clients whose name or email is in the file, archived ones too. */
  clients: ClientRow[];
  usedNumbers: ReadonlySet<string>;
  /** Books are locked through this day (YYYY-MM-DD), when the person may read it. */
  lockDate?: string | null;
  /** Dates in messages, in the business's format. */
  formatDate?: (iso: string) => string;
};

/**
 * The clients a row can mean: those with its name, told apart by email. Email alone only counts for a
 * row without a name: two companies can share a bookkeeper's address, and the invoice would land on
 * the wrong one.
 */
function clientLookup(clients: ClientRow[]) {
  const byKey = new Map<string, Map<string, ClientRow>>();
  for (const c of clients)
    for (const key of [
      c.organization ?? "",
      `${c.firstName ?? ""} ${c.lastName ?? ""}`,
      c.email ?? "",
    ].map(lc)) {
      if (!key) continue;
      const known = byKey.get(key);
      if (known) known.set(c.sourceId, c);
      else byKey.set(key, new Map([[c.sourceId, c]]));
    }
  return (name: string, email: string): ClientRow[] => {
    let found = [...(byKey.get(lc(name || email))?.values() ?? [])];
    const sameEmail = found.filter((c) => email && lc(c.email ?? "") === lc(email));
    if (sameEmail.length) found = sameEmail;
    const active = found.filter((c) => Number(c.visibilityState ?? 0) !== 2);
    return active.length ? active : found;
  };
}

/** Every invoice in the file, in its order. */
export function planInvoiceImport(rows: CsvRow[], opts: InvoiceImportOptions): PlannedInvoice[] {
  const { mapping } = opts;
  const headers = Object.keys(rows[0] ?? {});
  const read = new Set(Object.values(mapping));
  const unread = headers.filter((h) => !read.has(h));
  const unreadMoney = unread.filter((h) => UNREAD_MONEY.test(norm(h)));
  const taxAmounts = unread.filter((h) => TAX_AMOUNT.test(norm(h)));
  const statuses = headers.filter((h) => /^(invoice)?status$/.test(norm(h)));
  const findClients = clientLookup(opts.clients);
  const formatDate = opts.formatDate ?? ((iso: string) => iso);

  const groups = new Map<string, number[]>();
  rows.forEach((row, i) => {
    const number = mapping.number ? (row[mapping.number] ?? "").trim() : "";
    const key = number ? `#${number}` : `row ${i}`;
    const group = groups.get(key);
    if (group) group.push(i);
    else groups.set(key, [i]);
  });

  return [...groups.values()].map((indexes) => {
    const get = (i: number, field: InvoiceCsvField) =>
      mapping[field] ? (rows[i][mapping[field]] ?? "").trim() : "";
    /** The different values its rows give for a field (many exports only fill the first row). */
    const values = (field: InvoiceCsvField) => [
      ...new Set(indexes.map((i) => get(i, field)).filter(Boolean)),
    ];
    const first = (field: InvoiceCsvField) => values(field)[0] ?? "";
    const number = first("number");
    const line = opts.lines[indexes[0]] ?? indexes[0] + 2;
    const problems: string[] = [];
    const differs: string[] = [];
    // Named by its line only when the invoice has several.
    const at = (i: number, text: string) =>
      indexes.length > 1 ? `Line ${opts.lines[i] ?? i + 2}: ${text}` : text;

    for (const [field, label] of [
      ["client", "clients"],
      ["email", "client emails"],
      ["currency", "currencies"],
      ["issueDate", "issue dates"],
      ["dueDate", "due dates"],
    ] as const)
      if (new Set(values(field).map(lc)).size > 1)
        problems.push(`Its rows have different ${label}: ${values(field).join(", ")}`);

    const voided = statuses
      .flatMap((h) => indexes.map((i) => (rows[i][h] ?? "").trim()))
      .find((v) => VOID.test(lc(v)));
    if (voided) problems.push(`Marked "${voided}" in the file`);

    const clientName = first("client");
    const email = first("email").split(/[;,\s]+/)[0];
    const found = findClients(clientName, email);
    if (!clientName && !email) problems.push("Missing client");
    else if (found.length > 1)
      // An email in the file has already been tried (findClients).
      problems.push(
        `More than one client matches "${clientName || email}": ${
          clientName && !email
            ? "add the client's email to the file to say which"
            : "in BosBooks, give each its own name or email, then import again"
        }`,
      );

    const currency = (first("currency") || opts.defaultCurrency).toUpperCase();
    const known = isKnownCurrency(currency);
    const mathOpts = { currency: known ? currency : null };
    if (!known) problems.push(`Invalid currency "${currency}"`);

    const date = (field: "issueDate" | "dueDate", label: string) => {
      const text = first(field);
      if (!text) return "";
      const order = opts.dateOrder;
      const iso = readDate(text, order ?? "day");
      if (!order && iso !== readDate(text, "month"))
        problems.push(`${label} "${text}" could be day/month or month/day`);
      else if (!iso) problems.push(`${label} "${text}" isn't a date like 2026-01-31`);
      else return iso;
      return "";
    };
    const issueDate = date("issueDate", "Issue date");
    const dueDate = date("dueDate", "Due date");
    if (number && !first("issueDate")) problems.push("Missing issue date");
    if (issueDate && dueDate && dueDate < issueDate)
      problems.push("The due date is before the issue date");
    if (issueDate && opts.lockDate && issueDate <= opts.lockDate)
      problems.push(
        `Your books are locked through ${formatDate(opts.lockDate)} (Settings → Accounting)`,
      );

    /** A cell as a plain decimal, "" when empty; anything else is a problem. (100.00) isn't 100. */
    const decimal = (i: number, field: InvoiceCsvField, label: string) => {
      const text = get(i, field);
      if (!text) return "";
      const value = /[()−]|-[^\d-]*$/.test(text) ? null : parseLocalizedAmount(text, opts.locale);
      if (value === null) problems.push(at(i, `Invalid ${label} "${text}"`));
      return value ?? "";
    };

    const lineOf = (i: number): InvoiceImportLine => {
      const quantity = decimal(i, "quantity", "quantity");
      const rate = decimal(i, "rate", "rate");
      const amount = decimal(i, "amount", "amount");
      const percent = decimal(i, "taxPercent", "tax percent");
      const taxName = get(i, "taxName");
      if (Number(percent) < 0) problems.push(at(i, `Invalid tax percent "${percent}"`));
      if (taxName && lc(taxName) !== "no tax" && !percent)
        differs.push(at(i, `The tax "${taxName}" has no percent`));
      if (!rate && !amount && !get(i, "rate") && !get(i, "amount"))
        differs.push(at(i, "No amount"));

      let qty = Number(quantity || "1");
      let unitCost = normalizeUnitCost(rate || "0");
      const lineMinor = () => computeDocumentMath([{ qty, unitCost }], mathOpts).lineMinor[0] ?? 0;
      const exact = !rate || unitCost === Number(rate);
      if (amount && known) {
        const minor = roundMinorToCurrency(currencyMinor(amount, currency), currency);
        if (!rate && qty) unitCost = normalizeUnitCost(String(Number(amount) / qty));
        if (lineMinor() !== minor) {
          if (rate && exact)
            differs.push(at(i, `${quantity || "1"} × ${rate} isn't the amount, ${amount}`));
          else {
            // A price with more decimals than a line keeps: the amount is what was charged.
            qty = 1;
            unitCost = Number(formatCurrencyMinor(minor, currency));
          }
        }
      } else if (!exact) problems.push(at(i, `The rate ${rate} has more than 4 decimals`));

      const item = get(i, "item");
      const description = get(i, "description");
      return {
        name: item || description || "Services",
        description: item ? description : "",
        qty,
        unitCost,
        taxName1: taxName || (Number(percent) ? "Tax" : null),
        taxPercent1: Number(percent),
      };
    };
    const lines = indexes.map(lineOf);

    const math = computeDocumentMath(
      lines.map((l) => ({ qty: l.qty, unitCost: l.unitCost, taxRate1: l.taxPercent1 })),
      mathOpts,
    );
    const totalMinor = math.subtotalMinor + math.taxMinor;
    const total = known ? formatCurrencyMinor(totalMinor, currency) : "";

    const isMoney = (text: string) => Number(parseLocalizedAmount(text, opts.locale) ?? 0) !== 0;
    for (const h of [...unreadMoney, ...taxAmounts]) {
      const tax = taxAmounts.includes(h);
      const value = indexes
        .map((i) => rows[i][h] ?? "")
        .find((v, j) => (!tax || !lines[j].taxPercent1) && isMoney(v));
      if (value) differs.push(`"${h}" (${value}) isn't imported`);
    }

    const totals = new Set(
      indexes.map((i) => decimal(i, "total", "invoice total")).filter(Boolean),
    );
    const fileTotal = [...totals][0] ?? "";
    if (totals.size > 1) differs.push(`Its rows have different totals: ${[...totals].join(", ")}`);
    else if (fileTotal && known && currencyMinor(fileTotal, currency) !== totalMinor)
      differs.unshift(`The file's total is ${fileTotal}, BosBooks works out ${total}`);
    if (!number && !problems.length && totalMinor <= 0)
      problems.push(`Invalid amount "${get(indexes[0], "amount") || get(indexes[0], "rate")}"`);
    else if (totalMinor < 0) problems.push("The total is less than zero: add it as a credit");

    return {
      line,
      number,
      clientName,
      email,
      client: found[0],
      issueDate,
      dueDate,
      currency,
      notes: first("notes"),
      lines,
      total,
      fileTotal,
      exists: Boolean(number) && opts.usedNumbers.has(number),
      problem: problems.length ? [...new Set(problems)].join("; ") : undefined,
      differs: differs.length ? differs.join("; ") : undefined,
    };
  });
}

/** Rows naming the same new client share one: by name (any case), else by email. */
export const newClientKey = (inv: PlannedInvoice) => lc(inv.clientName || inv.email);

/** The body POST /api/resources/clients takes for an invoice's new client. */
export function newClientBody(inv: PlannedInvoice): Record<string, unknown> {
  return { organization: inv.clientName, email: inv.email, currencyCode: inv.currency };
}

/** The body POST /api/resources/invoices takes. */
export function importedInvoiceBody(
  inv: PlannedInvoice,
  clientSourceId: string,
  status: "sent" | "draft",
): Record<string, unknown> {
  return {
    clientSourceId,
    currencyCode: inv.currency,
    ...(inv.issueDate ? { createDate: inv.issueDate } : {}),
    ...(inv.dueDate ? { dueDate: inv.dueDate } : {}),
    ...(inv.notes ? { notes: inv.notes } : {}),
    lines: inv.lines,
    ...(inv.number
      ? {
          invoiceNumber: inv.number,
          status,
          // History: it sends no reminders and gains no late fee. `late_fee: null` is "none" for this
          // invoice; `lateFee: null` would take the client's, and a switched-off fee would become it.
          lateReminders: [],
          late_fee: null,
        }
      : { status: "draft" }),
  };
}
