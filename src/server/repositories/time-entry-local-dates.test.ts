/**
 * An entry's day is its local_started_at, the start in the business timezone. Time sent as a UTC
 * instant in the evening (Eastern), when UTC is already tomorrow, stays on today.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp } from "../test-utils";
import { runReport } from "./reports";
import {
  createTypedResource,
  executeResourceAction,
  listResources,
  updateTypedResource,
} from "./resources";
import { copyPreviousWeek } from "./time-copy";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  vi.useRealTimers();
  t?.close();
  t = undefined;
});

function setup(timezone = "America/New_York") {
  t?.close();
  t = createTestApp();
  t.db
    .insert(schema.businessSettings)
    .values({
      businessSourceId: "b1",
      companyName: "Acme Inc.",
      baseCurrency: "USD",
      rawJson: { timezone, defaultHourlyRate: 100 },
    })
    .run();
  return t.db;
}
type Db = ReturnType<typeof setup>;
const any = (v: unknown) => v as Record<string, any>;
const at = (iso: string) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(iso));
};
const action = async (db: Db, id: string, name: string, body: Record<string, unknown> = {}) =>
  any(await executeResourceAction(db, "timeEntries", id, name, body));
// An imported FreshBooks entry: a UTC start and its local start.
const imported = (db: Db, sourceId: string, startedAt: string, localStartedAt: string) =>
  db
    .insert(schema.timeEntries)
    .values({
      sourceId,
      identitySourceId: "u1",
      duration: 3600,
      billable: true,
      billed: false,
      isLogged: true,
      activeTimer: false,
      startedAt,
      localStartedAt,
      rawJson: { started_at: startedAt, local_started_at: localStartedAt, duration: 3600 },
    })
    .run();
const listed = (db: Db, day: string, opts: Record<string, unknown> = {}) =>
  (listResources(db, "timeEntries", undefined, { from: day, to: day, ...opts }) as any[]).map(
    (r) => [r.sourceId, r.issueDate],
  );

describe("time entries in the evening, Eastern", () => {
  it("a UTC start, or none, is stored on the business's local day", () => {
    const db = setup();
    // 8:30 PM on Dec 20 in New York is 01:30 on Dec 21 in UTC.
    const sent = any(
      createTypedResource(db, "timeEntries", { duration: 3600, startedAt: "2026-12-21T01:30:00Z" }),
    );
    expect(sent.startedAt).toBe("2026-12-21T01:30:00Z");
    expect(sent.localStartedAt).toBe("2026-12-20T20:30:00");
    expect(sent.rawJson.local_started_at).toBe("2026-12-20T20:30:00");

    at("2026-12-21T01:30:00Z");
    const now = any(createTypedResource(db, "timeEntries", { duration: 1800 }));
    expect(now.localStartedAt).toBe("2026-12-20T20:30:00");
    expect(listed(db, "2026-12-20").map(([, day]) => day)).toEqual(["2026-12-20", "2026-12-20"]);
  });

  it("start_timer on an earlier entry keeps it on its day, and stop_timer adds the time since", async () => {
    const db = setup();
    const e = any(
      createTypedResource(db, "timeEntries", { duration: 1800, startedAt: "2026-12-18T10:00:00" }),
    );
    at("2026-12-21T01:30:00Z");
    const started = await action(db, e.sourceId, "start_timer");
    expect(started.data.activeTimer).toBe(true);
    expect(started.data.startedAt).toBe("2026-12-18T10:00:00");
    expect(started.data.localStartedAt).toBe("2026-12-18T10:00:00");

    at("2026-12-21T02:00:00Z");
    const stopped = await action(db, e.sourceId, "stop_timer");
    expect(stopped.data.duration).toBe(1800 + 1800);
    expect(listed(db, "2026-12-18")).toEqual([[e.sourceId, "2026-12-18"]]);
  });

  it("stop_timer reads a local start in the business timezone", async () => {
    at("2026-12-20T23:35:00Z");
    const db = setup();
    // Started at 6:30 PM in New York, five minutes ago.
    const e = any(
      createTypedResource(db, "timeEntries", {
        duration: 0,
        isLogged: false,
        activeTimer: true,
        startedAt: "2026-12-20T18:30:00",
      }),
    );
    const stopped = await action(db, e.sourceId, "stop_timer");
    expect(stopped.data.duration).toBe(300);
  });

  it("Copy Previous Week keeps evening time on the same local day, across a clock change", () => {
    const db = setup();
    // Sunday Mar 1, 8:30 PM EST, and Saturday Mar 7, 11:30 PM EST. Clocks go forward on Mar 8.
    imported(db, "9001", "2026-03-02T01:30:00Z", "2026-03-01T20:30:00");
    imported(db, "9002", "2026-03-08T04:30:00Z", "2026-03-07T23:30:00");
    const res = copyPreviousWeek(db, {
      weekStart: "2026-03-08",
      ownerIds: new Set(["u1"]),
      identitySourceId: "u1",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.map((r) => any(r).localStartedAt)).toEqual([
      "2026-03-08T20:30:00",
      "2026-03-14T23:30:00",
    ]);
  });

  it("the list's date filter and issueDate use the local day, paged or not", () => {
    const db = setup();
    imported(db, "9003", "2026-12-21T01:30:00Z", "2026-12-20T20:30:00");
    expect(listed(db, "2026-12-20")).toEqual([["9003", "2026-12-20"]]);
    expect(listed(db, "2026-12-20", { limit: 50 })).toEqual([["9003", "2026-12-20"]]);
    expect(listed(db, "2026-12-21")).toEqual([]);
    expect(listed(db, "2026-12-21", { limit: 50 })).toEqual([]);
  });

  it("changing the date moves the UTC start with the local one", () => {
    const db = setup();
    imported(db, "9004", "2026-12-21T01:30:00Z", "2026-12-20T20:30:00");
    const same = any(updateTypedResource(db, "timeEntries", "9004", { date: "2026-12-20" }));
    expect(same.localStartedAt).toBe("2026-12-20T20:30:00");
    expect(Date.parse(same.startedAt)).toBe(Date.parse("2026-12-21T01:30:00Z"));

    const moved = any(updateTypedResource(db, "timeEntries", "9004", { date: "2026-12-19" }));
    expect(moved.localStartedAt).toBe("2026-12-19T20:30:00");
    expect(Date.parse(moved.startedAt)).toBe(Date.parse("2026-12-20T01:30:00Z"));
    expect(moved.rawJson.started_at).toBe(moved.startedAt);

    const stamped = any(
      updateTypedResource(db, "timeEntries", "9004", { startedAt: "2026-12-21T02:00:00Z" }),
    );
    expect(stamped.localStartedAt).toBe("2026-12-20T21:00:00");
  });

  it("changing the date of an entry the old code saved a day off puts it right", () => {
    // The old code cut the Z: 8:30 PM on Dec 20 in New York was saved as 01:30 on Dec 21.
    const db = setup();
    imported(db, "9005", "2026-12-21T01:30:00Z", "2026-12-21T01:30:00");
    const evening = any(updateTypedResource(db, "timeEntries", "9005", { date: "2026-12-20" }));
    expect(evening.localStartedAt).toBe("2026-12-20T20:30:00");
    expect(evening.startedAt).toBe("2026-12-21T01:30:00Z");
    expect(listed(db, "2026-12-20")).toEqual([["9005", "2026-12-20"]]);

    // 3:30 PM was on the right day at the wrong time (20:30): moving it keeps 3:30 PM.
    imported(db, "9006", "2026-12-18T20:30:00Z", "2026-12-18T20:30:00");
    const afternoon = any(updateTypedResource(db, "timeEntries", "9006", { date: "2026-12-17" }));
    expect(afternoon.localStartedAt).toBe("2026-12-17T15:30:00");
    expect(afternoon.startedAt).toBe("2026-12-17T20:30:00Z");

    // Ahead of UTC it was a day early: 8 AM on Dec 21 in Tokyo was saved as 23:00 on Dec 20.
    const tokyo = setup("Asia/Tokyo");
    imported(tokyo, "9007", "2026-12-20T23:00:00Z", "2026-12-20T23:00:00");
    const morning = any(updateTypedResource(tokyo, "timeEntries", "9007", { date: "2026-12-21" }));
    expect(morning.localStartedAt).toBe("2026-12-21T08:00:00");
    expect(morning.startedAt).toBe("2026-12-20T23:00:00Z");
  });

  it("handles 11:30 PM, just after midnight, and a business ahead of UTC across reports", async () => {
    const db = setup("Asia/Tokyo");
    const c = any(createTypedResource(db, "clients", { organization: "Acme Inc." }));
    const p = any(
      createTypedResource(db, "projects", { title: "Site", clientSourceId: c.sourceId }),
    );
    // 23:30 JST on Dec 20 (14:30Z) and 00:15 JST on Dec 21 (15:15Z).
    const late = any(
      createTypedResource(db, "timeEntries", {
        clientSourceId: c.sourceId,
        projectSourceId: p.sourceId,
        duration: 3600,
        startedAt: "2026-12-20T14:30:00Z",
      }),
    );
    const early = any(
      createTypedResource(db, "timeEntries", {
        clientSourceId: c.sourceId,
        projectSourceId: p.sourceId,
        duration: 1800,
        startedAt: "2026-12-20T15:15:00Z",
      }),
    );
    expect(late.localStartedAt).toBe("2026-12-20T23:30:00");
    expect(early.localStartedAt).toBe("2026-12-21T00:15:00");
    expect(listed(db, "2026-12-20")).toEqual([[late.sourceId, "2026-12-20"]]);
    expect(listed(db, "2026-12-21")).toEqual([[early.sourceId, "2026-12-21"]]);

    const dec20Report = runReport(db, "time-entry-details", {
      start: "2026-12-20",
      end: "2026-12-20",
    });
    expect(dec20Report.rows.filter((r) => r.kind === "line").map((r) => r.label)).toEqual([
      "2026-12-20",
    ]);
    const dec20Prof = runReport(db, "project-profitability", {
      start: "2026-12-20",
      end: "2026-12-20",
    });
    expect(dec20Prof.rows.filter((r) => r.kind === "line")).toHaveLength(1);
    const preview = await action(db, "all", "generate_invoice", {
      clientSourceId: c.sourceId,
      rate: 100,
      dateFrom: "2026-12-20",
      dateTo: "2026-12-20",
      preview: true,
    });
    expect(preview.ok).toBe(true);
    expect(preview.preview.entriesCount).toBe(1);

    // Date-only edit across November fall-back in New York keeps the wall clock time.
    const nyDb = setup("America/New_York");
    const fall = any(
      createTypedResource(nyDb, "timeEntries", {
        duration: 3600,
        startedAt: "2026-11-01T00:30:00Z",
      }),
    );
    expect(fall.localStartedAt).toBe("2026-10-31T20:30:00");
    const moved = any(
      updateTypedResource(nyDb, "timeEntries", fall.sourceId, { date: "2026-11-01" }),
    );
    expect(moved.localStartedAt).toBe("2026-11-01T20:30:00");
    expect(Date.parse(moved.startedAt)).toBe(Date.parse("2026-11-02T01:30:00Z"));
  });

  it("saving old-code entries unchanged keeps them untouched and avoids false 409s", () => {
    const db = setup("America/New_York");
    const inv = any(createTypedResource(db, "invoices", { status: "sent", lines: [] }));
    db.insert(schema.retainers)
      .values({
        sourceId: "r1",
        clientSourceId: "c1",
        title: "Retainer",
        status: "active",
        startDate: "2026-12-01",
        hoursBudget: "10",
        rawJson: {},
      })
      .run();
    db.insert(schema.retainerPeriods)
      .values({
        retainerSourceId: "r1",
        periodStart: "2026-12-01",
        periodEnd: "2027-01-01",
        excessInvoiceSourceId: inv.sourceId,
        createdAt: "2026-12-01T00:00:00Z",
      })
      .run();

    // Old code stripped Z from 3:30 PM EST (20:30Z -> local 20:30) and 8:30 PM EST (Dec 21 01:30Z -> local Dec 21 01:30).
    const insertOld = (
      sourceId: string,
      startedAt: string,
      localStartedAt: string | null,
      extra: Partial<typeof schema.timeEntries.$inferInsert> = {},
    ) =>
      db
        .insert(schema.timeEntries)
        .values({
          sourceId,
          identitySourceId: "u1",
          duration: 3600,
          billable: true,
          billed: false,
          isLogged: true,
          activeTimer: false,
          startedAt,
          localStartedAt,
          rawJson: {
            started_at: startedAt,
            ...(localStartedAt === null ? {} : { local_started_at: localStartedAt }),
            duration: 3600,
          },
          ...extra,
        })
        .run();

    // Invoiced afternoon entry (3:30 PM EST saved with stripped-Z local 20:30).
    insertOld("9101", "2026-12-20T20:30:00Z", "2026-12-20T20:30:00", {
      billed: true,
      invoiceSourceId: inv.sourceId,
    });
    const sameAfternoon = any(
      updateTypedResource(db, "timeEntries", "9101", { date: "2026-12-20", note: "typo" }),
    );
    expect(sameAfternoon.startedAt).toBe("2026-12-20T20:30:00Z");
    expect(sameAfternoon.localStartedAt).toBe("2026-12-20T20:30:00");
    expect(sameAfternoon.note).toBe("typo");

    // Retainer-locked evening entry echoed back with its stored startedAt.
    insertOld("9102", "2026-12-21T01:30:00Z", "2026-12-21T01:30:00", {
      billed: true,
      retainerId: "r1",
    });
    const sameRetainer = any(
      updateTypedResource(db, "timeEntries", "9102", {
        startedAt: "2026-12-21T01:30:00Z",
        note: "kept",
      }),
    );
    expect(sameRetainer.startedAt).toBe("2026-12-21T01:30:00Z");
    expect(sameRetainer.localStartedAt).toBe("2026-12-21T01:30:00");
    expect(sameRetainer.note).toBe("kept");

    // Entry with null localStartedAt saved with only a note change stays null and doesn't shift day.
    insertOld("9103", "2026-12-21T01:30:00Z", null, {
      billed: true,
      invoiceSourceId: inv.sourceId,
    });
    const sameNull = any(updateTypedResource(db, "timeEntries", "9103", { note: "still null" }));
    expect(sameNull.localStartedAt).toBeNull();
    expect(sameNull.startedAt).toBe("2026-12-21T01:30:00Z");

    // New-code billed evening entry echoed back with its stored localStartedAt.
    insertOld("9105", "2026-12-21T01:30:00Z", "2026-12-20T20:30:00", {
      billed: true,
      invoiceSourceId: inv.sourceId,
    });
    const sameLocal = any(
      updateTypedResource(db, "timeEntries", "9105", {
        localStartedAt: "2026-12-20T20:30:00",
        note: "local kept",
      }),
    );
    expect(sameLocal.startedAt).toBe("2026-12-21T01:30:00Z");
    expect(sameLocal.localStartedAt).toBe("2026-12-20T20:30:00");
    expect(sameLocal.note).toBe("local kept");

    // Business ahead of UTC (Tokyo): 9:30 AM JST (00:30Z -> old stripped-Z local 00:30).
    const tokyoDb = setup("Asia/Tokyo");
    const tInv = any(createTypedResource(tokyoDb, "invoices", { status: "sent", lines: [] }));
    tokyoDb
      .insert(schema.timeEntries)
      .values({
        sourceId: "9104",
        identitySourceId: "u1",
        duration: 3600,
        billable: true,
        billed: true,
        invoiceSourceId: tInv.sourceId,
        isLogged: true,
        activeTimer: false,
        startedAt: "2026-12-20T00:30:00Z",
        localStartedAt: "2026-12-20T00:30:00",
        rawJson: { started_at: "2026-12-20T00:30:00Z", local_started_at: "2026-12-20T00:30:00" },
      })
      .run();
    const sameTokyo = any(
      updateTypedResource(tokyoDb, "timeEntries", "9104", { date: "2026-12-20", note: "ok" }),
    );
    expect(sameTokyo.startedAt).toBe("2026-12-20T00:30:00Z");
    expect(sameTokyo.localStartedAt).toBe("2026-12-20T00:30:00");
  });

  it("stops old-style running timers accurately", async () => {
    const db = setup("America/New_York");
    // Timer started by the old code: no raw.timer.started_at, startedAt set to nowIso.
    db.insert(schema.timeEntries)
      .values({
        sourceId: "9201",
        identitySourceId: "u1",
        duration: 600,
        billable: true,
        billed: false,
        isLogged: false,
        activeTimer: true,
        startedAt: "2026-12-21T01:30:00.000Z",
        localStartedAt: "2026-12-10T10:00:00",
        rawJson: {
          started_at: "2026-12-21T01:30:00.000Z",
          local_started_at: "2026-12-10T10:00:00",
          duration: 600,
          is_logged: false,
          timer: { id: 9201, is_running: true },
        },
      })
      .run();
    at("2026-12-21T01:35:00.000Z");
    const stopped = await action(db, "9201", "stop_timer");
    expect(stopped.data.duration).toBe(900);
    expect(stopped.data.localStartedAt).toBe("2026-12-10T10:00:00");
  });

  it("Copy Previous Week finds old timer rows and converts missing localStartedAt across DST and Tokyo", () => {
    // Old start_timer jumped startedAt well past weekEnd while localStartedAt stayed on Dec 10.
    const oldDb = setup("America/New_York");
    oldDb
      .insert(schema.timeEntries)
      .values({
        sourceId: "9202",
        identitySourceId: "u1",
        duration: 1800,
        billable: true,
        billed: false,
        isLogged: true,
        activeTimer: false,
        startedAt: "2026-12-22T01:30:00.000Z",
        localStartedAt: "2026-12-10T10:00:00",
        rawJson: {
          started_at: "2026-12-22T01:30:00.000Z",
          local_started_at: "2026-12-10T10:00:00",
          duration: 1800,
        },
      })
      .run();
    const copiedOld = copyPreviousWeek(oldDb, {
      weekStart: "2026-12-14",
      ownerIds: new Set(["u1"]),
      identitySourceId: "u1",
    });
    expect(copiedOld.ok).toBe(true);
    if (copiedOld.ok) {
      expect(copiedOld.data.map((r) => any(r).localStartedAt)).toEqual(["2026-12-17T10:00:00"]);
    }

    // Missing localStartedAt across spring-forward stays on Saturday Mar 14 23:30, not Sunday Mar 15 00:30.
    const dstDb = setup("America/New_York");
    dstDb
      .insert(schema.timeEntries)
      .values({
        sourceId: "9203",
        identitySourceId: "u1",
        duration: 3600,
        billable: true,
        billed: false,
        isLogged: true,
        activeTimer: false,
        startedAt: "2026-03-08T04:30:00Z",
        localStartedAt: null,
        rawJson: { started_at: "2026-03-08T04:30:00Z", duration: 3600 },
      })
      .run();
    const copiedDst = copyPreviousWeek(dstDb, {
      weekStart: "2026-03-08",
      ownerIds: new Set(["u1"]),
      identitySourceId: "u1",
    });
    expect(copiedDst.ok).toBe(true);
    if (copiedDst.ok) {
      expect(copiedDst.data.map((r) => any(r).localStartedAt)).toEqual(["2026-03-14T23:30:00"]);
    }

    // Tokyo missing localStartedAt: 2026-12-20T15:30:00Z is Monday Dec 21 00:30 JST.
    const tokyoDb = setup("Asia/Tokyo");
    tokyoDb
      .insert(schema.timeEntries)
      .values({
        sourceId: "9204",
        identitySourceId: "u1",
        duration: 3600,
        billable: true,
        billed: false,
        isLogged: true,
        activeTimer: false,
        startedAt: "2026-12-20T15:30:00Z",
        localStartedAt: null,
        rawJson: { started_at: "2026-12-20T15:30:00Z", duration: 3600 },
      })
      .run();
    const copiedTokyo = copyPreviousWeek(tokyoDb, {
      weekStart: "2026-12-28",
      ownerIds: new Set(["u1"]),
      identitySourceId: "u1",
    });
    expect(copiedTokyo.ok).toBe(true);
    if (copiedTokyo.ok) {
      expect(copiedTokyo.data.map((r) => any(r).localStartedAt)).toEqual(["2026-12-28T00:30:00"]);
    }
  });
});
