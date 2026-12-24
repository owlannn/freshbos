/**
 * Off-site backups (#911): the destination, schedule and last results, in this business's
 * database. The tables are made on first use and are never in a backup file (a restore must not
 * point another install at this bucket, and the secrets are sealed with this install's key).
 */
import type { SqliteDatabase } from "../../db/d1-adapter";
import { JSON_LIST_SQL, jsonListParam } from "../../db/sql-lists";
import { oauthStatePrefix } from "../business-id";
import { perDatabase } from "../runtime/per-database";
import { randomToken, sha256Hex } from "../security/passwords";
import { openSealedSecret, sealSecret } from "../security/secret-box";
import type { OffsiteProvider } from "./destination";

export const OFFSITE_CONFIG_TABLE = "offsite_backup_config";
export const OFFSITE_FILES_TABLE = "offsite_backup_files";
export const OFFSITE_RESTORE_STATE_TABLE = "offsite_restore_state";
export const OFFSITE_RESTORE_FILES_TABLE = "offsite_restore_files";
export const OFFSITE_OAUTH_STATES_TABLE = "offsite_oauth_states";
export const OFFSITE_TABLES = [
  OFFSITE_CONFIG_TABLE,
  OFFSITE_FILES_TABLE,
  OFFSITE_RESTORE_STATE_TABLE,
  OFFSITE_RESTORE_FILES_TABLE,
  OFFSITE_OAUTH_STATES_TABLE,
];

/** How long a Google OAuth `state` from "Connect Google Drive" stays valid. */
export const OFFSITE_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

const DDL = `
CREATE TABLE IF NOT EXISTS ${OFFSITE_CONFIG_TABLE} (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0,
  provider TEXT NOT NULL DEFAULT 's3',
  endpoint TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL DEFAULT 'auto',
  bucket TEXT NOT NULL DEFAULT '',
  path_prefix TEXT NOT NULL DEFAULT '',
  access_key_id TEXT NOT NULL DEFAULT '',
  secret_access_key TEXT NOT NULL DEFAULT '',
  google_refresh_token TEXT NOT NULL DEFAULT '',
  google_folder_id TEXT NOT NULL DEFAULT '',
  google_folder_name TEXT NOT NULL DEFAULT '',
  google_account_email TEXT NOT NULL DEFAULT '',
  passphrase TEXT NOT NULL DEFAULT '',
  schedule TEXT NOT NULL DEFAULT 'daily',
  keep_copies INTEGER NOT NULL DEFAULT 14,
  configured_at TEXT,
  updated_at TEXT,
  last_success_at TEXT,
  last_success_folder TEXT,
  last_success_bytes INTEGER,
  last_success_files INTEGER,
  last_failure_at TEXT,
  last_failure_message TEXT,
  last_failure_code TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  retry_at TEXT,
  run_folder TEXT,
  run_started_at TEXT,
  run_salt TEXT,
  run_bytes INTEGER,
  run_files INTEGER
);
CREATE TABLE IF NOT EXISTS ${OFFSITE_FILES_TABLE} (
  key TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  etag TEXT,
  uploaded_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ${OFFSITE_RESTORE_STATE_TABLE} (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  status TEXT NOT NULL DEFAULT 'idle',
  provider TEXT NOT NULL DEFAULT 's3',
  folder TEXT,
  endpoint TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL DEFAULT 'auto',
  bucket TEXT NOT NULL DEFAULT '',
  path_prefix TEXT NOT NULL DEFAULT '',
  access_key_id TEXT NOT NULL DEFAULT '',
  secret_access_key TEXT NOT NULL DEFAULT '',
  google_refresh_token TEXT NOT NULL DEFAULT '',
  google_folder_id TEXT NOT NULL DEFAULT '',
  passphrase TEXT NOT NULL DEFAULT '',
  total_files INTEGER NOT NULL DEFAULT 0,
  restored_files INTEGER NOT NULL DEFAULT 0,
  missing_files INTEGER NOT NULL DEFAULT 0,
  failed_files INTEGER NOT NULL DEFAULT 0,
  bytes_restored INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  updated_at TEXT,
  completed_at TEXT,
  last_error TEXT
);
CREATE TABLE IF NOT EXISTS ${OFFSITE_RESTORE_FILES_TABLE} (
  key TEXT PRIMARY KEY,
  content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);
CREATE TABLE IF NOT EXISTS ${OFFSITE_OAUTH_STATES_TABLE} (
  state_hash TEXT PRIMARY KEY,
  user_source_id TEXT NOT NULL,
  session_hash TEXT NOT NULL,
  business_id TEXT NOT NULL DEFAULT '',
  folder_name TEXT NOT NULL DEFAULT 'BosBooks Backups',
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
`;

const CONFIG_EXTRA_COLUMNS: ReadonlyArray<[string, string]> = [
  ["provider", "TEXT NOT NULL DEFAULT 's3'"],
  ["google_refresh_token", "TEXT NOT NULL DEFAULT ''"],
  ["google_folder_id", "TEXT NOT NULL DEFAULT ''"],
  ["google_folder_name", "TEXT NOT NULL DEFAULT ''"],
  ["google_account_email", "TEXT NOT NULL DEFAULT ''"],
  ["last_failure_code", "TEXT"],
];

const RESTORE_EXTRA_COLUMNS: ReadonlyArray<[string, string]> = [
  ["provider", "TEXT NOT NULL DEFAULT 's3'"],
  ["google_refresh_token", "TEXT NOT NULL DEFAULT ''"],
  ["google_folder_id", "TEXT NOT NULL DEFAULT ''"],
];

function ensureColumns(
  sqlite: SqliteDatabase,
  table: string,
  columns: ReadonlyArray<[string, string]>,
): void {
  const existing = new Set(
    (sqlite.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map(
      (c) => c.name,
    ),
  );
  for (const [name, definition] of columns) {
    if (!existing.has(name)) {
      sqlite.exec(`ALTER TABLE "${table}" ADD COLUMN "${name}" ${definition}`);
    }
  }
}

/** Whether this database's tables were made (once per database handle). */
const readyOf = perDatabase(() => ({ ready: false }));

export function ensureOffsiteTables(sqlite: SqliteDatabase): void {
  const state = readyOf(sqlite);
  if (state.ready) return;
  sqlite.exec(DDL);
  ensureColumns(sqlite, OFFSITE_CONFIG_TABLE, CONFIG_EXTRA_COLUMNS);
  ensureColumns(sqlite, OFFSITE_RESTORE_STATE_TABLE, RESTORE_EXTRA_COLUMNS);
  state.ready = true;
}

export type Schedule = "daily" | "weekly";
export const DAY_MS = 24 * 60 * 60 * 1000;
export const SCHEDULE_MS: Record<Schedule, number> = { daily: DAY_MS, weekly: 7 * DAY_MS };
/** How late the last good backup may be before the owner is warned (#911: a day for daily). */
export const STALE_MARGIN_MS: Record<Schedule, number> = { daily: DAY_MS, weekly: 2 * DAY_MS };

export type OffsiteConfig = {
  enabled: boolean;
  provider: OffsiteProvider;
  endpoint: string;
  region: string;
  bucket: string;
  /** "" or ending in "/". */
  pathPrefix: string;
  accessKeyId: string;
  /** Opened (decrypted); null when set but it can't be read (SETTINGS_ENCRYPTION_KEY changed). */
  secretAccessKey: string | null;
  /** Opened (decrypted) Google OAuth refresh token; null when unset or unreadable. */
  googleRefreshToken: string | null;
  googleFolderId: string;
  googleFolderName: string;
  googleAccountEmail: string;
  passphrase: string | null;
  secretAccessKeySet: boolean;
  googleRefreshTokenSet: boolean;
  passphraseSet: boolean;
  schedule: Schedule;
  keepCopies: number;
  configuredAt: string | null;
  updatedAt: string | null;
};

export type OffsiteState = {
  lastSuccessAt: string | null;
  lastSuccessFolder: string | null;
  lastSuccessBytes: number | null;
  lastSuccessFiles: number | null;
  lastFailureAt: string | null;
  lastFailureMessage: string | null;
  lastFailureCode: string | null;
  consecutiveFailures: number;
  retryAt: string | null;
  runFolder: string | null;
  runStartedAt: string | null;
  runSalt: string | null;
  runBytes: number | null;
  runFiles: number | null;
};

type Row = Record<string, unknown>;

function row(sqlite: SqliteDatabase): Row | null {
  ensureOffsiteTables(sqlite);
  return (
    (sqlite.prepare(`SELECT * FROM ${OFFSITE_CONFIG_TABLE} WHERE id = 1`).get() as Row) ?? null
  );
}

const str = (v: unknown) => (typeof v === "string" ? v : null);
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

export function readOffsiteConfig(sqlite: SqliteDatabase): OffsiteConfig | null {
  const r = row(sqlite);
  if (!r) return null;
  const secret = str(r.secret_access_key) ?? "";
  const googleRefresh = str(r.google_refresh_token) ?? "";
  const passphrase = str(r.passphrase) ?? "";
  return {
    enabled: Number(r.enabled) === 1,
    provider: r.provider === "google_drive" ? "google_drive" : "s3",
    endpoint: str(r.endpoint) ?? "",
    region: str(r.region) || "auto",
    bucket: str(r.bucket) ?? "",
    pathPrefix: str(r.path_prefix) ?? "",
    accessKeyId: str(r.access_key_id) ?? "",
    secretAccessKey: secret ? openSealedSecret(secret) : null,
    googleRefreshToken: googleRefresh ? openSealedSecret(googleRefresh) : null,
    googleFolderId: str(r.google_folder_id) ?? "",
    googleFolderName: str(r.google_folder_name) ?? "",
    googleAccountEmail: str(r.google_account_email) ?? "",
    passphrase: passphrase ? openSealedSecret(passphrase) : null,
    secretAccessKeySet: Boolean(secret),
    googleRefreshTokenSet: Boolean(googleRefresh),
    passphraseSet: Boolean(passphrase),
    schedule: r.schedule === "weekly" ? "weekly" : "daily",
    keepCopies: Math.max(1, Number(r.keep_copies) || 14),
    configuredAt: str(r.configured_at),
    updatedAt: str(r.updated_at),
  };
}

export function readOffsiteState(sqlite: SqliteDatabase): OffsiteState {
  const r = row(sqlite) ?? {};
  return {
    lastSuccessAt: str(r.last_success_at),
    lastSuccessFolder: str(r.last_success_folder),
    lastSuccessBytes: num(r.last_success_bytes),
    lastSuccessFiles: num(r.last_success_files),
    lastFailureAt: str(r.last_failure_at),
    lastFailureMessage: str(r.last_failure_message),
    lastFailureCode: str(r.last_failure_code),
    consecutiveFailures: Number(r.consecutive_failures ?? 0),
    retryAt: str(r.retry_at),
    runFolder: str(r.run_folder),
    runStartedAt: str(r.run_started_at),
    runSalt: str(r.run_salt),
    runBytes: num(r.run_bytes),
    runFiles: num(r.run_files),
  };
}

/** Normalises a path prefix: no leading slash, "" or ending in "/". */
export function normalizePrefix(prefix: string): string {
  const trimmed = prefix.trim().replace(/^\/+/, "").replace(/\/+$/, "");
  return trimmed ? `${trimmed}/` : "";
}

export type OffsiteConfigInput = {
  enabled: boolean;
  provider?: OffsiteProvider;
  endpoint?: string;
  region?: string;
  bucket?: string;
  pathPrefix: string;
  accessKeyId?: string;
  /** "" keeps the saved one. */
  secretAccessKey?: string;
  /** "" keeps the saved one. */
  passphrase: string;
  schedule: Schedule;
  keepCopies: number;
};

/**
 * Saves the destination and schedule. Secrets left blank keep their saved values. A new
 * destination or passphrase starts the file copies over (they're encrypted for, and kept at, the
 * old one), and a backup runs soon after.
 */
export function saveOffsiteConfig(
  sqlite: SqliteDatabase,
  input: OffsiteConfigInput,
  now = new Date(),
) {
  const before = readOffsiteConfig(sqlite);
  const existingRow = row(sqlite);
  const iso = now.toISOString();
  const provider: OffsiteProvider = input.provider ?? "s3";
  const prefix = normalizePrefix(input.pathPrefix);
  const endpoint = provider === "s3" ? (input.endpoint ?? "") : (before?.endpoint ?? "");
  const region = provider === "s3" ? input.region || "auto" : before?.region || "auto";
  const bucket = provider === "s3" ? (input.bucket ?? "") : (before?.bucket ?? "");
  const accessKeyId = provider === "s3" ? (input.accessKeyId ?? "") : (before?.accessKeyId ?? "");
  const secret =
    provider === "s3" && input.secretAccessKey
      ? sealSecret(input.secretAccessKey)
      : before?.secretAccessKeySet
        ? (str(existingRow?.secret_access_key) ?? "")
        : "";
  const passphrase = input.passphrase
    ? sealSecret(input.passphrase)
    : before?.passphraseSet
      ? (str(existingRow?.passphrase) ?? "")
      : "";
  const moved =
    !before ||
    before.provider !== provider ||
    (provider === "s3" && (before.endpoint !== endpoint || before.bucket !== bucket)) ||
    before.pathPrefix !== prefix ||
    Boolean(input.passphrase);
  sqlite
    .prepare(
      `INSERT INTO ${OFFSITE_CONFIG_TABLE} (id, enabled, provider, endpoint, region, bucket, path_prefix, access_key_id, secret_access_key, passphrase, schedule, keep_copies, configured_at, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, provider = excluded.provider,
         endpoint = excluded.endpoint, region = excluded.region, bucket = excluded.bucket,
         path_prefix = excluded.path_prefix, access_key_id = excluded.access_key_id,
         secret_access_key = excluded.secret_access_key, passphrase = excluded.passphrase,
         schedule = excluded.schedule, keep_copies = excluded.keep_copies,
         updated_at = excluded.updated_at,
         configured_at = COALESCE(configured_at, excluded.configured_at)`,
    )
    .run(
      input.enabled ? 1 : 0,
      provider,
      endpoint,
      region,
      bucket,
      prefix,
      accessKeyId,
      secret,
      passphrase,
      input.schedule,
      input.keepCopies,
      iso,
      iso,
    );
  if (moved) {
    sqlite.prepare(`DELETE FROM ${OFFSITE_FILES_TABLE}`).run();
    // A new place: back up there soon, and drop an unfinished copy meant for the old one.
    sqlite
      .prepare(
        `UPDATE ${OFFSITE_CONFIG_TABLE} SET run_folder = NULL, run_started_at = NULL, run_salt = NULL, run_bytes = NULL, run_files = NULL, retry_at = ?, consecutive_failures = 0, last_failure_code = NULL WHERE id = 1`,
      )
      .run(iso);
  }
  // Turned on: the "last good backup" clock starts now, not at the first save.
  if (input.enabled && !before?.enabled)
    sqlite
      .prepare(`UPDATE ${OFFSITE_CONFIG_TABLE} SET configured_at = ?, retry_at = ? WHERE id = 1`)
      .run(iso, iso);
}

/**
 * Saves a Google Drive OAuth connection (refresh token sealed with SETTINGS_ENCRYPTION_KEY,
 * root folder ID/name, and account email), switching the active provider to `google_drive`.
 */
export function saveGoogleDriveConnection(
  sqlite: SqliteDatabase,
  input: {
    refreshToken: string;
    folderId: string;
    folderName: string;
    accountEmail: string | null;
  },
  now = new Date(),
): void {
  const before = readOffsiteConfig(sqlite);
  const iso = now.toISOString();
  const sealedRefresh = sealSecret(input.refreshToken);
  const moved =
    !before || before.provider !== "google_drive" || before.googleFolderId !== input.folderId;
  sqlite
    .prepare(
      `INSERT INTO ${OFFSITE_CONFIG_TABLE} (
         id, enabled, provider, path_prefix, google_refresh_token, google_folder_id,
         google_folder_name, google_account_email, configured_at, updated_at,
         consecutive_failures, last_failure_code
       ) VALUES (1, 0, 'google_drive', '', ?, ?, ?, ?, ?, ?, 0, NULL)
       ON CONFLICT(id) DO UPDATE SET
         provider = 'google_drive',
         google_refresh_token = excluded.google_refresh_token,
         google_folder_id = excluded.google_folder_id,
         google_folder_name = excluded.google_folder_name,
         google_account_email = excluded.google_account_email,
         updated_at = excluded.updated_at,
         consecutive_failures = 0,
         last_failure_code = NULL`,
    )
    .run(sealedRefresh, input.folderId, input.folderName, input.accountEmail ?? "", iso, iso);
  if (moved) {
    sqlite.prepare(`DELETE FROM ${OFFSITE_FILES_TABLE}`).run();
    sqlite
      .prepare(
        `UPDATE ${OFFSITE_CONFIG_TABLE}
         SET run_folder = NULL, run_started_at = NULL, run_salt = NULL, run_bytes = NULL,
             run_files = NULL, path_prefix = CASE WHEN ? THEN '' ELSE path_prefix END
         WHERE id = 1`,
      )
      .run(before?.provider !== "google_drive" ? 1 : 0);
  }
  // If already enabled with a passphrase (e.g. reconnecting after invalid_grant), schedule a retry now.
  if (before?.enabled && before.passphraseSet) {
    sqlite.prepare(`UPDATE ${OFFSITE_CONFIG_TABLE} SET retry_at = ? WHERE id = 1`).run(iso);
  }
}

/** Updates a rotated Google Drive refresh token (sealed). */
export function updateGoogleRefreshToken(
  sqlite: SqliteDatabase,
  refreshToken: string,
  now = new Date(),
): void {
  ensureOffsiteTables(sqlite);
  sqlite
    .prepare(
      `UPDATE ${OFFSITE_CONFIG_TABLE} SET google_refresh_token = ?, updated_at = ? WHERE id = 1`,
    )
    .run(sealSecret(refreshToken), now.toISOString());
}

/** Disconnects Google Drive: wipes the refresh token/folder and disables Google Drive backups. */
export function disconnectGoogleDrive(sqlite: SqliteDatabase, now = new Date()): void {
  ensureOffsiteTables(sqlite);
  const before = readOffsiteConfig(sqlite);
  sqlite.prepare(`DELETE FROM ${OFFSITE_OAUTH_STATES_TABLE}`).run();
  if (!before) return;
  const wasGoogle = before.provider === "google_drive";
  sqlite
    .prepare(
      `UPDATE ${OFFSITE_CONFIG_TABLE}
       SET google_refresh_token = '',
           google_folder_id = '',
           google_folder_name = '',
           google_account_email = '',
           last_failure_code = NULL,
           enabled = CASE WHEN provider = 'google_drive' THEN 0 ELSE enabled END,
           run_folder = CASE WHEN provider = 'google_drive' THEN NULL ELSE run_folder END,
           run_started_at = CASE WHEN provider = 'google_drive' THEN NULL ELSE run_started_at END,
           run_salt = CASE WHEN provider = 'google_drive' THEN NULL ELSE run_salt END,
           run_bytes = CASE WHEN provider = 'google_drive' THEN NULL ELSE run_bytes END,
           run_files = CASE WHEN provider = 'google_drive' THEN NULL ELSE run_files END,
           updated_at = ?
       WHERE id = 1`,
    )
    .run(now.toISOString());
  if (wasGoogle) {
    sqlite.prepare(`DELETE FROM ${OFFSITE_FILES_TABLE}`).run();
  }
}

// ---------------------------------------------------------------------------
// Google OAuth state: random, stored hashed, bound to user, session & business.
// ---------------------------------------------------------------------------

export function createOffsiteOAuthState(
  sqlite: SqliteDatabase,
  session: { userSourceId: string; token: string },
  options: { businessId: string | null; folderName: string },
  now = Date.now(),
): string {
  ensureOffsiteTables(sqlite);
  sqlite.prepare(`DELETE FROM ${OFFSITE_OAUTH_STATES_TABLE} WHERE expires_at <= ?`).run(now);
  const state = `${oauthStatePrefix(options.businessId)}${randomToken(32)}`;
  sqlite
    .prepare(
      `INSERT INTO ${OFFSITE_OAUTH_STATES_TABLE}
       (state_hash, user_source_id, session_hash, business_id, folder_name, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      sha256Hex(state),
      session.userSourceId,
      sha256Hex(session.token),
      options.businessId ?? "",
      options.folderName,
      now + OFFSITE_OAUTH_STATE_TTL_MS,
      new Date(now).toISOString(),
    );
  return state;
}

/**
 * Consumes a Google OAuth state: always deleted on lookup so it can never be replayed. Returns
 * the saved folder name if valid for the same user, session and business before expiry, else null.
 */
export function consumeOffsiteOAuthState(
  sqlite: SqliteDatabase,
  state: string,
  session: { userSourceId: string; token: string },
  businessId: string | null,
  now = Date.now(),
): { folderName: string } | null {
  ensureOffsiteTables(sqlite);
  if (!state) return null;
  const hash = sha256Hex(state);
  const r = sqlite
    .prepare(
      `SELECT user_source_id, session_hash, business_id, folder_name, expires_at
       FROM ${OFFSITE_OAUTH_STATES_TABLE} WHERE state_hash = ?`,
    )
    .get(hash) as
    | {
        user_source_id: string;
        session_hash: string;
        business_id: string;
        folder_name: string;
        expires_at: number;
      }
    | undefined;
  if (!r) return null;
  sqlite.prepare(`DELETE FROM ${OFFSITE_OAUTH_STATES_TABLE} WHERE state_hash = ?`).run(hash);
  const valid =
    r.expires_at > now &&
    r.user_source_id === session.userSourceId &&
    r.session_hash === sha256Hex(session.token) &&
    r.business_id === (businessId ?? "");
  return valid ? { folderName: r.folder_name || "BosBooks Backups" } : null;
}

export function patchOffsiteState(sqlite: SqliteDatabase, patch: Partial<Record<string, unknown>>) {
  ensureOffsiteTables(sqlite);
  const cols = Object.keys(patch);
  if (!cols.length) return;
  sqlite
    .prepare(
      `UPDATE ${OFFSITE_CONFIG_TABLE} SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = 1`,
    )
    .run(...cols.map((c) => (patch[c] === undefined ? null : patch[c])));
}

/**
 * Whether a stored file was already copied as it is now: the same size, and the same fingerprint
 * (its SHA-256, or R2's etag) unless `etag` is undefined (not known without asking R2: a file's key
 * is new for every upload, so the size is enough then).
 */
export function alreadyCopied(
  sqlite: SqliteDatabase,
  key: string,
  size: number | null,
  etag: string | null | undefined,
): boolean {
  const r = sqlite
    .prepare(`SELECT size, etag FROM ${OFFSITE_FILES_TABLE} WHERE key = ?`)
    .get(key) as { size: number; etag: string | null } | undefined;
  if (!r || (size !== null && Number(r.size) !== size)) return false;
  return etag === undefined || (r.etag ?? null) === (etag ?? null);
}

export function markCopied(
  sqlite: SqliteDatabase,
  key: string,
  size: number,
  etag: string | null,
  at: string,
) {
  sqlite
    .prepare(
      `INSERT INTO ${OFFSITE_FILES_TABLE} (key, size, etag, uploaded_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET size = excluded.size, etag = excluded.etag, uploaded_at = excluded.uploaded_at`,
    )
    .run(key, size, etag, at);
}

export function listCopiedKeys(sqlite: SqliteDatabase): string[] {
  ensureOffsiteTables(sqlite);
  return (
    sqlite.prepare(`SELECT key FROM ${OFFSITE_FILES_TABLE} ORDER BY key`).all() as Array<{
      key: string;
    }>
  ).map((r) => r.key);
}

export function forgetCopied(sqlite: SqliteDatabase, key: string): void {
  ensureOffsiteTables(sqlite);
  sqlite.prepare(`DELETE FROM ${OFFSITE_FILES_TABLE} WHERE key = ?`).run(key);
}

/**
 * When the last good backup is overdue: older than the schedule plus a margin (or, before the
 * first one, that long after backups were turned on). Null when it isn't.
 */
export function staleSince(
  config: OffsiteConfig | null,
  state: OffsiteState,
  now = Date.now(),
): string | null {
  if (!config?.enabled) return null;
  const from = Date.parse(state.lastSuccessAt ?? config.configuredAt ?? "");
  if (!Number.isFinite(from)) return null;
  const due = from + SCHEDULE_MS[config.schedule] + STALE_MARGIN_MS[config.schedule];
  return now > due ? new Date(from).toISOString() : null;
}

// ---------------------------------------------------------------------------
// Off-site file restore state (#941)
// ---------------------------------------------------------------------------

export type OffsiteRestoreStatusValue = "idle" | "running" | "completed" | "failed";

/** Public progress of an off-site file restore (never includes secrets). */
export type OffsiteRestoreStatus = {
  status: Exclude<OffsiteRestoreStatusValue, "idle">;
  folder: string | null;
  totalFiles: number;
  restoredFiles: number;
  missingFiles: number;
  failedFiles: number;
  bytesRestored: number;
  startedAt: string | null;
  updatedAt: string | null;
  completedAt: string | null;
  lastError: string | null;
};

/** Internal restore job (includes opened destination secret and passphrase while status === "running"). */
export type OffsiteRestoreJob = OffsiteRestoreStatus & {
  provider: OffsiteProvider;
  endpoint: string;
  region: string;
  bucket: string;
  pathPrefix: string;
  accessKeyId: string;
  secretAccessKey: string | null;
  googleRefreshToken: string | null;
  googleFolderId: string;
  passphrase: string | null;
};

export type PendingRestoreFile = {
  key: string;
  contentType: string;
  attempts: number;
  /** The file's size as the restored `files` table has it, or 0 when it isn't there. */
  size: number;
};

function restoreRow(sqlite: SqliteDatabase): Row | null {
  ensureOffsiteTables(sqlite);
  return (
    (sqlite.prepare(`SELECT * FROM ${OFFSITE_RESTORE_STATE_TABLE} WHERE id = 1`).get() as Row) ??
    null
  );
}

export function readOffsiteRestoreStatus(sqlite: SqliteDatabase): OffsiteRestoreStatus | null {
  const r = restoreRow(sqlite);
  if (!r || r.status === "idle") return null;
  const status =
    r.status === "running" || r.status === "completed" || r.status === "failed" ? r.status : null;
  if (!status) return null;
  return {
    status,
    folder: str(r.folder),
    totalFiles: Number(r.total_files ?? 0),
    restoredFiles: Number(r.restored_files ?? 0),
    missingFiles: Number(r.missing_files ?? 0),
    failedFiles: Number(r.failed_files ?? 0),
    bytesRestored: Number(r.bytes_restored ?? 0),
    startedAt: str(r.started_at),
    updatedAt: str(r.updated_at),
    completedAt: str(r.completed_at),
    lastError: str(r.last_error),
  };
}

export function readOffsiteRestoreJob(sqlite: SqliteDatabase): OffsiteRestoreJob | null {
  const r = restoreRow(sqlite);
  const pub = readOffsiteRestoreStatus(sqlite);
  if (!r || !pub) return null;
  const secret = str(r.secret_access_key) ?? "";
  const googleRefresh = str(r.google_refresh_token) ?? "";
  const passphrase = str(r.passphrase) ?? "";
  return {
    ...pub,
    provider: r.provider === "google_drive" ? "google_drive" : "s3",
    endpoint: str(r.endpoint) ?? "",
    region: str(r.region) || "auto",
    bucket: str(r.bucket) ?? "",
    pathPrefix: str(r.path_prefix) ?? "",
    accessKeyId: str(r.access_key_id) ?? "",
    secretAccessKey: secret ? openSealedSecret(secret) : null,
    googleRefreshToken: googleRefresh ? openSealedSecret(googleRefresh) : null,
    googleFolderId: str(r.google_folder_id) ?? "",
    passphrase: passphrase ? openSealedSecret(passphrase) : null,
  };
}

/**
 * Starts (or immediately completes, when `files` is empty) an off-site file restore job.
 * Destination credentials and the backup passphrase are sealed with SETTINGS_ENCRYPTION_KEY while
 * copying runs, and wiped once the restore completes or fails.
 */
export function startOffsiteFileRestore(
  sqlite: SqliteDatabase,
  input: {
    provider?: OffsiteProvider;
    folder: string;
    endpoint?: string;
    region?: string;
    bucket?: string;
    pathPrefix: string;
    accessKeyId?: string;
    secretAccessKey?: string;
    googleRefreshToken?: string;
    googleFolderId?: string;
    passphrase: string;
    files: Array<{ key: string; contentType: string }>;
  },
  now = new Date(),
): OffsiteRestoreStatus {
  ensureOffsiteTables(sqlite);
  const iso = now.toISOString();
  const empty = input.files.length === 0;
  const provider: OffsiteProvider = input.provider ?? "s3";
  const prefix = normalizePrefix(input.pathPrefix);
  sqlite.transaction(() => {
    sqlite.prepare(`DELETE FROM ${OFFSITE_RESTORE_FILES_TABLE}`).run();
    sqlite
      .prepare(
        `INSERT INTO ${OFFSITE_RESTORE_STATE_TABLE} (
           id, status, provider, folder, endpoint, region, bucket, path_prefix,
           access_key_id, secret_access_key, google_refresh_token, google_folder_id, passphrase,
           total_files, restored_files, missing_files, failed_files, bytes_restored,
           started_at, updated_at, completed_at, last_error
         ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?, ?, NULL)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           provider = excluded.provider,
           folder = excluded.folder,
           endpoint = excluded.endpoint,
           region = excluded.region,
           bucket = excluded.bucket,
           path_prefix = excluded.path_prefix,
           access_key_id = excluded.access_key_id,
           secret_access_key = excluded.secret_access_key,
           google_refresh_token = excluded.google_refresh_token,
           google_folder_id = excluded.google_folder_id,
           passphrase = excluded.passphrase,
           total_files = excluded.total_files,
           restored_files = 0,
           missing_files = 0,
           failed_files = 0,
           bytes_restored = 0,
           started_at = excluded.started_at,
           updated_at = excluded.updated_at,
           completed_at = excluded.completed_at,
           last_error = NULL`,
      )
      .run(
        empty ? "completed" : "running",
        provider,
        input.folder,
        input.endpoint ?? "",
        input.region || "auto",
        input.bucket ?? "",
        prefix,
        input.accessKeyId ?? "",
        empty || !input.secretAccessKey ? "" : sealSecret(input.secretAccessKey),
        empty || !input.googleRefreshToken ? "" : sealSecret(input.googleRefreshToken),
        input.googleFolderId ?? "",
        empty ? "" : sealSecret(input.passphrase),
        input.files.length,
        iso,
        iso,
        empty ? iso : null,
      );
    const insertFile = sqlite.prepare(
      `INSERT OR IGNORE INTO ${OFFSITE_RESTORE_FILES_TABLE} (key, content_type, status, attempts, last_error)
       VALUES (?, ?, 'pending', 0, NULL)`,
    );
    for (const file of input.files) {
      insertFile.run(file.key, file.contentType || "application/octet-stream");
    }
  })();
  return readOffsiteRestoreStatus(sqlite)!;
}

export function listPendingRestoreFiles(
  sqlite: SqliteDatabase,
  limit: number,
): PendingRestoreFile[] {
  ensureOffsiteTables(sqlite);
  const rows = sqlite
    .prepare(
      `SELECT key, content_type, attempts FROM ${OFFSITE_RESTORE_FILES_TABLE}
       WHERE status = 'pending' ORDER BY key LIMIT ?`,
    )
    .all(limit) as Array<{ key: string; content_type: string; attempts: number }>;
  const known = sqlite
    .prepare(
      `SELECT local_path AS key, MAX(byte_length) AS size FROM files
       WHERE local_path IN ${JSON_LIST_SQL} GROUP BY local_path`,
    )
    .all(jsonListParam(rows.map((r) => r.key))) as Array<{ key: string; size: number | null }>;
  const sizes = new Map(known.map((r) => [r.key, Number(r.size) || 0]));
  return rows.map((r) => ({
    key: r.key,
    contentType: r.content_type || "application/octet-stream",
    attempts: Number(r.attempts ?? 0),
    size: sizes.get(r.key) ?? 0,
  }));
}

export function countPendingRestoreFiles(sqlite: SqliteDatabase): number {
  ensureOffsiteTables(sqlite);
  const row = sqlite
    .prepare(`SELECT COUNT(*) AS n FROM ${OFFSITE_RESTORE_FILES_TABLE} WHERE status = 'pending'`)
    .get() as { n: number };
  return Number(row?.n ?? 0);
}

/** Counts a try at a file before it starts, so one that takes the Worker down with it counts too. */
export function countRestoreFileAttempt(sqlite: SqliteDatabase, key: string): void {
  sqlite
    .prepare(`UPDATE ${OFFSITE_RESTORE_FILES_TABLE} SET attempts = attempts + 1 WHERE key = ?`)
    .run(key);
}

export function recordRestoreFileOutcome(
  sqlite: SqliteDatabase,
  key: string,
  outcome:
    | { status: "done"; bytes: number }
    | { status: "missing" }
    | { status: "failed"; error: string }
    | { status: "retry"; error: string },
  now = new Date(),
): void {
  ensureOffsiteTables(sqlite);
  const iso = now.toISOString();
  sqlite.transaction(() => {
    if (outcome.status === "done") {
      sqlite
        .prepare(
          `UPDATE ${OFFSITE_RESTORE_FILES_TABLE} SET status = 'done', last_error = NULL WHERE key = ?`,
        )
        .run(key);
      sqlite
        .prepare(
          `UPDATE ${OFFSITE_RESTORE_STATE_TABLE}
           SET restored_files = restored_files + 1, bytes_restored = bytes_restored + ?, updated_at = ?
           WHERE id = 1`,
        )
        .run(outcome.bytes, iso);
    } else if (outcome.status === "missing") {
      sqlite
        .prepare(
          `UPDATE ${OFFSITE_RESTORE_FILES_TABLE} SET status = 'missing', last_error = NULL WHERE key = ?`,
        )
        .run(key);
      sqlite
        .prepare(
          `UPDATE ${OFFSITE_RESTORE_STATE_TABLE}
           SET missing_files = missing_files + 1, updated_at = ?
           WHERE id = 1`,
        )
        .run(iso);
    } else if (outcome.status === "failed") {
      const msg = outcome.error.slice(0, 500);
      sqlite
        .prepare(
          `UPDATE ${OFFSITE_RESTORE_FILES_TABLE} SET status = 'failed', last_error = ? WHERE key = ?`,
        )
        .run(msg, key);
      sqlite
        .prepare(
          `UPDATE ${OFFSITE_RESTORE_STATE_TABLE}
           SET failed_files = failed_files + 1, last_error = ?, updated_at = ?
           WHERE id = 1`,
        )
        .run(msg, iso);
    } else {
      const msg = outcome.error.slice(0, 500);
      sqlite
        .prepare(`UPDATE ${OFFSITE_RESTORE_FILES_TABLE} SET last_error = ? WHERE key = ?`)
        .run(msg, key);
      sqlite
        .prepare(
          `UPDATE ${OFFSITE_RESTORE_STATE_TABLE} SET last_error = ?, updated_at = ? WHERE id = 1`,
        )
        .run(msg, iso);
    }
  })();
}

/** Finalizes the restore job and wipes its temporary sealed credentials. */
export function finishOffsiteFileRestore(
  sqlite: SqliteDatabase,
  status: "completed" | "failed",
  error: string | null = null,
  now = new Date(),
): void {
  ensureOffsiteTables(sqlite);
  const iso = now.toISOString();
  sqlite
    .prepare(
      `UPDATE ${OFFSITE_RESTORE_STATE_TABLE}
       SET status = ?, secret_access_key = '', google_refresh_token = '', passphrase = '',
           updated_at = ?, completed_at = ?,
           last_error = COALESCE(?, last_error)
       WHERE id = 1`,
    )
    .run(status, iso, iso, error ? error.slice(0, 500) : null);
}
