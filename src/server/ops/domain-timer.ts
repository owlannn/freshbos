/**
 * Server-synced timer ops (`GET`, `PUT`, `DELETE /api/timer`, #695).
 *
 * Each signed-in member's active timer lives in `time_entries` (`active_timer = 1`,
 * `is_logged = 0`, `duration = 0`) with its live state in `raw_json.timer`. No schema migration is
 * required, multi-business isolation is automatic (each business has its own Durable Object), and
 * MCP `start_timer` / `stop_timer` share the same rows.
 */
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { projects, timeEntries } from "../../db/schema";
import { entryLocalStart, entryStartMs } from "../../shared/time-entry-times";
import type { ServerTimerState, TimerPreset } from "../../shared/timer";
import { isSyncedTimerRow } from "../../shared/timer";
import { loadReportBusinessInfo } from "../repositories/business-info";
import { assertSavedClientExists, nextNumericSourceId } from "../repositories/resources";
import { canSeeProject } from "../services/record-scope";
import {
  assertClientRefsVisible,
  assertVisible,
  canSeeClient,
  scopeOf,
  scopeWriteBody,
} from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

const TimerPresetSchema = z.object({
  clientSourceId: z.string().max(200).optional(),
  projectSourceId: z.string().max(200).optional(),
  serviceSourceId: z.string().max(200).optional(),
  note: z.string().max(5000).optional(),
  billable: z.boolean().optional(),
  applyToRetainer: z.boolean().optional(),
  resumeEntryId: z.string().max(200).optional(),
  resumeLabel: z.string().max(200).optional(),
  elapsedSec: z
    .number()
    .min(0)
    .max(86400 * 365)
    .optional(),
});

export const SaveTimerInput = z.object({
  running: z.boolean(),
  elapsedSec: z
    .number()
    .min(0)
    .max(86400 * 365),
  startedAtMs: z.number().finite().nullable(),
  clientSourceId: z.string().max(200).default(""),
  projectSourceId: z.string().max(200).default(""),
  serviceSourceId: z.string().max(200).default(""),
  note: z.string().max(5000).default(""),
  billable: z.boolean().default(false),
  billableByHand: z.boolean().default(false),
  applyToRetainer: z.boolean().default(true),
  resumeEntryId: z.string().max(200).nullable().default(null),
  resumeLabel: z.string().max(200).default(""),
  resumedAs: TimerPresetSchema.nullable().default(null),
});

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/** True when a row's raw timer came from `/api/timer` or `start_timer` (not a static import/fixture). */
function isLiveServerTimerRow(row: typeof timeEntries.$inferSelect): boolean {
  if (!row.activeTimer || row.isLogged !== false) return false;
  if (!isRecord(row.rawJson)) return false;
  const timer = row.rawJson.timer;
  if (!isRecord(timer)) return false;
  return timer.sync === true || typeof timer.started_at === "string";
}

function userActiveTimerRows(ctx: OpContext): Array<typeof timeEntries.$inferSelect> {
  const scope = scopeOf(ctx);
  return ctx.db
    .select()
    .from(timeEntries)
    .where(and(eq(timeEntries.activeTimer, true), eq(timeEntries.isLogged, false)))
    .orderBy(desc(timeEntries.id))
    .all()
    .filter((row) => Boolean(row.identitySourceId) && scope.ownerIds.has(row.identitySourceId!))
    .filter(isLiveServerTimerRow);
}

function projectClientId(ctx: OpContext, projectSourceId: string | null): string | null {
  if (!projectSourceId) return null;
  const proj = ctx.db
    .select({ clientSourceId: projects.clientSourceId, rawJson: projects.rawJson })
    .from(projects)
    .where(eq(projects.sourceId, projectSourceId))
    .get();
  if (!proj) return null;
  if (proj.clientSourceId) return proj.clientSourceId;
  if (isRecord(proj.rawJson) && proj.rawJson.client_id) return String(proj.rawJson.client_id);
  return null;
}

function formatDayLabel(isoDay: string): string {
  const [y, m, d] = isoDay.split("-").map(Number);
  if (!y || !m || !d) return "";
  return new Date(Date.UTC(y, m - 1, d, 12, 0, 0)).toLocaleDateString("en-US", {
    timeZone: "UTC",
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

function rowToServerTimer(
  ctx: OpContext,
  row: typeof timeEntries.$inferSelect,
  serverNowMs: number,
): ServerTimerState {
  const raw = isRecord(row.rawJson) ? row.rawJson : {};
  const timer = isRecord(raw.timer) ? raw.timer : {};
  const projectSourceId = String(row.projectSourceId ?? "");
  // If the project moved to another client since the timer started, follow the project's client.
  const clientSourceId =
    projectClientId(ctx, projectSourceId || null) ?? String(row.clientSourceId ?? "");
  const serviceSourceId = String(row.serviceSourceId ?? "");
  const note = String(row.note ?? "");
  const billable = row.billable !== false;

  if (timer.sync === true) {
    const running = Boolean(timer.is_running);
    const elapsedSec = Math.max(0, Math.floor(Number(timer.elapsed_sec ?? 0) || 0));
    const startedAtMs =
      running && typeof timer.started_at_ms === "number" && Number.isFinite(timer.started_at_ms)
        ? timer.started_at_ms
        : running && typeof timer.started_at === "string"
          ? Date.parse(timer.started_at) || serverNowMs
          : null;
    const updatedAtMs =
      typeof timer.updated_at_ms === "number" && Number.isFinite(timer.updated_at_ms)
        ? timer.updated_at_ms
        : serverNowMs;
    const resumedAs = isRecord(timer.resumed_as) ? (timer.resumed_as as TimerPreset) : null;
    return {
      running,
      elapsedSec,
      startedAtMs,
      clientSourceId,
      projectSourceId,
      serviceSourceId,
      note,
      billable,
      billableByHand: Boolean(timer.billable_by_hand),
      applyToRetainer: timer.apply_to_retainer !== false,
      resumeEntryId:
        typeof timer.resume_entry_id === "string" && timer.resume_entry_id
          ? timer.resume_entry_id
          : null,
      resumeLabel: typeof timer.resume_label === "string" ? timer.resume_label : "",
      resumedAs,
      updatedAtMs,
    };
  }

  // Compatibility with MCP / API `start_timer` rows (new or resuming an existing logged entry).
  const biz = loadReportBusinessInfo(ctx.db);
  const running = timer.is_running !== false;
  const startedIso = typeof timer.started_at === "string" ? timer.started_at : row.startedAt;
  const startedAtMs = running
    ? startedIso
      ? entryStartMs(startedIso, biz.timezone) || serverNowMs
      : serverNowMs
    : null;
  const baseDuration = Math.max(0, Math.floor(Number(row.duration ?? 0) || 0));
  const isResumed = baseDuration > 0;
  const day = String(row.localStartedAt ?? row.startedAt ?? "").slice(0, 10);
  const resumeLabel = isResumed ? formatDayLabel(day) : "";
  const applyToRetainer = raw.apply_to_retainer !== false;
  const resumedAs: TimerPreset | null = isResumed
    ? {
        clientSourceId,
        projectSourceId,
        serviceSourceId,
        note,
        billable,
        applyToRetainer,
        resumeEntryId: row.sourceId,
        resumeLabel,
        elapsedSec: baseDuration,
      }
    : null;
  return {
    running,
    elapsedSec: baseDuration,
    startedAtMs,
    clientSourceId,
    projectSourceId,
    serviceSourceId,
    note,
    billable,
    billableByHand: false,
    applyToRetainer,
    resumeEntryId: isResumed ? row.sourceId : null,
    resumeLabel,
    resumedAs,
    updatedAtMs: startedAtMs ?? serverNowMs,
  };
}

function clearUserTimers(ctx: OpContext, keepScratchId?: string): void {
  const rows = userActiveTimerRows(ctx);
  for (const row of rows) {
    if (keepScratchId && row.sourceId === keepScratchId) continue;
    const isScratch = isSyncedTimerRow(row.rawJson) || !row.duration || row.duration <= 0;
    if (isScratch) {
      ctx.db.delete(timeEntries).where(eq(timeEntries.sourceId, row.sourceId)).run();
    } else {
      // Never delete a previously logged entry resumed via MCP `start_timer`: just clear its timer.
      const raw = isRecord(row.rawJson) ? { ...row.rawJson } : {};
      raw.is_logged = true;
      raw.timer = null;
      ctx.db
        .update(timeEntries)
        .set({ isLogged: true, activeTimer: false, rawJson: raw })
        .where(eq(timeEntries.sourceId, row.sourceId))
        .run();
    }
  }
}

function activeTimer(ctx: OpContext, serverNowMs: number): ServerTimerState | null {
  const rows = userActiveTimerRows(ctx);
  const active = rows.find((r) => isSyncedTimerRow(r.rawJson)) ?? rows[0];
  return active ? rowToServerTimer(ctx, active, serverNowMs) : null;
}

export const get = defineOp({
  access: "session",
  run: (ctx) => {
    const serverNowMs = Date.now();
    return { data: activeTimer(ctx, serverNowMs), serverNowMs };
  },
});

export const save = defineOp({
  access: "session",
  input: SaveTimerInput,
  run: (ctx, input) => {
    const serverNowMs = Date.now();
    const elapsedSec = Math.max(0, Math.floor(input.elapsedSec));
    if (!input.running && elapsedSec <= 0) {
      clearUserTimers(ctx);
      return { data: null, serverNowMs };
    }

    const scope = scopeOf(ctx);
    const projectSourceId = input.projectSourceId.trim();
    if (projectSourceId && !canSeeProject(scope, projectSourceId)) {
      throw new OpError(404, "Not found");
    }
    const rawClient = input.clientSourceId.trim();
    assertClientRefsVisible(
      ctx,
      { clientSourceId: rawClient || null, projectSourceId: projectSourceId || null },
      { scope },
    );
    const resolvedClient = projectClientId(ctx, projectSourceId || null) ?? rawClient;
    if (resolvedClient) {
      if (!canSeeClient(ctx, resolvedClient)) throw new OpError(404, "Not found");
      assertClientRefsVisible(ctx, { clientSourceId: resolvedClient }, { scope });
    }
    const resumeEntryId = input.resumeEntryId?.trim() || null;
    let resumedClient: string | null = null;
    if (resumeEntryId) {
      const target = ctx.db
        .select()
        .from(timeEntries)
        .where(eq(timeEntries.sourceId, resumeEntryId))
        .get();
      if (!target) throw new OpError(404, "Not found");
      assertVisible(ctx, "timeEntries", target);
      scopeWriteBody(ctx, "timeEntries", {}, target);
      resumedClient = target.clientSourceId;
    }

    const existingRows = userActiveTimerRows(ctx);
    const existingScratch = existingRows.find(
      (r) => isSyncedTimerRow(r.rawJson) || !r.duration || r.duration <= 0,
    );
    assertSavedClientExists(
      ctx.db,
      "timeEntries",
      { clientSourceId: resolvedClient },
      resumeEntryId ? resumedClient : existingScratch?.clientSourceId,
    );
    const prevUpdatedAtMs = existingRows.reduce((max, r) => {
      const raw = isRecord(r.rawJson) ? r.rawJson : {};
      const timer = isRecord(raw.timer) ? raw.timer : {};
      const ts = typeof timer.updated_at_ms === "number" ? timer.updated_at_ms : 0;
      return Math.max(max, ts);
    }, 0);
    const updatedAtMs = Math.max(serverNowMs, prevUpdatedAtMs + 1);

    // Clamp running start to now so slight clock skew ahead of the server never produces negative time.
    const startedAtMs = input.running
      ? Math.min(Math.round(input.startedAtMs ?? serverNowMs), serverNowMs)
      : null;

    const biz = loadReportBusinessInfo(ctx.db);
    const nowIso = new Date(serverNowMs).toISOString();
    const effectiveStartMs = startedAtMs ?? Math.max(0, serverNowMs - elapsedSec * 1000);
    const startedAtIso = new Date(effectiveStartMs).toISOString();
    const localStartedAt = entryLocalStart(startedAtIso, biz.timezone);
    const serviceSourceId = input.serviceSourceId.trim();

    const sourceId = existingScratch?.sourceId ?? nextNumericSourceId(ctx.db, timeEntries);
    const numId = Number(sourceId) || sourceId;
    const timerMeta = {
      id: typeof numId === "number" ? numId : 1,
      sync: true,
      is_running: input.running,
      elapsed_sec: elapsedSec,
      started_at: startedAtMs ? new Date(startedAtMs).toISOString() : null,
      started_at_ms: startedAtMs,
      billable_by_hand: input.billableByHand,
      apply_to_retainer: input.applyToRetainer,
      resume_entry_id: resumeEntryId,
      resume_label: input.resumeLabel,
      resumed_as: input.resumedAs,
      updated_at_ms: updatedAtMs,
    };
    const rawJson = {
      id: numId,
      identity_id: scope.userSourceId,
      is_logged: false,
      started_at: startedAtIso,
      created_at: existingScratch?.createdAt ?? nowIso,
      local_started_at: localStartedAt,
      local_timezone: biz.timezone,
      client_id: resolvedClient ? Number(resolvedClient) || resolvedClient : null,
      project_id: projectSourceId ? Number(projectSourceId) || projectSourceId : null,
      service_id: serviceSourceId ? Number(serviceSourceId) || serviceSourceId : null,
      note: input.note,
      active: true,
      billable: input.billable,
      billed: false,
      internal: false,
      duration: 0,
      ...(input.applyToRetainer === false ? { apply_to_retainer: false } : {}),
      timer: timerMeta,
    };

    // Keep at most one active timer per user (restoring any older MCP-resumed entry first).
    clearUserTimers(ctx, existingScratch?.sourceId);

    if (existingScratch) {
      ctx.db
        .update(timeEntries)
        .set({
          identitySourceId: scope.userSourceId,
          clientSourceId: resolvedClient || null,
          projectSourceId: projectSourceId || null,
          serviceSourceId: serviceSourceId || null,
          startedAt: startedAtIso,
          localStartedAt,
          duration: 0,
          note: input.note,
          billable: input.billable,
          billed: false,
          isLogged: false,
          activeTimer: true,
          rawJson,
        })
        .where(eq(timeEntries.sourceId, existingScratch.sourceId))
        .run();
    } else {
      ctx.db
        .insert(timeEntries)
        .values({
          sourceId,
          businessSourceId: biz.businessSourceId,
          identitySourceId: scope.userSourceId,
          clientSourceId: resolvedClient || null,
          projectSourceId: projectSourceId || null,
          serviceSourceId: serviceSourceId || null,
          startedAt: startedAtIso,
          localStartedAt,
          createdAt: nowIso,
          duration: 0,
          note: input.note,
          billable: input.billable,
          billed: false,
          isLogged: false,
          activeTimer: true,
          rawJson,
        })
        .run();
    }

    const saved: ServerTimerState = {
      running: input.running,
      elapsedSec,
      startedAtMs,
      clientSourceId: resolvedClient,
      projectSourceId,
      serviceSourceId,
      note: input.note,
      billable: input.billable,
      billableByHand: input.billableByHand,
      applyToRetainer: input.applyToRetainer,
      resumeEntryId,
      resumeLabel: input.resumeLabel,
      resumedAs: input.resumedAs,
      updatedAtMs,
    };
    return { data: saved, serverNowMs };
  },
});

/** With `updatedAtMs`, only that very timer: a clear sent again mustn't take one started since. */
export const ClearTimerInput = z.object({ updatedAtMs: z.number().optional() });

export const clear = defineOp({
  access: "session",
  input: ClearTimerInput,
  run: (ctx, { updatedAtMs }) => {
    const serverNowMs = Date.now();
    if (updatedAtMs === undefined || activeTimer(ctx, serverNowMs)?.updatedAtMs === updatedAtMs)
      clearUserTimers(ctx);
    return { ok: true, data: null, serverNowMs };
  },
});
