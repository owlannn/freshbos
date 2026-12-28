/**
 * #788: service rates, task rates and the default hourly rate keep their currency, as team member
 * rates do since #756. Time billed in JPY is never valued at a USD service or default rate; it has
 * no rate until one in JPY is set, and the message says why. Fictional data only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type App = ReturnType<typeof createTestApp>;
let t: App;
let usdClient = "";
let jpyClient = "";

const api = (method: string, path: string, body?: unknown) => t.request(method, path, body);

async function logTime(clientSourceId: string, extra: Record<string, unknown> = {}) {
  const res = await api("POST", "/api/resources/timeEntries", {
    duration: 3600,
    isLogged: true,
    startedAt: "2026-12-01T12:00:00",
    clientSourceId,
    ...extra,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.data.sourceId as string;
}

const preview = (clientSourceId: string, timeEntryIds: string[]) =>
  api("POST", "/api/resources/timeEntries/all/actions/generate_invoice", {
    clientSourceId,
    timeEntryIds,
    preview: true,
  });

const rates = (res: { json: Record<string, any> }) =>
  ((res.json.preview?.lines ?? []) as Array<Record<string, unknown>>).map((l) =>
    Number(l.unitCost ?? l.rate),
  );

beforeAll(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  // A $50 default hourly rate (Settings).
  const settings = t.db.select().from(schema.businessSettings).get()!;
  t.db
    .update(schema.businessSettings)
    .set({ rawJson: { ...(settings.rawJson as object), defaultHourlyRate: 50 } })
    .run();
  usdClient = (await api("POST", "/api/resources/clients", { organization: "Acme Inc." })).json.data
    .sourceId;
  jpyClient = (
    await api("POST", "/api/resources/clients", {
      organization: "Example KK",
      currencyCode: "JPY",
    })
  ).json.data.sourceId;
});

afterAll(() => t?.close());

describe("rates keep their currency (#788)", () => {
  it("checks invoice rate overrides like project rates in the invoice currency", async () => {
    const rate = 10.125;
    const project = await api("POST", "/api/resources/projects", {
      clientSourceId: usdClient,
      title: "Print run",
      rate,
    });
    expect(project.status).toBe(400);
    const id = await logTime(usdClient, { duration: 360000 });
    const path = `/api/resources/timeEntries/${id}/actions/generate_invoice`;
    const res = await api("POST", path, { rate });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe(project.json.error);
    const kwd = await api("POST", path, { rate, currencyCode: "KWD", preview: true });
    expect(rates(kwd)).toEqual([rate]);
  });

  it("bills the USD default hourly rate for USD time only", async () => {
    const usd = await logTime(usdClient);
    expect(rates(await preview(usdClient, [usd]))).toEqual([50]);

    const jpy = await logTime(jpyClient);
    const res = await preview(jpyClient, [jpy]);
    expect(res.json.ok, JSON.stringify(res.json)).toBe(false);
    expect(res.json.error).toContain("No hourly rate");
    expect(res.json.error).toContain("JPY");
    expect(res.json.error).toContain("aren't converted");
  });

  it("bills a service rate only for time in its currency", async () => {
    const svc = await api("POST", "/api/resources/services", { name: "Design", rate: 90 });
    expect(svc.status, JSON.stringify(svc.json)).toBe(201);
    const serviceSourceId = svc.json.data.sourceId;
    const usd = await logTime(usdClient, { serviceSourceId });
    expect(rates(await preview(usdClient, [usd]))).toEqual([90]);

    const jpy = await logTime(jpyClient, { serviceSourceId });
    expect((await preview(jpyClient, [jpy])).json.ok).toBe(false);

    // The same service priced in JPY: JPY time bills at it, and USD time no longer does.
    const put = await api("PUT", `/api/resources/services/${serviceSourceId}`, {
      rate: 12000,
      currencyCode: "JPY",
    });
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    expect(rates(await preview(jpyClient, [jpy]))).toEqual([12000]);
    // USD time falls back to the $50 default rate, never ¥12000 as dollars.
    expect(rates(await preview(usdClient, [usd]))).toEqual([50]);
  });

  it.each(["tasks", "services", "items"])(
    "keeps a KWD rate when reading and saving %s in a USD business",
    async (resource) => {
      const path = `/api/resources/${resource}`;
      const created = await api("POST", path, { name: "Binding", rate: 25, currencyCode: "KWD" });
      const sourceId = created.json.data.sourceId;
      const detail = `${path}/${sourceId}`;
      const row = (await api("GET", detail)).json.data;
      const saved = await api("PUT", detail, row);
      const expected = { sourceId, currencyCode: "KWD", amount: "25.000" };
      expect(row).toMatchObject(expected);
      expect(saved.json.data).toMatchObject(expected);
      expect((await api("GET", path)).json.data).toContainEqual(expect.objectContaining(expected));
    },
  );

  it("bills a task rate only for time in its currency", async () => {
    t.db
      .insert(schema.tasks)
      .values({
        sourceId: "task-1",
        name: "Support",
        billable: true,
        rateAmount: "70",
        rawJson: {},
      })
      .run();
    // A project billed at the project rate with no rate falls through to the task's.
    const usd = await logTime(usdClient, { taskSourceId: "task-1" });
    expect(rates(await preview(usdClient, [usd]))).toEqual([70]);
    const jpy = await logTime(jpyClient, { taskSourceId: "task-1" });
    expect((await preview(jpyClient, [jpy])).json.ok).toBe(false);
  });

  it("lists time with no rate in the JPY Time Entry Details with the currency advice", async () => {
    const res = await api(
      "GET",
      "/api/reports/time-entry-details?start=2026-01-01&end=2026-12-31&currency=JPY",
    );
    expect(res.status).toBe(200);
    expect((res.json.footnotes as string[]).join(" ")).toContain("aren't converted");
  });
});
