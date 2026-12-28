// The timer is shared by every tab (and the pop-out) through one localStorage entry (#275). Each
// write carries a revision and the id of the tab that wrote it, so a tab can tell a newer copy
// from an older one that lands late, and never writes back a copy it only received (#1245).

/**
 * Who wrote a stored timer, and its revision (a Lamport clock shared by the tabs). `sync` marks a
 * write that only records how the timer stands on the server, not a change to the timer (#1446).
 */
export type TimerStamp = { rev: number; tabId: string; sync?: true };

/** A random id for this tab, so two tabs' writes with the same revision still have an order. */
export function newTabId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // Not a secure context: fall back below.
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** The stamp of a stored timer, or null when it has none (an older build, a test seed, removed). */
export function readTimerStamp(raw: string | null): TimerStamp | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { rev?: unknown; tabId?: unknown };
    if (typeof parsed.rev !== "number" || !Number.isFinite(parsed.rev)) return null;
    if (typeof parsed.tabId !== "string" || !parsed.tabId) return null;
    const sync = (parsed as { sync?: unknown }).sync === true;
    return { rev: parsed.rev, tabId: parsed.tabId, ...(sync ? { sync } : {}) };
  } catch {
    return null;
  }
}

/**
 * Whether a copy another tab wrote should replace this tab's timer. A copy without a stamp always
 * does (it didn't come from a tab of this build). Otherwise the higher revision wins. In a tie
 * between two tabs that wrote at the same moment, a change to the timer beats a note that a save or
 * clear reached the server: that note mustn't stop a timer another tab just started (#1446). The
 * tab id breaks any other tie.
 */
export function acceptsIncoming(incoming: TimerStamp | null, local: TimerStamp): boolean {
  if (!incoming) return true;
  if (incoming.rev !== local.rev) return incoming.rev > local.rev;
  if (Boolean(incoming.sync) !== Boolean(local.sync)) return !incoming.sync;
  return incoming.tabId > local.tabId;
}

/** The stored form of a timer: its fields plus the stamp of this write. */
export function stampTimer<T extends object>(state: T, stamp: TimerStamp): string {
  const { rev, tabId, sync } = stamp;
  return JSON.stringify({ ...state, rev, tabId, ...(sync ? { sync } : {}) });
}
