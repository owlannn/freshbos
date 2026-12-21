/**
 * Shared types and helpers for the server-synced timer (#695).
 *
 * The running or paused timer is persisted per user on `time_entries` (`active_timer = 1`,
 * `is_logged = 0`, `duration = 0`) with its live state in `raw_json.timer`.
 */

/** What "Start Timer" / "Resume Timer" on a logged entry fills the timer with. */
export type TimerPreset = {
  clientSourceId?: string;
  projectSourceId?: string;
  serviceSourceId?: string;
  note?: string;
  billable?: boolean;
  applyToRetainer?: boolean;
  /** Resume this entry: the timer starts from its logged time. */
  resumeEntryId?: string;
  resumeLabel?: string;
  elapsedSec?: number;
};

/** The synced timer state persisted on the server for the signed-in member. */
export type ServerTimerState = {
  running: boolean;
  elapsedSec: number;
  startedAtMs: number | null;
  clientSourceId: string;
  projectSourceId: string;
  serviceSourceId: string;
  note: string;
  billable: boolean;
  billableByHand: boolean;
  applyToRetainer: boolean;
  resumeEntryId: string | null;
  resumeLabel: string;
  resumedAs: TimerPreset | null;
  /** Monotonic server timestamp (epoch ms) of the last save. */
  updatedAtMs: number;
};

export type TimerResponse = {
  data: ServerTimerState | null;
  serverNowMs: number;
};

/**
 * True when a `time_entries` row is a synced scratch timer row written by `/api/timer`
 * (not a logged entry and not a static imported/fixture row).
 */
export function isSyncedTimerRow(rawJson: unknown): boolean {
  if (!rawJson || typeof rawJson !== "object") return false;
  const timer = (rawJson as Record<string, unknown>).timer;
  return Boolean(
    timer && typeof timer === "object" && (timer as Record<string, unknown>).sync === true,
  );
}
