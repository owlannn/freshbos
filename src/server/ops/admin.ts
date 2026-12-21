/**
 * Seeding and backup endpoints: load an exported database into the Durable Object
 * (`pnpm run cf:export-seed`, `pnpm run restore`) and export it (`pnpm run backup`). Access "admin": they need `Authorization: Bearer <ADMIN_SEED_TOKEN>`
 * and do not exist (404) when no token is configured.
 */
import { z } from "zod";
import { splitSqlStatements } from "../../db/d1-adapter";
import type { SqliteDatabase } from "../../db/d1-adapter";
import { RESTORE_POINTS_TABLE } from "../backups/restore-points";
import { OFFSITE_TABLES } from "../offsite/store";
import { CLIENT_PORTAL_TABLES } from "../services/client-portal-store";
import { STORED_FILES_SQL } from "../storage/stored-files";
import { defineOp, OpError } from "./types";

/**
 * Durable Object SQLite rejects any SQL statement longer than 100 KB. Restores send values as bound
 * parameters, so only seeding (raw SQL) can come near it.
 */
export const MAX_SQL_STATEMENT_BYTES = 100_000;

/** Prefix of the staging tables a restore loads into before it replaces the live data. */
export const RESTORE_TABLE_PREFIX = "_restore_";

/** The app's own tables: not SQLite's, Cloudflare's (`_cf_*`) or an unfinished restore's. */
export function appTables(sqlite: SqliteDatabase): string[] {
  const rows = sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
    )
    .all() as Array<{ name: string }>;
  return rows.map((r) => r.name).filter((name) => !name.startsWith(RESTORE_TABLE_PREFIX));
}

export const status = defineOp({
  access: "admin",
  run: ({ sqlite, databaseSize }) => {
    const tables = appTables(sqlite).map((name) => ({ name }));
    const counts: Record<string, number> = {};
    let totalRows = 0;
    for (const t of tables) {
      const row = sqlite
        .prepare(`SELECT COUNT(*) AS cnt FROM "${t.name.replaceAll('"', "")}"`)
        .get() as { cnt: number } | undefined;
      const cnt = Number(row?.cnt ?? 0);
      counts[t.name] = cnt;
      totalRows += cnt;
    }
    return {
      ok: true as const,
      tableCount: tables.length,
      totalRows,
      databaseSize: databaseSize(),
      counts,
    };
  },
});

export const SeedSqlInput = z.union([
  z.object({ statements: z.array(z.string()) }),
  z.object({ sql: z.string() }),
]);

export const SeedFileInput = z.object({
  key: z
    .string()
    .min(1)
    .max(500)
    .refine((k) => !k.includes("..") && !k.startsWith("/"), "Invalid key"),
  contentType: z.string().max(200),
  bytes: z.instanceof(Uint8Array),
});

/** Stores one seeded file through the app's file storage (used when there's no R2 bucket). */
export const seedFile = defineOp({
  access: "admin",
  input: SeedFileInput,
  run: async ({ storage }, input) => {
    await storage.put(input.key, input.bytes, input.contentType);
    return {
      ok: true as const,
      key: input.key,
      byteLength: input.bytes.byteLength,
      contentType: input.contentType,
    };
  },
});

export const seedSql = defineOp({
  access: "admin",
  input: SeedSqlInput,
  run: ({ sqlite, databaseSize }, input) => {
    const statements = ("statements" in input ? input.statements : splitSqlStatements(input.sql))
      .map((s) => s.trim())
      .filter(Boolean);
    if (statements.length === 0) throw new OpError(400, "No SQL statements provided");
    const encoder = new TextEncoder();
    const tooLong = statements.findIndex(
      (s) => encoder.encode(s).byteLength > MAX_SQL_STATEMENT_BYTES,
    );
    if (tooLong >= 0)
      throw new OpError(
        400,
        `Statement ${tooLong + 1} is longer than ${MAX_SQL_STATEMENT_BYTES} bytes, the Durable Object limit. Nothing was run. Restore backups with \`pnpm run restore\`.`,
      );
    const runBatch = sqlite.transaction((batch: string[]) => {
      for (const stmt of batch) sqlite.exec(stmt);
    });
    runBatch(statements);
    return {
      ok: true as const,
      statementsExecuted: statements.length,
      databaseSize: databaseSize(),
    };
  },
});

/**
 * Tables a backup leaves out, and a restore never writes (src/server/ops/admin-restore.ts drops
 * them from the plan, so a hand-made backup file can't put rows in them): sign-in sessions and one-time tokens (including OAuth states) expire
 * anyway and are not data. Connected MCP apps (OAuth clients, consents and tokens) and the token
 * signing keys are left out too: apps connect again after a restore.
 */
const OAUTH_TABLES = [
  "auth_jwks",
  "oauth_client",
  "oauth_resource",
  "oauth_client_resource",
  "oauth_consent",
  "oauth_access_token",
  "oauth_refresh_token",
  "oauth_client_assertion",
];
export const BACKUP_EXCLUDED_TABLES: ReadonlySet<string> = new Set([
  "auth_sessions",
  "auth_session",
  "auth_verification",
  "auth_tokens",
  "freshbooks_oauth_states",
  ...CLIENT_PORTAL_TABLES,
  ...OAUTH_TABLES,
  // Restore point bookmarks belong to this Durable Object only.
  RESTORE_POINTS_TABLE,
  // Off-site backups (#911): where this install copies to, with its sealed secrets. A restore
  // mustn't point another install at the same bucket.
  ...OFFSITE_TABLES,
  // Web Push: the VAPID private key and the devices subscribed to it. Devices subscribe again after a restore.
  "web_push_keys",
  "push_subscriptions",
  "notification_pushes",
]);

export const ExportTableInput = z.object({
  table: z.string().min(1).max(128),
  /** Return rows with rowid greater than this (paging). */
  afterRowid: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(2000).default(500),
});

/**
 * Rows a backup leaves out (and a restore neither replaces nor writes): the sign-in secret
 * business #1 had before the directory, which the directory took over and signs every business's
 * sessions with. A SQL condition on the table's rows.
 */
export const backupRowWhere = (table: string) =>
  table === "app_meta" ? `"key" IS NOT 'better_auth_secret'` : "1";

function exportableTables(sqlite: SqliteDatabase): string[] {
  return appTables(sqlite).filter((name) => !BACKUP_EXCLUDED_TABLES.has(name));
}

/** A page of exported rows stops near this size, so pages of 1 MB file chunks stay small. */
const EXPORT_PAGE_BYTES = 8 * 1024 * 1024;

/** GET-like listing for backups: every exportable table with its row count. */
export const exportTables = defineOp({
  access: "admin",
  backupToken: true,
  run: async ({ sqlite, services }) => {
    // The members' sign-in data lives in the directory: bring it into the backup.
    await services.identity.mirrorForBackup();
    return listExportTables(sqlite);
  },
});

/** Every exportable table with its row count (also Settings → Backups, src/server/ops/backups.ts). */
export function listExportTables(sqlite: SqliteDatabase) {
  const tables = exportableTables(sqlite).map((name) => {
    const row = sqlite
      .prepare(`SELECT COUNT(*) AS cnt FROM "${name}" WHERE ${backupRowWhere(name)}`)
      .get() as { cnt: number } | undefined;
    return { name, rows: Number(row?.cnt ?? 0) };
  });
  return { ok: true as const, exportedAt: new Date().toISOString(), tables };
}

/**
 * One page of a table's rows, in rowid order. Binary values come back as `{ "$hex": "..." }`.
 * `pnpm run backup` pages through every table and writes SQL that `pnpm run restore` loads.
 */
export const exportTable = defineOp({
  access: "admin",
  backupToken: true,
  input: ExportTableInput,
  run: ({ sqlite }, input) => exportTablePage(sqlite, input),
});

/** One page of a table's rows (also Settings → Backups). */
export function exportTablePage(
  sqlite: SqliteDatabase,
  { table, afterRowid, limit }: z.infer<typeof ExportTableInput>,
) {
  if (!exportableTables(sqlite).includes(table)) throw new OpError(404, `Unknown table '${table}'`);
  // Size the page first (rowids and value lengths only), so a table of 1 MB file chunks never
  // loads more than about EXPORT_PAGE_BYTES into the Durable Object's memory at once.
  const columns = (
    sqlite.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>
  ).map((c) => `"${c.name.replaceAll('"', '""')}"`);
  const sizes = sqlite
    .prepare(
      `SELECT rowid AS r, ${columns.map((c) => `COALESCE(LENGTH(${c}), 0)`).join(" + ") || "0"} AS n FROM "${table}" WHERE rowid > ? ORDER BY rowid LIMIT ?`,
    )
    .all(afterRowid, limit) as Array<{ r: number; n: number }>;
  let take = 0;
  let bytes = 0;
  while (take < sizes.length && (take === 0 || bytes < EXPORT_PAGE_BYTES)) {
    // Binary values are sent as hex: twice their length.
    bytes += Number(sizes[take]!.n) * 2;
    take++;
  }
  const lastRowid = take ? Number(sizes[take - 1]!.r) : afterRowid;
  const rows = sqlite
    .prepare(
      `SELECT * FROM "${table}" WHERE rowid > ? AND rowid <= ? AND ${backupRowWhere(table)} ORDER BY rowid`,
    )
    .all(afterRowid, lastRowid) as Array<Record<string, unknown>>;
  const out = rows.map((row) => {
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) {
      copy[k] =
        v instanceof Uint8Array || v instanceof ArrayBuffer
          ? { $hex: Buffer.from(v as Uint8Array).toString("hex") }
          : v;
    }
    return copy;
  });
  // More rows may follow when the page is full or the byte budget stopped it short. Returning null
  // here when a page was cut short made backups skip the rest of the table (#116).
  const nextAfterRowid = take && (sizes.length === limit || take < sizes.length) ? lastRowid : null;
  // The last page also counts the table now, so the backup can check it got every row.
  const tableRows =
    nextAfterRowid === null
      ? Number(
          (
            sqlite
              .prepare(`SELECT COUNT(*) AS cnt FROM "${table}" WHERE ${backupRowWhere(table)}`)
              .get() as { cnt: number }
          ).cnt,
        )
      : undefined;
  return { ok: true as const, table, rows: out, nextAfterRowid, tableRows };
}

export const ExportFileInput = z.object({
  /** A stored file's key, as the backup lists it. */
  key: z
    .string()
    .min(1)
    .max(500)
    .refine((k) => !k.includes("..") && !k.startsWith("/") && !k.includes("\\"), "Invalid key"),
});

/**
 * One stored file for `pnpm run backup` (BACKUP_TOKEN works), so a backup gets the files with the
 * same token as the database instead of a Cloudflare login (#911). Only a key a record of this
 * business names is served (STORED_FILES_SQL); any other key, or another business's `b/…` key,
 * answers 404.
 *
 * A file kept in the database comes back as its bytes. A file in R2 comes back as
 * `{ storedIn: "bucket" }`: the route streams it from the FILES bucket under this business's own
 * prefix (src/routes/api/admin/export-file.ts), as a project file can be bigger than the 32 MiB one
 * Durable Object call may return.
 */
export const exportFile = defineOp({
  access: "admin",
  backupToken: true,
  input: ExportFileInput,
  run: async ({ sqlite, storage }, { key }) => {
    const known = sqlite
      .prepare(`SELECT 1 FROM (${STORED_FILES_SQL}) WHERE key = ? LIMIT 1`)
      .get(key);
    if (!known) throw new OpError(404, "No stored file has that key");
    const inDatabase = sqlite.prepare("SELECT 1 FROM file_blobs WHERE key = ? LIMIT 1").get(key);
    if (!inDatabase) return { ok: true as const, key, storedIn: "bucket" as const };
    const stored = await storage.get(key);
    if (!stored) throw new OpError(404, "No stored file has that key");
    const bytes =
      stored.body instanceof Uint8Array
        ? stored.body
        : new Uint8Array(await new Response(stored.body).arrayBuffer());
    return { ok: true as const, key, storedIn: "database" as const, bytes };
  },
});
