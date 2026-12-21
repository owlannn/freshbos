/**
 * Security emails for self-hosted installs. Once a day the Durable Object alarm
 * (src/server/runtime/database-do.ts) checks `security-releases.json` on the project's main branch
 * (falling back to GitHub's advisories API only when that file can't be read or omits `advisories`,
 * #955), and shares the fetched result across businesses via the install's directory:
 * - shipped security advisories whose fixed version is newer than the running version are
 *   `security.advisory_published`, told once per advisory;
 * - coming security releases announced a couple of days ahead (SECURITY.md) are
 *   `security.release_announced`, told once per version and time (a release moved to another time
 *   is told again).
 *
 * Each is claimed in `notification_alerts` before it is recorded, as the document alerts are
 * (./document-alerts.ts), and the event emails the owners and admins (./notification-emails.ts).
 * Only the app name leaves the Worker. UPDATE_CHECK=off turns it off, with the banner.
 */
import type { DatabaseClient, SqliteDatabase } from "../../db/client";
import { APP_NAME, REPO_URL } from "../../shared/app-info";
import { APP_VERSION, compareVersions } from "../../shared/version";
import { updateChecksOff, updateLinks } from "../ops/system";
import { listTeamMembers } from "../services/auth-service";
import { getMeta, setMeta } from "../services/auth-store";
import { isEmailConfigured } from "../services/email-service";
import { hasPushSubscriptions } from "./push";
import { claimNotificationAlert } from "./preferences";

type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;
type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Shared per-install cache (backed by FreshbosDirectoryDO's app_meta in production). */
export type SecurityFeedCache = {
  get: () => Promise<string | null>;
  set: (value: string) => Promise<void>;
};

type ParsedAdvisory = { ghsaId: string; severity: string | null; fixedVersion: string };
type ParsedAnnouncement = { version: string; releaseAt: string; severity: string | null };
type SecurityFeed = { advisories: ParsedAdvisory[]; announcements: ParsedAnnouncement[] };
type CachedSecurityFeed = SecurityFeed & { fetchedAt: number };

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MAX_CLOCK_SKEW_MS = 60 * 1000;
/** When to check GitHub next (app_meta, epoch ms). */
const NEXT_CHECK_KEY = "security_alerts_next_at";
const GHSA_ID = /^GHSA(-[a-z0-9]{4}){3}$/i;
const RELEASE_VERSION = /^v?(\d+\.\d+\.\d+)$/i;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i;
const PATCHED_VERSION = /(?:^|[^a-z0-9.])v?(\d+\.\d+\.\d+)(?![\d.])/gi;
const SEVERITIES = new Set(["low", "medium", "high", "critical"]);

const repo = () => new URL(REPO_URL).pathname.replaceAll(/^\/|\/$/g, "");
const normalizeGhsaId = (id: string) => `GHSA-${id.slice(5).toLowerCase()}`;

/** GitHub's JSON, or undefined when it can't be read. With `allow404`, 404 is null (no file). */
async function getJson(fetchImpl: Fetch, url: string, allow404 = false): Promise<unknown> {
  try {
    const res = await fetchImpl(url, {
      // Only the app name: no install, business or user details leave the Worker.
      headers: { Accept: "application/vnd.github+json", "User-Agent": APP_NAME },
      signal: AbortSignal.timeout(5000),
    });
    if (allow404 && res.status === 404) return null;
    return res.ok ? await res.json() : undefined;
  } catch {
    return undefined;
  }
}

const severityOf = (v: unknown) => {
  const s = String(v ?? "")
    .trim()
    .toLowerCase();
  return SEVERITIES.has(s) ? s : null;
};

/** The `advisories` array from `security-releases.json`, or null when missing / not an array. */
function manifestAdvisories(notice: unknown): unknown[] | null {
  if (!notice || typeof notice !== "object" || Array.isArray(notice)) return null;
  const list = (notice as { advisories?: unknown }).advisories;
  return Array.isArray(list) ? list : null;
}

/** Valid advisories listed in `security-releases.json`: id, severity, fixed version. */
function parseManifestAdvisories(list: unknown[]): ParsedAdvisory[] {
  return list.flatMap((a) => {
    if (!a || typeof a !== "object") return [];
    const rec = a as {
      ghsaId?: unknown;
      id?: unknown;
      severity?: unknown;
      fixedVersion?: unknown;
      patchedVersion?: unknown;
    };
    const id = String(rec.ghsaId ?? rec.id ?? "").trim();
    if (!GHSA_ID.test(id)) return [];
    const fixed = String(rec.fixedVersion ?? rec.patchedVersion ?? "")
      .trim()
      .match(RELEASE_VERSION)?.[1];
    if (!fixed) return [];
    return [
      {
        ghsaId: normalizeGhsaId(id),
        severity: severityOf(rec.severity),
        fixedVersion: fixed,
      },
    ];
  });
}

/** Valid published advisories from GitHub's advisories REST API: id, severity, fixed version. */
function parseApiAdvisories(json: unknown): ParsedAdvisory[] {
  if (!Array.isArray(json)) return [];
  return json.flatMap((a) => {
    if (!a || typeof a !== "object") return [];
    const rec = a as { ghsa_id?: unknown; severity?: unknown; vulnerabilities?: unknown };
    const id = String(rec.ghsa_id ?? "").trim();
    if (!GHSA_ID.test(id) || !Array.isArray(rec.vulnerabilities)) return [];
    const fixed = rec.vulnerabilities
      .flatMap((v: unknown) =>
        [
          ...String((v as { patched_versions?: unknown } | null)?.patched_versions ?? "").matchAll(
            PATCHED_VERSION,
          ),
        ].map((m) => m[1]!),
      )
      .sort(compareVersions)
      .at(-1);
    if (!fixed) return [];
    return [
      {
        ghsaId: normalizeGhsaId(id),
        severity: severityOf(rec.severity),
        fixedVersion: fixed,
      },
    ];
  });
}

/** Valid announced releases from `security-releases.json`. */
function parseAnnouncements(json: unknown): ParsedAnnouncement[] {
  const list =
    json && typeof json === "object" && !Array.isArray(json)
      ? (json as { announcements?: unknown }).announcements
      : undefined;
  if (!Array.isArray(list)) return [];
  return list.flatMap((n) => {
    if (!n || typeof n !== "object") return [];
    const rec = n as { version?: unknown; releaseAt?: unknown; severity?: unknown };
    const version = String(rec.version ?? "")
      .trim()
      .match(RELEASE_VERSION)?.[1];
    const rawAt = String(rec.releaseAt ?? "").trim();
    const at = ISO_TIMESTAMP.test(rawAt) ? Date.parse(rawAt) : Number.NaN;
    if (!version || !Number.isFinite(at)) return [];
    return [{ version, releaseAt: new Date(at).toISOString(), severity: severityOf(rec.severity) }];
  });
}

/** Reads a fresh cached feed from the shared install cache, or null on miss / corrupt data. */
async function readCachedFeed(
  cache: SecurityFeedCache | undefined,
  now: number,
): Promise<SecurityFeed | null> {
  if (!cache) return null;
  try {
    const raw = await cache.get();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedSecurityFeed> | null;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.fetchedAt !== "number" ||
      !Number.isFinite(parsed.fetchedAt) ||
      parsed.fetchedAt > now + MAX_CLOCK_SKEW_MS ||
      now - parsed.fetchedAt >= DAY_MS ||
      !Array.isArray(parsed.advisories) ||
      !Array.isArray(parsed.announcements)
    ) {
      return null;
    }
    return {
      advisories: parseManifestAdvisories(parsed.advisories),
      announcements: parseAnnouncements({ announcements: parsed.announcements }),
    };
  } catch {
    return null;
  }
}

/**
 * Fetches `security-releases.json` from raw.githubusercontent.com first; falls back to the
 * rate-limited GitHub advisories REST API only when the manifest can't be read or has no
 * `advisories` array (#955).
 */
async function fetchSecurityFeed(
  fetchImpl: Fetch,
): Promise<{ feed: SecurityFeed; complete: boolean }> {
  const notice = await getJson(
    fetchImpl,
    `https://raw.githubusercontent.com/${repo()}/main/security-releases.json`,
    true,
  );
  const announcements = parseAnnouncements(notice);
  const listed = manifestAdvisories(notice);
  if (listed !== null) {
    return {
      feed: { advisories: parseManifestAdvisories(listed), announcements },
      complete: true,
    };
  }
  const apiAdvisories = await getJson(
    fetchImpl,
    `https://api.github.com/repos/${repo()}/security-advisories?state=published&per_page=100`,
  );
  return {
    feed: { advisories: parseApiAdvisories(apiAdvisories), announcements },
    complete: apiAdvisories !== undefined && notice !== undefined,
  };
}

/**
 * One alarm step: checks GitHub when a day has passed since it last answered, and records what's
 * new. Returns when to run next (an hour when GitHub couldn't be read), or null when it is off
 * (securityAlertsPendingAt). Never throws.
 */
export async function runSecurityAlertsStep(deps: {
  db: DatabaseClient;
  sqlite: SqliteDatabase;
  fetch?: Fetch;
  recordEvent: RecordEvent;
  vars?: Record<string, unknown>;
  sharedCache?: SecurityFeedCache;
  now?: number;
}): Promise<number | null> {
  const now = deps.now ?? Date.now();
  const due = securityAlertsPendingAt(deps, deps.vars, now);
  if (due === null || due > now) return due;
  try {
    const cached = await readCachedFeed(deps.sharedCache, now);
    let feed: SecurityFeed;
    let complete: boolean;
    if (cached) {
      feed = cached;
      complete = true;
    } else {
      const fetched = await fetchSecurityFeed(deps.fetch ?? fetch);
      feed = fetched.feed;
      complete = fetched.complete;
      if (complete && deps.sharedCache) {
        try {
          const payload: CachedSecurityFeed = { fetchedAt: now, ...feed };
          await deps.sharedCache.set(JSON.stringify(payload));
        } catch {
          // Best effort: this business still processes its own alerts even if the directory hiccups.
        }
      }
    }
    const links = { updateLinks: updateLinks(deps.vars) };
    const fixes = feed.advisories
      .filter((f) => compareVersions(f.fixedVersion, APP_VERSION) > 0)
      .filter((f) => claimNotificationAlert(deps.sqlite, `security_advisory:${f.ghsaId}`));
    if (fixes.length)
      deps.recordEvent("security.advisory_published", "updates", { advisories: fixes, ...links });
    for (const r of feed.announcements) {
      if (Date.parse(r.releaseAt) > now && compareVersions(r.version, APP_VERSION) > 0) {
        if (claimNotificationAlert(deps.sqlite, `security_release:${r.version}:${r.releaseAt}`))
          deps.recordEvent("security.release_announced", "updates", { ...r, ...links });
      }
    }
    const next = now + (complete ? DAY_MS : HOUR_MS);
    setMeta(deps.sqlite, NEXT_CHECK_KEY, String(next));
    return next;
  } catch (err) {
    console.error(`[${APP_NAME}] Security alerts step failed`, err);
    try {
      setMeta(deps.sqlite, NEXT_CHECK_KEY, String(now + HOUR_MS));
    } catch {
      // Best effort: the alarm will still wait an hour unless another alarm fires first.
    }
    return now + HOUR_MS;
  }
}

/** Whether an active owner or admin with Settings access has a push subscription (mirrors toRecipients). */
function hasRecipientPushSubscription(db: DatabaseClient, sqlite: SqliteDatabase): boolean {
  if (!hasPushSubscriptions(sqlite)) return false;
  const ids = new Set(
    (
      sqlite.prepare("SELECT DISTINCT user_source_id FROM push_subscriptions").all() as Array<{
        user_source_id: string;
      }>
    ).map((r) => r.user_source_id),
  );
  return listTeamMembers(db).some(
    (m) =>
      m.status === "Active" &&
      (m.role === "owner" || m.role === "admin") &&
      m.permissions.modules.settings &&
      ids.has(m.userSourceId),
  );
}

/**
 * When the next check is due (now if never), or null when UPDATE_CHECK is off or nobody could be
 * told (no email or eligible push set up), so an idle business stays idle. Never throws.
 */
export function securityAlertsPendingAt(
  deps: { db: DatabaseClient; sqlite: SqliteDatabase },
  vars: Record<string, unknown> | undefined,
  now = Date.now(),
): number | null {
  if (updateChecksOff(vars)) return null;
  try {
    // shortcut: email set up later is checked at the next alarm or start-up, not at once; fine for a daily check.
    if (!isEmailConfigured(deps.db) && !hasRecipientPushSubscription(deps.db, deps.sqlite))
      return null;
    const next = Number(getMeta(deps.sqlite, NEXT_CHECK_KEY));
    return next > 0 ? next : now;
  } catch {
    return null;
  }
}
