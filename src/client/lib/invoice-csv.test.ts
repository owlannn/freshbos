import { describe, expect, it } from "vite-plus/test";
import type { ClientRow } from "./api";
import { parseCsvRecords } from "./csv";
import {
  guessInvoiceColumns,
  importedInvoiceBody,
  invoiceDateOrder,
  newClientKey,
  planInvoiceImport,
} from "./invoice-csv";
import type { InvoiceImportOptions } from "./invoice-csv";

const client = (sourceId: string, fields: Partial<ClientRow> = {}) =>
  ({
    sourceId,
    organization: null,
    firstName: null,
    lastName: null,
    email: null,
    visibilityState: 0,
    ...fields,
  }) as ClientRow;

const plan = (csv: string, opts: Partial<InvoiceImportOptions> = {}) => {
  const { rows, lines } = parseCsvRecords(csv);
  const mapping = guessInvoiceColumns(rows);
  const order = invoiceDateOrder(rows, mapping);
  return planInvoiceImport(rows, {
    lines,
    mapping,
    dateOrder: order === "ask" ? null : order,
    defaultCurrency: "USD",
    locale: "en-US",
    clients: [],
    usedNumbers: new Set(),
    ...opts,
  });
};
const HEAD =
  "Invoice Number,Invoice Date,Customer,Item,Quantity,Rate,Amount,Tax Name,Tax Rate,Total";

describe("columns", () => {
  const guess = (header: string) => {
    const { rows } = parseCsvRecords(`${header}\n${header.replaceAll(/[^,]+/g, "x")}`);
    return guessInvoiceColumns(rows);
  };

  it("reads QuickBooks' headers", () => {
    expect(
      guess(
        "*InvoiceNo,*Customer,*InvoiceDate,*DueDate,Terms,Location,Memo,Item(Product/Service),ItemDescription,ItemQuantity,ItemRate,*ItemAmount",
      ),
    ).toMatchObject({
      number: "*InvoiceNo",
      client: "*Customer",
      issueDate: "*InvoiceDate",
      dueDate: "*DueDate",
      item: "Item(Product/Service)",
      description: "ItemDescription",
      quantity: "ItemQuantity",
      rate: "ItemRate",
      amount: "*ItemAmount",
      notes: "Memo",
    });
  });

  it("reads Harvest's and Invoice Ninja's headers", () => {
    expect(
      guess(
        "Invoice ID,Client,Item Type,Item Description,Item Quantity,Item Unit Price,Item Amount,Item Discount,Currency",
      ),
    ).toMatchObject({
      number: "Invoice ID",
      client: "Client",
      item: "Item Type",
      description: "Item Description",
      rate: "Item Unit Price",
      amount: "Item Amount",
      currency: "Currency",
    });
    expect(
      guess(
        "Client Name,Contact Email,Invoice Invoice Number,Invoice Amount,Invoice Date,Invoice Due Date,Invoice Public Notes,Item Quantity,Item Cost,Item Product,Item Notes,Item Tax Name 1,Item Tax Rate 1,Item Line Total",
      ),
    ).toMatchObject({
      number: "Invoice Invoice Number",
      email: "Contact Email",
      issueDate: "Invoice Date",
      dueDate: "Invoice Due Date",
      item: "Item Product",
      description: "Item Notes",
      quantity: "Item Quantity",
      rate: "Item Cost",
      amount: "Item Line Total",
      taxName: "Item Tax Name 1",
      taxPercent: "Item Tax Rate 1",
      total: "Invoice Amount",
      notes: "Invoice Public Notes",
    });
  });

  it("takes a lone total as the amount, but not when an invoice has several rows", () => {
    const columns = (csv: string) => guessInvoiceColumns(parseCsvRecords(csv).rows);
    expect(columns("Invoice No,Client,Total\n1,Acme,10\n2,Acme,20\n")).toMatchObject({
      amount: "Total",
      total: "Total",
    });
    expect(columns("Invoice No,Client,Total\n1,Acme,30\n1,Acme,30\n")).toMatchObject({
      amount: "",
      total: "Total",
    });
  });
});

describe("rows to invoices", () => {
  it("puts rows with one number on one invoice, wherever they are, and rows without one on their own", () => {
    const p = plan(
      `${HEAD}\nA-1,2025-03-01,Acme Inc.,Design,2,50,100,GST,5%,\n,,Globex,Loose,1,10,10,,,\nA-2,2025-03-02,Globex,Hosting,1,20,20,,,\nA-1,,,Travel,1,30,30,,,\n`,
    );
    expect(p.map((i) => [i.line, i.number, i.lines.length, i.total])).toEqual([
      [2, "A-1", 2, "135.00"],
      [3, "", 1, "10.00"],
      [4, "A-2", 1, "20.00"],
    ]);
    expect(p[0].lines[0]).toEqual({
      name: "Design",
      description: "",
      qty: 2,
      unitCost: 50,
      taxName1: "GST",
      taxPercent1: 5,
    });
    expect(p.some((i) => i.problem || i.differs)).toBe(false);
  });

  it("refuses an invoice whose rows disagree, a void one and one without an issue date", () => {
    const p = plan(
      "Invoice Number,Invoice Date,Customer,Amount,Invoice Status\n1,2025-03-01,Acme,10,Sent\n1,2025-03-01,Globex,10,Sent\n2,2025-03-01,Acme,10,Void\n3,,Acme,10,Sent\n",
    );
    expect(p.map((i) => i.problem)).toEqual([
      "Its rows have different clients: Acme, Globex",
      'Marked "Void" in the file',
      "Missing issue date",
    ]);
  });

  it("names the file's line after a multi-line cell", () => {
    const p = plan('client,description,amount\nAcme,"one\ntwo",5\nAcme,x,abc\n');
    expect(p.map((i) => [i.line, i.problem])).toEqual([
      [2, undefined],
      [4, 'Invalid amount "abc"'],
    ]);
  });

  it("refuses to combine lines for different clients identified by email", () => {
    const [invoice] = plan(
      "Invoice No,Date,Email,Amount\n1,2025-01-01,a@example.com,10\n1,,b@example.com,20",
    );
    expect(invoice.problem).toContain("different client emails");
  });

  it("skips a used number and refuses locked books", () => {
    const p = plan(`${HEAD}\nA-1,2025-03-01,Acme,x,1,1,1,,,\nA-2,2025-03-31,Acme,x,1,1,1,,,\n`, {
      usedNumbers: new Set(["A-1"]),
      lockDate: "2025-03-31",
    });
    expect(p[0].exists).toBe(true);
    expect(p[1].exists).toBe(false);
    expect(p[1].problem).toMatch(/locked through 2025-03-31/);
  });
});

describe("dates", () => {
  const order = (...dates: string[]) => {
    const { rows } = parseCsvRecords(
      `client,date,amount\n${dates.map((d) => `A,${d},1`).join("\n")}`,
    );
    return invoiceDateOrder(rows, guessInvoiceColumns(rows));
  };

  it("works the order out from the whole column, and asks when it can't", () => {
    expect(order("2025-03-04", "2025-12-31")).toBe(null);
    expect(order("03/04/2025", "31/01/2025")).toBe("day");
    expect(order("03/04/2025", "01/31/2025 00:00:00")).toBe("month");
    expect(order("05.05.2025")).toBe(null);
    expect(order("03/04/2025", "05/06/2025")).toBe("ask");
    expect(order("31/01/2025", "01/31/2025")).toBe("ask");
  });

  it("reads them in that order, and never guesses", () => {
    const csv =
      "Invoice Number,Invoice Date,Due Date,Customer,Amount\n1,3/4/2025,05/06/2025,Acme,1\n";
    expect(plan(csv, { dateOrder: "day" })[0]).toMatchObject({
      issueDate: "2025-04-03",
      dueDate: "2025-06-05",
    });
    expect(plan(csv, { dateOrder: "month" })[0].issueDate).toBe("2025-03-04");
    expect(plan(csv)[0].problem).toMatch(/could be day\/month or month\/day/);
    expect(plan(csv.replace("3/4/2025", "2025-02-30"), { dateOrder: "day" })[0].problem).toMatch(
      /isn't a date/,
    );
  });
});

describe("money", () => {
  const one = (csv: string, opts?: Partial<InvoiceImportOptions>) => plan(csv, opts)[0];

  it("compares the file's total with the shared math", () => {
    expect(one("Invoice No,Date,Client,Total,Tax Rate\n1,2025-01-01,Acme,110,10").differs).toBe(
      "The file's total is 110, BosBooks works out 121.00",
    );
    expect(one(`${HEAD}\n1,2025-01-01,Acme,x,3,33.33,99.99,HST,13,112.99\n`).differs).toBe(
      undefined,
    );
    expect(one(`${HEAD}\n1,2025-01-01,Acme,x,3,33.33,99.99,HST,13,113.00\n`).differs).toBe(
      "The file's total is 113.00, BosBooks works out 112.99",
    );
  });

  it("keeps currencies with 0 and 3 decimals exact", () => {
    const head = "Invoice Number,Invoice Date,Customer,Quantity,Rate,Tax Rate,Total,Currency";
    expect(one(`${head}\n1,2025-01-01,Acme,1,1234,18,1456,UGX\n`)).toMatchObject({
      total: "1456.00",
      differs: undefined,
    });
    expect(one(`${head}\n1,2025-01-01,Acme,1.25,10.100,,12.625,KWD\n`)).toMatchObject({
      total: "12.625",
      differs: undefined,
    });
  });

  it("rounds an amount once, so 12.495 yen is ¥12", () => {
    const head = "Invoice Number,Invoice Date,Customer,Amount,Currency";
    expect(one(`${head}\n1,2025-01-01,Acme,12.495,JPY\n`).total).toBe("12.00");
  });

  it("works a rate out of quantity and amount only when it gives the amount exactly", () => {
    const head = "Invoice Number,Invoice Date,Customer,Quantity,Amount";
    expect(one(`${head}\n1,2025-01-01,Acme,4,10\n`).lines[0]).toMatchObject({
      qty: 4,
      unitCost: 2.5,
    });
    expect(one(`${head}\n1,2025-01-01,Acme,30000,10\n`)).toMatchObject({
      lines: [{ qty: 1, unitCost: 10 }],
      total: "10.00",
    });
  });

  it("says when a discount, a tax or an amount wouldn't come over, even if the total matches", () => {
    const head =
      "Invoice Number,Invoice Date,Customer,Quantity,Rate,Amount,Tax Name,Discount,Total";
    const differs = (row: string) => one(`${head}\n1,2025-01-01,Acme,${row}\n`).differs;
    expect(differs("1,10,10,,2.00,")).toBe('"Discount" (2.00) isn\'t imported');
    expect(differs("1,10,10,,0.00,")).toBe(undefined);
    expect(differs("1,10,10,GST,,")).toBe('The tax "GST" has no percent');
    expect(differs("2,10,18,,,")).toBe("2 × 10 isn't the amount, 18");
    expect(differs(",,,,,")).toBe("No amount");
    expect(differs("1,10,10,No tax,,10.00")).toBe(undefined);
    expect(differs("1,10,10,,2.00,10.00")).toContain("Discount");
    expect(differs("1,10,10,GST,,10.00")).toContain("no percent");
    expect(one("Client,Total,Tax Amount\nAcme,110,10").differs).toContain("Tax Amount");
    expect(
      one("Invoice No,Date,Client,Rate,Tax Rate,Tax Amount\n1,2025-01-01,Acme,100,10,10\n1,,,20,,2")
        .differs,
    ).toContain("Tax Amount");
  });

  it("doesn't misread amounts: brackets, other formats, too many decimals, less than zero", () => {
    const problem = (amount: string) =>
      one(`Invoice Number,Invoice Date,Customer,Rate\n1,2025-01-01,Acme,"${amount}"\n`).problem;
    expect(problem("$1,234.50")).toBe(undefined);
    expect(problem("(100.00)")).toBe('Invalid rate "(100.00)"');
    expect(problem("12,50")).toBe('Invalid rate "12,50"');
    expect(problem("0.12345")).toMatch(/more than 4 decimals/);
    expect(problem("-5")).toMatch(/less than zero/);
    expect(problem("−5")).toBeDefined();
    expect(problem("5.00-")).toBeDefined();
  });
});

describe("clients", () => {
  const csv = (name: string, email = "") =>
    `Invoice Number,Invoice Date,Customer,Email,Amount\n1,2025-01-01,${name},${email},5\n`;

  it("matches by company, full name or email, archived ones too, an active one first", () => {
    const clients = [
      client("1", { organization: "Acme Inc.", visibilityState: 2, email: "old@example.com" }),
      client("2", { organization: "ACME INC.", email: "jane@example.com" }),
      client("3", { firstName: "Sam", lastName: "Lee", visibilityState: 2 }),
    ];
    const match = (name: string, email?: string) => plan(csv(name, email), { clients })[0].client;
    expect(match("acme inc.")?.sourceId).toBe("2");
    expect(match("acme inc.", "old@example.com")?.sourceId).toBe("1");
    expect(match("Sam Lee")?.sourceId).toBe("3");
    expect(match("", "JANE@example.com")?.sourceId).toBe("2");
    // Another company with the same address is another client.
    expect(match("Bluebird Books", "jane@example.com")).toBe(undefined);
    expect(match("Globex", "sam@example.com")).toBe(undefined);
  });

  it("counts the same client once across separate name and email lookup batches", () => {
    const c = client("1", { organization: "Acme", email: "office@example.com" });
    const [invoice] = plan(csv("Acme", c.email!), { clients: [c, { ...c }] });
    expect(invoice.problem).toBeUndefined();
    expect(invoice.client?.sourceId).toBe("1");
  });

  it("tells two clients with one name apart by email, else refuses", () => {
    const clients = [
      client("1", { organization: "Acme", email: "a@example.com" }),
      client("2", { organization: "Acme", email: "b@example.com" }),
    ];
    expect(plan(csv("Acme", "b@example.com"), { clients })[0].client?.sourceId).toBe("2");
    // Either way it says what to do about it.
    expect(plan(csv("Acme"), { clients })[0].problem).toBe(
      'More than one client matches "Acme": add the client\'s email to the file to say which',
    );
    expect(plan(csv("Acme", "c@example.com"), { clients })[0].problem).toMatch(
      /give each its own name or email/,
    );
  });

  it("gives rows naming the same new client one key", () => {
    const p = plan("client,amount\nAcme,1\n acme ,2\n");
    expect(new Set(p.map(newClientKey)).size).toBe(1);
  });
});

it("sends no reminders or late fee for a numbered invoice, and a draft for one without a number", () => {
  const [numbered, loose] = plan(`${HEAD}\nA-1,2025-03-01,Acme,x,1,1,1,,,\n,,Acme,x,1,1,1,,,\n`);
  expect(importedInvoiceBody(numbered, "9", "sent")).toMatchObject({
    clientSourceId: "9",
    invoiceNumber: "A-1",
    createDate: "2025-03-01",
    status: "sent",
    lateReminders: [],
    late_fee: null,
  });
  const body = importedInvoiceBody(loose, "9", "sent");
  expect(body.status).toBe("draft");
  expect(body).not.toHaveProperty("lateReminders");
  expect(body).not.toHaveProperty("invoiceNumber");
});
