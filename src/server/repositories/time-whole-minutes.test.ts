/**
 * Time is saved in whole minutes, so the entries on screen add up to their totals and to the invoice.
 * Seconds an entry already has (an import, or time logged before this rule) stay until its time changes.
 */
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { generateRetainerInvoice, invoiceRetainerExcess } from "../recurring/retainers";
import { writeSettingsSection } from "../settings-store";
import { createTestApp } from "../test-utils";
import {
  createTypedResource,
  executeResourceAction,
  getResource,
  updateTypedResource,
} from "./resources";
import { copyPreviousWeek } from "./time-copy";

const any = (v: unknown) => v as Record<string, any>;
let t: ReturnType<typeof createTestApp>;
beforeEach(() => {
  t = createTestApp();
  t.db
    .insert(schema.businessSettings)
    .values({
      businessSourceId: "b1",
      companyName: "Acme Inc.",
      baseCurrency: "USD",
      rawJson: { defaultHourlyRate: 100 },
    })
    .run();
});
afterEach(() => t.close());

const log = (body: Record<string, unknown>) =>
  any(createTypedResource(t.db, "timeEntries", { startedAt: "2027-01-12T12:00:00", ...body }));
const edit = (id: string, body: Record<string, unknown>) =>
  any(updateTypedResource(t.db, "timeEntries", id, body));
const saved = (id: string) => any(getResource(t.db, "timeEntries", id));
const act = async (id: string, name: string, body: Record<string, unknown> = {}) =>
  any(await executeResourceAction(t.db, "timeEntries", id, name, body));
/** An entry with seconds, as an import or an older version stored it. */
const older = (duration: number, body: Record<string, unknown> = {}) => {
  const e = log({ duration: 3600, ...body });
  t.db
    .update(schema.timeEntries)
    .set({ duration, rawJson: { ...e.rawJson, duration } })
    .where(eq(schema.timeEntries.sourceId, e.sourceId))
    .run();
  return saved(e.sourceId);
};

describe("logging time", () => {
  it.each([
    [2808, 2820], // 0.78 h
    [1180, 1200],
    [1170, 1200], // half a minute rounds up
    [1169, 1140],
    [4, 60], // never below a minute
    [1, 60],
    [2820, 2820],
  ])("%i s is saved as %i s", (seconds, minutes) => {
    const e = log({ duration: seconds });
    expect(e.duration).toBe(minutes);
    expect(e.rawJson.duration).toBe(minutes);
  });

  it("hours are saved in whole minutes too", () => {
    expect(log({ hours: 0.78 }).duration).toBe(2820);
  });

  it("no time stays no time", () => {
    expect(log({ duration: 0 }).duration).toBe(0);
  });

  it("0.78 h bills as 47 minutes", async () => {
    const client = any(createTypedResource(t.db, "clients", { organization: "Acme Inc." }));
    log({ duration: 2808, clientSourceId: client.sourceId });
    const invoice = await act("all", "generate_invoice", { clientSourceId: client.sourceId });
    expect(invoice.data.amount).toBe("78.33");
  });

  it("Round billable time rounds the saved minutes up", async () => {
    writeSettingsSection(t.db, "time-tracking", { roundTo: "15" });
    const client = any(createTypedResource(t.db, "clients", { organization: "Acme Inc." }));
    log({ duration: 3610, clientSourceId: client.sourceId }); // 1:00:10 is an hour, not 1:15
    log({ duration: 3670, clientSourceId: client.sourceId }); // 1:01:10 is 1:01, so 1:15
    const invoice = await act("all", "generate_invoice", { clientSourceId: client.sourceId });
    expect(invoice.data.amount).toBe("225.00");
  });

  it("copying a week logs whole minutes, and leaves the week it copies alone", () => {
    const e = older(2808, { identitySourceId: "u1", startedAt: "2027-01-05T12:00:00" });
    const result = any(
      copyPreviousWeek(t.db, {
        weekStart: "2027-01-10",
        ownerIds: new Set(["u1"]),
        identitySourceId: "u1",
      }),
    );
    expect(result.data.map((c: { duration: number }) => c.duration)).toEqual([2820]);
    expect(saved(e.sourceId).duration).toBe(2808);
  });
});

describe("editing time", () => {
  it("a changed time is saved in whole minutes", () => {
    expect(edit(older(2808).sourceId, { duration: 1188 }).duration).toBe(1200);
  });

  it("seconds already stored stay when the edit leaves the time out or sends it unchanged", () => {
    const { sourceId } = older(2808);
    expect(edit(sourceId, { note: "Calls" }).duration).toBe(2808);
    const e = edit(sourceId, { note: "Calls with Jane", duration: 2808 });
    expect(e).toMatchObject({ note: "Calls with Jane", duration: 2808 });
    expect(e.rawJson.duration).toBe(2808);
  });

  it("billed time keeps its seconds when its note changes", async () => {
    const client = any(createTypedResource(t.db, "clients", { organization: "Acme Inc." }));
    const { sourceId } = older(2808, { clientSourceId: client.sourceId });
    const invoice = await act("all", "generate_invoice", { clientSourceId: client.sourceId });
    expect(invoice.data.amount).toBe("78.00");
    expect(edit(sourceId, { note: "Calls", duration: 2808 })).toMatchObject({
      note: "Calls",
      duration: 2808,
      invoiceSourceId: invoice.data.sourceId,
    });
    expect(() => edit(sourceId, { duration: 2820 })).toThrow(/duration can't change/);
  });

  it("time in an invoiced retainer period keeps its seconds when its note changes", async () => {
    const client = any(createTypedResource(t.db, "clients", { organization: "Acme Inc." }));
    const retainer = any(
      createTypedResource(t.db, "retainers", {
        clientSourceId: client.sourceId,
        title: "Monthly support",
        amount: 500,
        monthlyHours: 1,
        excessRate: 100,
        startDate: "2027-01-01",
        frequency: "Monthly",
      }),
    );
    await generateRetainerInvoice(t, retainer.sourceId, {}, "2027-01-01");
    const { sourceId, retainerId } = older(6408, { clientSourceId: client.sourceId });
    expect(retainerId).toBe(retainer.sourceId);
    const excess = invoiceRetainerExcess(
      t.db,
      retainer.sourceId,
      { periodStart: "2027-01-01" },
      "2027-02-02",
    );
    expect(any(excess.data).amount).toBe("78.00");
    expect(edit(sourceId, { note: "Calls", duration: 6408 })).toMatchObject({
      note: "Calls",
      duration: 6408,
    });
    expect(() => edit(sourceId, { duration: 6420 })).toThrow(/duration can't change/);
  });
});

describe("timers", () => {
  it("a stopped timer logs whole minutes", async () => {
    const started = await act("new", "start_timer");
    expect(started.data.duration).toBe(0);
    const stopped = await act(started.data.sourceId, "stop_timer", { duration: 89 });
    expect(stopped.data.duration).toBe(60);
    expect(stopped.data.rawJson.duration).toBe(60);
  });

  it("a timer on an entry with seconds saves the new total in whole minutes", async () => {
    const { sourceId } = older(2808);
    expect((await act(sourceId, "start_timer")).data.duration).toBe(2808);
    const stopped = await act(sourceId, "stop_timer", { duration: 120 });
    expect(stopped.data.duration).toBe(2940);
  });
});
