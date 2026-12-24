import { APP_NAME } from "../../shared/app-info";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Cloudflare's free daily limit stopped the database (src/server/backups/recovery.ts, #1178).
 * Nothing to repair: says when the limit resets (00:00 UTC), in the reader's own time.
 */
export function DailyLimitNotice({ onRetry }: { onRetry: () => void }) {
  const resets = new Date(Math.ceil(Date.now() / DAY_MS) * DAY_MS);
  const day = resets.toLocaleDateString(undefined, { weekday: "long" });
  const time = resets.toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
  return (
    <>
      <h1 className="auth-title">Cloudflare's daily limit is reached</h1>
      <p className="muted">
        Cloudflare's free plan allows a set amount of database use a day, and today's is used up. A
        large import can do this.
      </p>
      <p className="muted">
        {APP_NAME} works again after {time} on {day}, when the limit resets, or sooner if you move
        to the Workers Paid plan.
      </p>
      <button type="button" className="btn primary" onClick={onRetry}>
        Try again
      </button>
    </>
  );
}
