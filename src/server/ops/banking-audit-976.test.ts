// #976: a statement import's (or a bank connection's) start date is in its Audit Log entry.
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { runReport } from "../repositories/reports";

let app: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  app = createTestApp();
  expect(
    (await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
      .status,
  ).toBe(200);
});
afterEach(() => app.close());

const CSV = "Date,Description,Amount\n2026-03-02,Example Toner,-12.00\n2026-03-05,Coffee,-4.00\n";
const importEvents = () =>
  (
    app.sqlite
      .prepare("SELECT payload_json AS p FROM app_events WHERE type = 'banking.import_statement'")
      .all() as Array<{ p: string }>
  ).map((r) => JSON.parse(r.p) as Record<string, unknown>);

it("records the start date an import was given", async () => {
  const r = await app.request("POST", "/api/banking/import-statement", {
    filename: "march.csv",
    institutionName: "Example Bank",
    content: CSV,
    importFrom: "2026-03-03",
  });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  expect(importEvents().at(-1)).toMatchObject({ importFrom: "2026-03-03" });
  const log = runReport(app.db, "audit-log", { start: "2000-01-01", end: "2100-12-31" });
  const row = log.rows.find((x) => x.cells[5] === "banking.import_statement")!;
  expect(String(row.cells[4])).toMatch(/2026-03-03|Mar/);
});

it("says when an import was asked for all history, and adds nothing when it wasn't given one", async () => {
  await app.request("POST", "/api/banking/import-statement", {
    filename: "all.csv",
    institutionName: "Example Bank",
    content: CSV,
    importFrom: null,
  });
  expect(importEvents().at(-1)).toMatchObject({ importFrom: "All available history" });
  await app.request("POST", "/api/banking/import-statement", {
    filename: "plain.csv",
    institutionName: "Other Example Bank",
    content: CSV,
  });
  expect(importEvents().at(-1)).not.toHaveProperty("importFrom");
});
