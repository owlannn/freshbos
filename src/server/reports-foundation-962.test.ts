/**
 * The shared report foundation (#962, #963): More Actions → Send… emails a report as a PDF or CSV
 * with the report's own permission, the Currency list knows retainer and recurring-template
 * currencies, and Bank Reconciliation Summary shows finished reconciliations.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  bankConnections,
  bankReconciliationItems,
  bankReconciliations,
  bankTransactions,
  recurringProfiles,
  retainers,
  sentEmails,
} from "../db/schema";
import { writeSettingsSection } from "./settings-store";
import { generateReportPdfBuffer, pdfWithFonts } from "./services/pdf-service";
import { configureEmailBinding } from "./services/email-service";
import { createTeamMemberRecord } from "./services/auth-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";
import { overlappingTextBoxes, pdfTextBoxes, readablePdf } from "./pdf-test-text";

const apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  configureEmailBinding(null);
  vi.restoreAllMocks();
  while (apps.length) apps.pop()!.close();
});

async function setup() {
  const t = createTestApp();
  apps.push(t);
  const res = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(res.status).toBe(200);
  return t;
}

/** Email through Postmark, with each message's JSON body kept. */
function captureEmail(t: ReturnType<typeof createTestApp>) {
  writeSettingsSection(t.db, "emails", {
    provider: "postmark",
    apiKey: "test-key",
    smtpFrom: "billing@example.com",
  });
  const sent: Array<Record<string, any>> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    sent.push(JSON.parse(String(init?.body ?? "{}")));
    return new Response(JSON.stringify({ MessageID: "m1", ErrorCode: 0 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  return sent;
}

const decode = (b64: string) => Buffer.from(b64, "base64").toString("utf-8");

describe("Send… a report (#962)", () => {
  it("emails the report as a CSV attachment named for the company, report and period", async () => {
    const t = await setup();
    const sent = captureEmail(t);
    const res = await t.request("POST", "/api/reports/profit-loss/send", {
      start: "2026-01-01",
      end: "2026-03-31",
      method: "accrual",
      to: "accountant@example.com",
      cc: "jane@example.com",
      message: "The quarter's numbers.",
      format: "csv",
    });
    expect(res.status).toBe(200);
    expect(res.json.data).toMatchObject({
      entityType: "report",
      entitySourceId: "profit-loss",
      toEmail: "accountant@example.com",
      ccEmail: "jane@example.com",
      status: "sent",
    });
    expect(sent).toHaveLength(1);
    const [mail] = sent;
    expect(mail.Subject).toContain("Profit and Loss");
    expect(mail.TextBody).toContain("The quarter's numbers.");
    expect(mail.Attachments).toHaveLength(1);
    const file = mail.Attachments[0];
    expect(file.Name).toBe(
      `${TEST_BUSINESS.name} - Profit and Loss for 2026-01-01 to 2026-03-31.csv`,
    );
    expect(file.ContentType).toBe("text/csv");
    const csv = decode(file.Content);
    expect(csv.startsWith("﻿Group,")).toBe(true);
    expect(csv).toContain("Net Profit");
    // The sent-email log names the file, never its contents.
    const logged = t.db.select().from(sentEmails).all();
    expect(logged).toHaveLength(1);
    expect(logged[0].rawJson).toMatchObject({
      file_attachments: [{ filename: file.Name }],
    });
  });

  it("emails a PDF, as of the date for a point-in-time report", async () => {
    const t = await setup();
    const sent = captureEmail(t);
    const res = await t.request("POST", "/api/reports/balance-sheet/send", {
      asOf: "2026-06-30",
      to: "accountant@example.com",
      format: "pdf",
    });
    expect(res.status).toBe(200);
    const file = sent[0].Attachments[0];
    expect(file.ContentType).toBe("application/pdf");
    expect(file.Name).toBe(`${TEST_BUSINESS.name} - Balance Sheet as of 2026-06-30.pdf`);
    expect(decode(file.Content).startsWith("%PDF-")).toBe(true);
  });

  it("needs a recipient and a known format", async () => {
    const t = await setup();
    captureEmail(t);
    const send = (body: Record<string, unknown>) =>
      t.request("POST", "/api/reports/profit-loss/send", { format: "csv", ...body });
    expect((await send({ to: "" })).status).toBe(400);
    expect((await send({ to: "jane@example.com", format: "docx" })).status).toBe(400);
    expect((await send({ to: "not an address" })).status).toBe(400);
    expect((await send({ to: "jane@example.com", start: "2026-13-01" })).status).toBe(400);
  });

  it("is allowed to whoever may view the report, and no one else", async () => {
    const t = await setup();
    captureEmail(t);
    const member = (role: string) => {
      const m = createTeamMemberRecord(
        t.db,
        { email: `${role}@example.com`, firstName: role, role },
        { status: "Active" },
      );
      return t.sessionCookie(m.userSourceId);
    };
    const send = (cookie: string, type: string) => {
      t.setCookie(cookie);
      return t.request("POST", `/api/reports/${type}/send`, {
        to: "jane@example.com",
        format: "csv",
      });
    };
    // A manager runs the aging report but not the financial statements, and sends the same.
    const manager = member("manager");
    expect((await send(manager, "accounts-aging")).status).toBe(200);
    expect((await send(manager, "profit-loss")).status).toBe(403);
    // An accountant can't send invoices (read-only Invoices) but can send the reports they view.
    const accountant = member("accountant");
    expect((await send(accountant, "profit-loss")).status).toBe(200);
    // An employee has no reports at all.
    expect((await send(member("employee"), "accounts-aging")).status).toBe(403);
  });

  it("sends the rows in the order the page shows them", async () => {
    const t = await setup();
    const sent = captureEmail(t);
    t.setCookie(t.getCookie());
    for (const [org, amount] of [
      ["Acme Inc.", "50"],
      ["Globex", "300"],
      ["Initech", "7"],
    ] as const) {
      const client = await t.request("POST", "/api/resources/clients", { organization: org });
      await t.request("POST", "/api/resources/invoices", {
        clientSourceId: client.json.data?.sourceId ?? client.json.sourceId,
        createDate: "2026-02-01",
        dueDate: "2026-02-01",
        status: "sent",
        lines: [{ name: "Work", qty: 1, unitCost: { amount } }],
      });
    }
    const res = await t.request("POST", "/api/reports/revenue-by-client/send", {
      start: "2026-01-01",
      end: "2026-12-31",
      to: "jane@example.com",
      format: "csv",
      sort: "amount",
      order: "asc",
    });
    expect(res.status).toBe(200);
    const csv = decode(sent[0].Attachments[0].Content);
    // Smallest first: neither the report's own order (by name) nor largest first.
    const order = ["Initech", "Acme Inc.", "Globex"].map((name) => csv.indexOf(name));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

describe("emailed reports in Sent Emails (#962 review)", () => {
  it("shows an emailed report only to members who may view that report", async () => {
    const t = await setup();
    captureEmail(t);
    const ownerCookie = t.getCookie();
    for (const type of ["profit-loss", "accounts-aging"]) {
      const res = await t.request("POST", `/api/reports/${type}/send`, {
        to: "accountant@example.com",
        message: `About ${type}`,
        format: "csv",
      });
      expect(res.status).toBe(200);
    }
    const ids = Object.fromEntries(
      t.db
        .select()
        .from(sentEmails)
        .all()
        .map((e) => [e.entitySourceId, e.sourceId]),
    );
    const member = (role: string, extra: Record<string, unknown> = {}) => {
      const m = createTeamMemberRecord(
        t.db,
        {
          email: `${role}-${Object.keys(extra).length}@example.com`,
          firstName: role,
          role,
          ...extra,
        },
        { status: "Active" },
      );
      return t.sessionCookie(m.userSourceId);
    };
    const seen = async (cookie: string) => {
      t.setCookie(cookie);
      const list = await t.request("GET", "/api/emails?entityType=report");
      const resources = await t.request("GET", "/api/resources/sentEmails");
      const fromResources = (resources.json.data ?? [])
        .filter((e: { entityType: string }) => e.entityType === "report")
        .map((e: { entitySourceId: string }) => e.entitySourceId)
        .sort();
      const fromList = (list.json.data ?? [])
        .map((e: { entitySourceId: string }) => e.entitySourceId)
        .sort();
      expect(fromResources).toEqual(fromList);
      return fromList;
    };

    expect(await seen(ownerCookie)).toEqual(["accounts-aging", "profit-loss"]);
    // A manager runs the aging report but not Profit and Loss: they see only the aging email.
    const manager = member("manager");
    expect(await seen(manager)).toEqual(["accounts-aging"]);
    t.setCookie(manager);
    expect((await t.request("GET", `/api/resources/sentEmails/${ids["profit-loss"]}`)).status).toBe(
      404,
    );
    expect(
      (await t.request("GET", `/api/resources/sentEmails/${ids["accounts-aging"]}`)).status,
    ).toBe(200);
    // Limited Client Access: a report covers every client, so no emailed reports at all.
    const limited = member("manager", {
      clientAccess: { mode: "specific", clientIds: ["c-1"] },
    });
    expect(await seen(limited)).toEqual([]);
  });
});

describe("emailed report PDFs (#962 review)", () => {
  it("prints a 12-month report landscape with every amount whole, and counts without decimals", async () => {
    const t = await setup();
    const sent = captureEmail(t);
    const client = await t.request("POST", "/api/resources/clients", { organization: "Globex" });
    const clientSourceId = client.json.data?.sourceId ?? client.json.sourceId;
    for (let m = 1; m <= 12; m++)
      await t.request("POST", "/api/resources/invoices", {
        clientSourceId,
        createDate: `2026-${String(m).padStart(2, "0")}-15`,
        dueDate: `2026-${String(m).padStart(2, "0")}-15`,
        status: "sent",
        lines: [{ name: "Work", qty: 1, unitCost: { amount: "12345.67" } }],
      });
    const res = await t.request("POST", "/api/reports/revenue-by-client/send", {
      start: "2026-01-01",
      end: "2026-12-31",
      to: "jane@example.com",
      format: "pdf",
    });
    expect(res.status).toBe(200);
    const bytes = new Uint8Array(Buffer.from(sent[0].Attachments[0].Content, "base64"));
    expect(Buffer.from(bytes).toString("latin1")).toContain("/MediaBox [0 0 792 612]");
    const text = readablePdf(bytes);
    expect(text).toContain("12,345.67");
    expect(text).toContain("148,148.04");
    expect(text).not.toContain("…");
    expect(text).toContain("Active Clients: 1");
    expect(text).not.toContain("Active Clients: 1.00");
    expect(overlappingTextBoxes(pdfTextBoxes(bytes))).toEqual([]);
  });

  it("keeps every column and the page number inside the margin of a wide landscape report", async () => {
    const t = await setup();
    const months = Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}`);
    const report = {
      title: "Profit and Loss",
      period: { start: "2026-01-01", end: "2026-12-31" },
      currency: "JPY",
      columns: [
        { key: "label", label: "Account" },
        ...months.map((m) => ({ key: m, label: m, num: true })),
        { key: "total", label: "Total", num: true },
      ],
      // Seven-figure amounts and long account names in every month, and enough rows for a second page.
      rows: Array.from({ length: 60 }, (_, i) => ({
        label: `Professional consulting and advisory services income ${i + 1}`,
        cells: [...months.map(() => 9_876_543), 118_518_516],
      })),
    };
    const bytes = new Uint8Array(
      (await pdfWithFonts(() => generateReportPdfBuffer(t.db, report)))!,
    );
    expect(Buffer.from(bytes).toString("latin1")).toContain("/MediaBox [0 0 792 612]");
    const boxes = pdfTextBoxes(bytes);
    expect(boxes.some((b) => b.text === "118,518,516.00")).toBe(true);
    const right = 792 - 48;
    expect(boxes.filter((b) => b.x + b.width > right + 0.5).map((b) => b.text)).toEqual([]);
    // "Page n of m" ends at the right margin, as on a portrait page.
    const footer = boxes.find((b) => b.text === "Page 2 of 2")!;
    expect(footer.x + footer.width).toBeCloseTo(right, 0);
    expect(overlappingTextBoxes(boxes)).toEqual([]);
  });

  it("keeps a narrow report portrait", async () => {
    const t = await setup();
    const sent = captureEmail(t);
    await t.request("POST", "/api/reports/balance-sheet/send", {
      to: "jane@example.com",
      format: "pdf",
    });
    const pdf = Buffer.from(sent[0].Attachments[0].Content, "base64").toString("latin1");
    expect(pdf).toContain("/MediaBox [0 0 612 792]");
  });
});

describe("Trial Balance with no activity (#963 review)", () => {
  it("counts no active accounts", async () => {
    const t = await setup();
    const res = await t.request("GET", "/api/reports/trial-balance?asOf=2026-06-30");
    expect(res.json.summaryCards).toEqual(
      expect.arrayContaining([{ label: "Active Accounts", value: 0 }]),
    );
  });
});

describe("report currencies (#962)", () => {
  it("offers a currency used only on a retainer or a recurring template", async () => {
    const t = await setup();
    t.db.insert(retainers).values({ sourceId: "ret-1", currencyCode: "GBP", rawJson: {} }).run();
    t.db
      .insert(recurringProfiles)
      .values({ sourceId: "rec-1", currencyCode: "chf", rawJson: {} })
      .run();
    const res = await t.request("GET", "/api/reports/retainer-summary");
    expect(res.status).toBe(200);
    expect(res.json.availableCurrencies).toEqual(expect.arrayContaining(["CHF", "GBP", "USD"]));
  });
});

describe("Bank Reconciliation Summary (#963)", () => {
  it("shows finished reconciliations and marks the transactions they cleared", async () => {
    const t = await setup();
    t.db
      .insert(bankConnections)
      .values({
        sourceId: "bank-1",
        institutionName: "Example Bank",
        accountName: "Operating",
        status: "manual",
        rawJson: {},
      })
      .run();
    // Money out is positive, as bank feeds send it.
    for (const [id, date, amount] of [
      ["tx-1", "2026-03-05", "-500.00"],
      ["tx-2", "2026-03-10", "120.00"],
      ["tx-3", "2026-04-02", "30.00"],
    ] as const)
      t.db
        .insert(bankTransactions)
        .values({
          sourceId: id,
          bankConnectionSourceId: "bank-1",
          date,
          amount,
          currencyCode: "USD",
          description: `Transaction ${id}`,
          rawJson: {},
        })
        .run();
    t.db
      .insert(bankReconciliations)
      .values({
        sourceId: "rec-1",
        bankConnectionSourceId: "bank-1",
        statementStartDate: "2026-03-01",
        statementEndDate: "2026-03-31",
        currencyCode: "USD",
        openingBalanceMinor: 100_00,
        endingBalanceMinor: 480_00,
        status: "completed",
        createdAt: "2026-04-01T00:00:00.000Z",
        completedAt: "2026-04-01T00:00:00.000Z",
        updatedAt: "2026-04-01T00:00:00.000Z",
      })
      .run();
    t.db
      .insert(bankReconciliationItems)
      .values([
        { reconciliationSourceId: "rec-1", bankTransactionSourceId: "tx-1", amountMinor: -500_00 },
        { reconciliationSourceId: "rec-1", bankTransactionSourceId: "tx-2", amountMinor: 120_00 },
      ])
      .run();
    // One still in progress isn't a finished reconciliation, and what it ticked isn't cleared yet.
    t.db
      .insert(bankReconciliations)
      .values({
        sourceId: "rec-2",
        bankConnectionSourceId: "bank-1",
        statementEndDate: "2026-04-30",
        currencyCode: "USD",
        openingBalanceMinor: 480_00,
        endingBalanceMinor: 0,
        status: "in_progress",
        createdAt: "2026-05-01T00:00:00.000Z",
        updatedAt: "2026-05-01T00:00:00.000Z",
      })
      .run();

    t.db
      .insert(bankReconciliationItems)
      .values({
        reconciliationSourceId: "rec-2",
        bankTransactionSourceId: "tx-3",
        amountMinor: 30_00,
      })
      .run();
    const res = await t.request(
      "GET",
      "/api/reports/bank-reconciliation?start=2026-01-01&end=2026-12-31",
    );
    expect(res.status).toBe(200);
    const rows = res.json.rows as Array<{ label: string; cells: Array<string | number> }>;
    const rec = rows.filter((r) => r.label.startsWith("Reconciled: statement ending"));
    expect(rec).toHaveLength(1);
    expect(rec[0].cells[0]).toContain("Statement ending balance 480.00 USD");
    // Opening 100 + deposit 500 − withdrawal 120 = 480: no difference.
    expect(rec[0].cells[0]).toContain("cleared balance 480.00 USD");
    expect(rec[0].cells[0]).toContain("2 transactions cleared");
    expect(rec[0].cells[1]).toBe("Reconciled");
    const status = (id: string) =>
      rows.find((r) => r.cells[0] === `Transaction ${id}`)?.cells[1] as string;
    expect(status("tx-1")).toMatch(/· Cleared$/);
    expect(status("tx-2")).toMatch(/· Cleared$/);
    expect(status("tx-3")).not.toMatch(/Cleared/);
    expect(res.json.summaryCards).toEqual(
      expect.arrayContaining([
        { label: "Reconciliations Finished", value: 1 },
        { label: "Reconciled Through", value: "2026-03-31" },
      ]),
    );

    // A statement ending outside the dates isn't listed.
    const april = await t.request(
      "GET",
      "/api/reports/bank-reconciliation?start=2026-04-01&end=2026-04-30",
    );
    expect(
      (april.json.rows as Array<{ label: string }>).some((r) => r.label.startsWith("Reconciled")),
    ).toBe(false);
  });
});
