// #972: Recurring Revenue counts revenue without sales tax (as FreshBooks does), includes active
// retainers, projects months after today, and keeps a stopped template's status out of Next Issue.
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { reportCsvRows } from "../../shared/report-export";
import { businessToday, loadReportBusinessInfo } from "../repositories/business-info";
import { runReport } from "../repositories/reports";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { rangePreset } from "../../shared/report-presets";
import { generateNow } from "./recurring";
import { generateRetainerInvoice } from "./retainers";

let t: ReturnType<typeof createTestApp>;
let client = "";
beforeEach(async () => {
  t = createTestApp();
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Acme Inc.",
      currencyCode: "USD",
    })
  ).json.data.sourceId;
});
afterEach(() => t.close());

const today = () => new Date().toISOString().slice(0, 10);
async function template(body: Record<string, unknown>) {
  const res = await t.request("POST", "/api/resources/recurringProfiles", {
    clientSourceId: client,
    frequency: "m",
    currencyCode: "USD",
    nextDate: "2099-01-01",
    ...body,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.data as { sourceId: string; amount: string };
}
const report = (type = "recurring-revenue", start = today(), end = today()) =>
  runReport(t.db, type, { start, end, currency: "USD" });
const total = (r: ReturnType<typeof report>) => r.rows.find((x) => x.kind === "total")!;
/** A row's cell in the column with this key (cells start after the label column). */
const cell = (r: ReturnType<typeof report>, row: { cells: unknown[] }, key: string) =>
  row.cells[r.columns.findIndex((c) => c.key === key) - 1];

it("leaves sales tax out of Monthly and Annualized", async () => {
  await t.request("POST", "/api/resources/taxes", { name: "Sales Tax", amount: "10" });
  const tpl = await template({
    lines: [{ name: "Hosting", qty: 1, unitCost: 100, taxName1: "Sales Tax", taxPercent1: 10 }],
  });
  expect(Number(tpl.amount)).toBe(110);
  for (const type of ["recurring-revenue", "recurring-revenue-details"]) {
    const r = report(type);
    expect(cell(r, total(r), "mrr"), type).toBe(100);
    expect(cell(r, total(r), "arr"), type).toBe(1200);
  }
  // Details shows the invoice amount before tax too.
  const line = report("recurring-revenue-details").rows.find((x) => x.kind === "line")!;
  expect(line.cells[3]).toBe(100);
});

it("takes a template's discount off, as the invoices it makes do", async () => {
  await template({ lines: [{ name: "Hosting", qty: 2, unitCost: 50 }], discountValue: 10 });
  const r = report();
  expect(cell(r, total(r), "mrr")).toBe(90);
});

it("projects months after today from the templates running now", async () => {
  await template({ lines: [{ name: "Hosting", qty: 1, unitCost: 100 }] });
  const y = Number(today().slice(0, 4)) + 1;
  const r = report("recurring-revenue", `${y}-01-01`, `${y}-12-31`);
  expect(r.mrrByMonth).toHaveLength(12);
  expect(r.mrrByMonth?.every((m) => m.mrr === 100)).toBe(true);
  expect(total(r).cells.slice(-12)).toEqual(Array(12).fill(100));
});

it("counts active retainers, and leaves out paused ones", async () => {
  const add = (status: string) =>
    t.request("POST", "/api/resources/retainers", {
      clientSourceId: client,
      title: "Monthly Retainer",
      amount: "500",
      frequency: "monthly",
      currencyCode: "USD",
      startDate: "2025-01-01",
      status,
    });
  expect((await add("active")).status).toBe(201);
  expect((await add("paused")).status).toBe(201);
  for (const type of ["recurring-revenue", "recurring-revenue-details"]) {
    const r = report(type);
    expect(cell(r, total(r), "mrr"), type).toBe(500);
    expect(cell(r, total(r), "arr"), type).toBe(6000);
  }
  const details = report("recurring-revenue-details");
  expect(details.rows.some((x) => x.cells[0] === "Monthly Retainer")).toBe(true);
});

it("shows a stopped template's status in Status, not Next Issue", async () => {
  const tpl = await template({ lines: [{ name: "Hosting", qty: 1, unitCost: 100 }] });
  const y = Number(today().slice(0, 4)) - 1;
  // Running last year, paused now.
  t.sqlite
    .prepare("UPDATE recurring_profiles SET create_date = ? WHERE source_id = ?")
    .run(`${y}-01-15`, tpl.sourceId);
  t.sqlite
    .prepare("UPDATE recurring_profile_events SET event_date = ? WHERE profile_source_id = ?")
    .run(`${y}-01-15`, tpl.sourceId);
  await t.request("PUT", `/api/resources/recurringProfiles/${tpl.sourceId}`, { status: "paused" });
  const r = report("recurring-revenue-details", `${y}-01-01`, today());
  const next = r.columns.findIndex((c) => c.key === "next") - 1;
  const status = r.columns.findIndex((c) => c.key === "status") - 1;
  expect(status).toBeGreaterThan(0);
  const line = r.rows.find((x) => x.kind === "line")!;
  expect(line.cells[next]).toBe("—");
  expect(String(line.cells[status]).toLowerCase()).toBe("paused");
  // Monthly and Annualized stay where the dashboard reads them.
  expect(r.columns[5].key).toBe("mrr");
  expect(r.columns[6].key).toBe("arr");
});

// ---------------------------------------------------------------------------
// Filters and the forward-looking schedule (#972, second part)
// ---------------------------------------------------------------------------

/** The first of the month `offset` months from today. */
function monthStart(offset: number) {
  const d = new Date(today());
  const first = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offset, 1));
  return first.toISOString().slice(0, 10);
}
const next12 = () => rangePreset("next12Months", today())!;

it("limits both reports to the clients chosen, within the member's Client Access", async () => {
  const other = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Globex Ltd.",
      currencyCode: "USD",
    })
  ).json.data.sourceId as string;
  await template({ lines: [{ name: "Hosting", qty: 1, unitCost: 100 }] });
  await template({ clientSourceId: other, lines: [{ name: "Support", qty: 1, unitCost: 40 }] });
  for (const type of ["recurring-revenue", "recurring-revenue-details"]) {
    const all = report(type);
    expect(cell(all, total(all), "mrr"), type).toBe(140);
    const one = runReport(t.db, type, {
      start: today(),
      end: today(),
      currency: "USD",
      clients: other,
    });
    expect(cell(one, total(one), "mrr"), type).toBe(40);
    expect(one.rows.filter((x) => x.kind === "line").map((x) => x.label)).toEqual(["Globex Ltd."]);
  }
  // A member who only sees Acme can't add Globex to the filter: it's dropped, not shown.
  const acmeOnly = (id: string | null) => id === client;
  const scoped = runReport(
    t.db,
    "recurring-revenue",
    { start: today(), end: today(), currency: "USD", clients: `${client},${other}` },
    { allowClient: acmeOnly },
  );
  expect(cell(scoped, total(scoped), "mrr")).toBe(100);
  const none = runReport(
    t.db,
    "recurring-revenue",
    { start: today(), end: today(), currency: "USD", clients: other },
    { allowClient: acmeOnly },
  );
  expect(cell(none, total(none), "mrr")).toBe(0);
});

it("drops Annual's empty columns and links each client", async () => {
  await template({ lines: [{ name: "Hosting", qty: 1, unitCost: 100 }] });
  const r = report();
  expect(r.columns.map((c) => c.key)).toEqual(["client", "profile", "mrr", "arr"]);
  const line = r.rows.find((x) => x.kind === "line")!;
  expect(line.href).toBe(`/clients/${client}`);
  expect(total(r).pinned).toBe(true);
  // Details links each row to its template.
  const d = report("recurring-revenue-details");
  const tplRow = d.rows.find((x) => x.kind === "line")!;
  expect(tplRow.href).toMatch(/^\/recurring-templates\/.+\/edit$/);
});

it("stops projecting a template once its remaining invoices run out", async () => {
  // Three invoices left, the first on the 1st of next month: next month and the two after it.
  await template({
    lines: [{ name: "Hosting", qty: 1, unitCost: 100 }],
    nextDate: monthStart(1),
    totalOccurrences: 3,
  });
  const { start, end } = next12();
  const annual = report("recurring-revenue", start, end);
  expect(annual.mrrByMonth?.map((m) => m.mrr)).toEqual([100, 100, 100, 100, ...Array(8).fill(0)]);
  expect(annual.footnotes?.some((f) => f.includes("stop after a number of invoices"))).toBe(true);

  // Details looks ahead: each month is what's scheduled to be invoiced in it.
  const details = report("recurring-revenue-details", start, end);
  const due = details.columns.filter((c) => c.key.startsWith("due-"));
  expect(due).toHaveLength(12);
  expect(due[1].key).toBe(`due-${monthStart(1).slice(0, 7)}`);
  const line = details.rows.find((x) => x.kind === "line")!;
  expect(due.map((c) => cell(details, line, c.key))).toEqual([
    0,
    100,
    100,
    100,
    ...Array(8).fill(0),
  ]);
  expect(String(cell(details, line, "status"))).toMatch(/\(3 left\)$/);
  expect(due.map((c) => cell(details, total(details), c.key))).toEqual([
    0,
    100,
    100,
    100,
    ...Array(8).fill(0),
  ]);
});

it("schedules every issue date in a month, before sales tax", async () => {
  await t.request("POST", "/api/resources/taxes", { name: "Sales Tax", amount: "10" });
  await template({
    lines: [{ name: "Cleaning", qty: 1, unitCost: 50, taxName1: "Sales Tax", taxPercent1: 10 }],
    frequency: "w",
    nextDate: monthStart(1),
  });
  const next = monthStart(1);
  const end = rangePreset("thisMonth", next)!.end;
  const d = report("recurring-revenue-details", next, end);
  const line = d.rows.find((x) => x.kind === "line")!;
  // Weekly from the 1st: the 1st, 8th, 15th, 22nd and 29th when the month is long enough.
  const issues = [1, 8, 15, 22, 29].filter((day) => day <= Number(end.slice(8, 10))).length;
  expect(cell(d, line, `due-${next.slice(0, 7)}`)).toBe(50 * issues);
});

// Review follow-ups on #995.

it("projects nothing past the next date when a template has no invoices left", async () => {
  const tpl = await template({
    lines: [{ name: "Hosting", qty: 1, unitCost: 100 }],
    nextDate: monthStart(1),
    totalOccurrences: 3,
  });
  // Three made of three, yet still active with a next date (the total lowered on an edit).
  t.sqlite
    .prepare("UPDATE recurring_profiles SET occurrences = 4 WHERE source_id = ?")
    .run(tpl.sourceId);
  const { start, end } = next12();
  const annual = report("recurring-revenue", start, end);
  expect(annual.mrrByMonth?.map((m) => m.mrr)).toEqual([100, ...Array(11).fill(0)]);
  const details = report("recurring-revenue-details", start, end);
  const line = details.rows.find((x) => x.kind === "line")!;
  expect(String(cell(details, line, "status"))).not.toMatch(/left/);
  const due = details.columns.filter((c) => c.key.startsWith("due-"));
  expect(due.map((c) => cell(details, line, c.key))).toEqual(Array(12).fill(0));
});

it("stops projecting a retainer once its Number of invoices runs out", async () => {
  const res = await t.request("POST", "/api/resources/retainers", {
    clientSourceId: client,
    title: "Two-month Retainer",
    amount: "500",
    frequency: "monthly",
    currencyCode: "USD",
    startDate: monthStart(1),
    nextIssueDate: monthStart(1),
    numberOfInvoices: 2,
    status: "active",
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  const { start, end } = next12();
  const annual = report("recurring-revenue", start, end);
  // It starts next month, and its second (last) invoice covers the month after.
  expect(annual.mrrByMonth?.map((m) => m.mrr)).toEqual([0, 500, 500, ...Array(9).fill(0)]);
  const details = report("recurring-revenue-details", start, end);
  const line = details.rows.find((x) => x.cells[0] === "Two-month Retainer")!;
  const due = details.columns.filter((c) => c.key.startsWith("due-"));
  expect(due.map((c) => cell(details, line, c.key))).toEqual([0, 500, 500, ...Array(9).fill(0)]);
  expect(String(cell(details, line, "status"))).toMatch(/\(2 left\)$/);
});

// ---------------------------------------------------------------------------
// Other (non-recurring) revenue stream (#994)
// ---------------------------------------------------------------------------

async function invoice(body: Record<string, unknown>) {
  const res = await t.request("POST", "/api/resources/invoices", {
    clientSourceId: client,
    currencyCode: "USD",
    status: "sent",
    createDate: monthStart(0),
    lines: [{ name: "Consulting", qty: 1, unitCost: 250 }],
    ...body,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.data as { sourceId: string; amount: string };
}

/** Line rows belonging to the named section ("Recurring Revenue" or "Other"). */
function sectionLines(r: ReturnType<typeof report>, name: string) {
  const start = r.rows.findIndex((x) => x.kind === "section" && x.label === name);
  if (start < 0) return [];
  const out = [];
  for (let i = start + 1; i < r.rows.length; i++) {
    const row = r.rows[i];
    if (row.kind === "section" || row.kind === "subtotal" || row.kind === "total") break;
    if (row.kind === "line" && !row.pinned) out.push(row);
  }
  return out;
}

const subtotal = (r: ReturnType<typeof report>, label: string) =>
  r.rows.find((x) => x.kind === "subtotal" && x.label === label)!;

it("shows both Recurring and Other streams and accurate Total Revenue for a client", async () => {
  const mPrev = monthStart(-1);
  const mCurr = monthStart(0);
  const mPrevKey = `mrr-${mPrev.slice(0, 7)}`;
  const mCurrKey = `mrr-${mCurr.slice(0, 7)}`;

  const tpl = await template({ lines: [{ name: "Hosting", qty: 1, unitCost: 100 }] });
  t.sqlite
    .prepare("UPDATE recurring_profiles SET create_date = ? WHERE source_id = ?")
    .run(mPrev, tpl.sourceId);
  t.sqlite
    .prepare("UPDATE recurring_profile_events SET event_date = ? WHERE profile_source_id = ?")
    .run(mPrev, tpl.sourceId);

  // One-off (non-recurring) invoice in the previous month, and a draft (ignored) in this month.
  await invoice({ createDate: mPrev, lines: [{ name: "Setup", qty: 1, unitCost: 250 }] });
  await invoice({
    createDate: mCurr,
    status: "draft",
    lines: [{ name: "Draft work", qty: 1, unitCost: 999 }],
  });

  const end = rangePreset("thisMonth", mCurr)!.end;
  const r = report("recurring-revenue", mPrev, end);

  expect(r.rows.filter((x) => x.kind === "section").map((x) => x.label)).toEqual([
    "Recurring Revenue",
    "Other",
  ]);
  const recLines = sectionLines(r, "Recurring Revenue");
  const otherLines = sectionLines(r, "Other");
  expect(recLines.map((x) => x.label)).toEqual(["Acme Inc."]);
  expect(otherLines.map((x) => x.label)).toEqual(["Acme Inc."]);
  expect(otherLines[0].href).toBe(`/clients/${client}`);
  expect(cell(r, otherLines[0], "mrr")).toBe("");
  expect(cell(r, otherLines[0], "arr")).toBe("");
  expect(cell(r, otherLines[0], mPrevKey)).toBe(250);
  expect(cell(r, otherLines[0], mCurrKey)).toBe(0);

  const recSub = subtotal(r, "Total Recurring Revenue");
  const otherSub = subtotal(r, "Total Other");
  const grand = total(r);
  expect(grand.label).toBe("Total Revenue (USD)");
  expect(grand.pinned).toBe(true);

  expect(cell(r, recSub, mPrevKey)).toBe(100);
  expect(cell(r, recSub, mCurrKey)).toBe(100);
  expect(cell(r, otherSub, mPrevKey)).toBe(250);
  expect(cell(r, otherSub, mCurrKey)).toBe(0);
  expect(cell(r, grand, mPrevKey)).toBe(350);
  expect(cell(r, grand, mCurrKey)).toBe(100);

  // Monthly / Annualized and mrrByMonth stay pure recurring MRR for the dashboard.
  expect(cell(r, grand, "mrr")).toBe(100);
  expect(cell(r, grand, "arr")).toBe(1200);
  expect(r.mrrByMonth?.map((m) => m.mrr)).toEqual([100, 100]);

  // CSV export carries each section into Group, leaving the pinned Total Revenue ungrouped.
  const csv = reportCsvRows(r);
  expect(csv.find((row) => row.Client === "Total Recurring Revenue")?.Group).toBe(
    "Recurring Revenue",
  );
  expect(csv.find((row) => row.Client === "Total Other")?.Group).toBe("Other");
  expect(csv.find((row) => row.Client === "Total Revenue (USD)")?.Group).toBe("");
});

it("excludes template-generated and retainer-linked invoices from Other so they are not double-counted", async () => {
  // 1. Recurring template generates a sent invoice (dated businessToday).
  const bizToday = businessToday(loadReportBusinessInfo(t.db));
  const bizMonthStart = `${bizToday.slice(0, 7)}-01`;
  const bizPrevStart = monthStart(-1);
  const bizMonthKey = `mrr-${bizToday.slice(0, 7)}`;
  const bizEnd = rangePreset("thisMonth", bizToday)!.end;

  const tpl = await template({
    lines: [{ name: "Hosting", qty: 1, unitCost: 100 }],
  });
  const issuedTpl = await generateNow({ db: t.db, sqlite: t.sqlite }, tpl.sourceId);
  expect(issuedTpl.invoiceSourceId).toBeTruthy();
  await t.request("POST", `/api/resources/invoices/${issuedTpl.invoiceSourceId}/action`, {
    action: "mark_sent",
  });

  // 2. Retainer generates a sent invoice.
  const retRes = await t.request("POST", "/api/resources/retainers", {
    clientSourceId: client,
    title: "Monthly Retainer",
    amount: "500",
    frequency: "monthly",
    currencyCode: "USD",
    startDate: bizMonthStart,
    nextIssueDate: bizMonthStart,
    status: "active",
  });
  expect(retRes.status, JSON.stringify(retRes.json)).toBe(201);
  const issuedRet = await generateRetainerInvoice(
    { db: t.db, sqlite: t.sqlite },
    retRes.json.data.sourceId,
    { early: true },
    bizToday,
  );
  expect(issuedRet.ok).toBe(true);
  await t.request("POST", `/api/resources/invoices/${issuedRet.invoiceSourceId}/action`, {
    action: "mark_sent",
  });

  // 3. One genuine non-recurring invoice for the same client.
  await invoice({ createDate: bizToday, lines: [{ name: "Audit", qty: 1, unitCost: 300 }] });

  const r = report("recurring-revenue", bizPrevStart, bizEnd);
  expect(cell(r, subtotal(r, "Total Recurring Revenue"), bizMonthKey)).toBe(600);
  expect(cell(r, subtotal(r, "Total Other"), bizMonthKey)).toBe(300);
  expect(cell(r, total(r), bizMonthKey)).toBe(900);
  expect(r.mrrByMonth?.at(-1)?.mrr).toBe(600);
});

it("excludes sales tax from Other revenue, consistent with #980", async () => {
  await t.request("POST", "/api/resources/taxes", { name: "Sales Tax", amount: "10" });
  const mCurr = monthStart(0);
  const mCurrKey = `mrr-${mCurr.slice(0, 7)}`;
  const end = rangePreset("thisMonth", mCurr)!.end;

  const inv = await invoice({
    createDate: mCurr,
    lines: [{ name: "Advisory", qty: 2, unitCost: 100, taxName1: "Sales Tax", taxPercent1: 10 }],
    discountValue: 10,
  });
  // Subtotal 200 - 10% discount = 180 pre-tax; + 10% tax = 198 total.
  expect(Number(inv.amount)).toBe(198);

  const r = report("recurring-revenue", mCurr, end);
  expect(cell(r, subtotal(r, "Total Other"), mCurrKey)).toBe(180);
  expect(cell(r, total(r), mCurrKey)).toBe(180);
});

it("shows no Other revenue in future projected months", async () => {
  await template({ lines: [{ name: "Hosting", qty: 1, unitCost: 100 }] });
  const bizToday = businessToday(loadReportBusinessInfo(t.db));
  const { start, end } = rangePreset("next12Months", bizToday)!;
  const d = new Date(`${bizToday.slice(0, 7)}-01T00:00:00Z`);
  const nextMonthStart = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))
    .toISOString()
    .slice(0, 10);
  // One invoice dated today (in the current month) and one post-dated into next month.
  await invoice({ createDate: bizToday, lines: [{ name: "Current Work", qty: 1, unitCost: 400 }] });
  await invoice({
    createDate: nextMonthStart,
    lines: [{ name: "Future Work", qty: 1, unitCost: 750 }],
  });

  const r = report("recurring-revenue", start, end);
  const otherSub = subtotal(r, "Total Other");
  const grand = total(r);
  expect(cell(r, otherSub, `mrr-${bizToday.slice(0, 7)}`)).toBe(400);
  expect(cell(r, otherSub, `mrr-${nextMonthStart.slice(0, 7)}`)).toBe(0);
  expect(otherSub.cells.slice(-11)).toEqual(Array(11).fill(0));
  expect(cell(r, grand, `mrr-${bizToday.slice(0, 7)}`)).toBe(500);
  expect(grand.cells.slice(-11)).toEqual(Array(11).fill(100));
  expect(r.mrrByMonth?.map((m) => m.mrr)).toEqual(Array(12).fill(100));
});

it("applies the Clients filter and Client Access scope to Other revenue", async () => {
  const globex = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Globex Ltd.",
      currencyCode: "USD",
    })
  ).json.data.sourceId as string;

  const mCurr = monthStart(0);
  const mCurrKey = `mrr-${mCurr.slice(0, 7)}`;
  const end = rangePreset("thisMonth", mCurr)!.end;

  await template({ clientSourceId: client, lines: [{ name: "Hosting", qty: 1, unitCost: 100 }] });
  await invoice({
    clientSourceId: client,
    createDate: mCurr,
    lines: [{ name: "Acme One-Off", qty: 1, unitCost: 200 }],
  });
  await invoice({
    clientSourceId: globex,
    createDate: mCurr,
    lines: [{ name: "Globex One-Off", qty: 1, unitCost: 350 }],
  });

  const all = report("recurring-revenue", monthStart(-1), end);
  expect(cell(all, subtotal(all, "Total Other"), mCurrKey)).toBe(550);
  expect(sectionLines(all, "Other").map((x) => x.label)).toEqual(["Globex Ltd.", "Acme Inc."]);

  // Clients filter narrows Other to Globex only.
  const onlyGlobex = runReport(t.db, "recurring-revenue", {
    start: monthStart(-1),
    end,
    currency: "USD",
    clients: globex,
  });
  expect(cell(onlyGlobex, subtotal(onlyGlobex, "Total Recurring Revenue"), mCurrKey)).toBe(0);
  expect(cell(onlyGlobex, subtotal(onlyGlobex, "Total Other"), mCurrKey)).toBe(350);
  expect(cell(onlyGlobex, total(onlyGlobex), mCurrKey)).toBe(350);
  expect(sectionLines(onlyGlobex, "Other").map((x) => x.label)).toEqual(["Globex Ltd."]);

  // Client Access hides Globex even when requested in the Clients filter.
  const acmeOnly = (id: string | null) => id === client;
  const scoped = runReport(
    t.db,
    "recurring-revenue",
    { start: monthStart(-1), end, currency: "USD", clients: `${client},${globex}` },
    { allowClient: acmeOnly },
  );
  expect(cell(scoped, subtotal(scoped, "Total Recurring Revenue"), mCurrKey)).toBe(100);
  expect(cell(scoped, subtotal(scoped, "Total Other"), mCurrKey)).toBe(200);
  expect(cell(scoped, total(scoped), mCurrKey)).toBe(300);
  expect(sectionLines(scoped, "Other").map((x) => x.label)).toEqual(["Acme Inc."]);

  // Requesting only a hidden client shows zero Other revenue too.
  const hidden = runReport(
    t.db,
    "recurring-revenue",
    { start: monthStart(-1), end, currency: "USD", clients: globex },
    { allowClient: acmeOnly },
  );
  expect(cell(hidden, subtotal(hidden, "Total Other"), mCurrKey)).toBe(0);
  expect(sectionLines(hidden, "Other")).toEqual([]);
});

it("projects a template stored with a huge invoice count without stepping through each one", async () => {
  const tpl = await template({
    nextDate: today(),
    lines: [{ name: "Hosting", qty: 1, unitCost: 100 }],
  });
  // The API caps How Many at 1,000; a row stored before that may hold any number.
  t.sqlite
    .prepare("UPDATE recurring_profiles SET total_occurrences = ? WHERE source_id = ?")
    .run(1_000_000_000_000, tpl.sourceId);
  const y = Number(today().slice(0, 4)) + 1;
  const start = performance.now();
  const r = report("recurring-revenue", `${y}-01-01`, `${y}-12-31`);
  expect(performance.now() - start).toBeLessThan(2000);
  expect(r.mrrByMonth?.every((m) => m.mrr === 100)).toBe(true);
});
