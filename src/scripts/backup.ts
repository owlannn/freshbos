/**
 * Back up a running BosBooks Worker (or `vp dev`): every database table and every uploaded file.
 *
 *   BACKUP_TOKEN=... pnpm run backup [--url https://books.example.com] [--dest ./backups]
 *
 * Needs the BACKUP_TOKEN or ADMIN_SEED_TOKEN secret on the Worker, and the same value in the
 * environment. BACKUP_TOKEN only reads the database and the stored files (/api/admin/export and
 * /api/admin/export-file), so it is the one to give a scheduled job; when both are set, BACKUP_TOKEN
 * is used. The URL defaults to APP_URL, then http://localhost:5173. Writes
 * `<dest>/bosbooks-<timestamp>/`:
 *   - database.sql       every table's rows (sign-in sessions and one-time tokens are left out)
 *   - manifest.json      table row counts and the time of the export
 *   - files/             every file stored in R2 (receipts, logos, attachments), by key, downloaded
 *                        with the same token. Without an R2 bucket, files live in the database and
 *                        are part of database.sql.
 *
 * The database file holds password hashes, bank credentials and Settings secrets (encrypted when
 * SETTINGS_ENCRYPTION_KEY is set): keep backups private. Restore with `pnpm run restore`.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { downloadFile, fileDestination } from "./lib/backup-download";
import { businessHeaders } from "./lib/business";
import { buildBackupSql } from "./lib/backup-file";
import type { ExportApi } from "./lib/backup-file";

function arg(name: string): string | undefined {
  const args = process.argv.slice(2);
  const i = args.indexOf(`--${name}`);
  if (i >= 0) return args[i + 1];
  return args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
}

/** BACKUP_TOKEN (export only) when set, otherwise ADMIN_SEED_TOKEN. */
function backupTokenFromEnv(env: Record<string, string | undefined>): string {
  const token = env.BACKUP_TOKEN?.trim() || env.ADMIN_SEED_TOKEN?.trim();
  if (!token)
    throw new Error(
      "Set BACKUP_TOKEN (or ADMIN_SEED_TOKEN) to the token configured on the Worker (cf workers secrets / .dev.vars).",
    );
  return token;
}

async function main() {
  const token = backupTokenFromEnv(process.env);
  const base = (arg("url") ?? process.env.APP_URL ?? "http://localhost:5173").replace(/\/+$/, "");
  const destRoot = path.resolve(
    arg("dest") ??
      process.env.BOSBOOKS_BACKUP_DIR ??
      process.env.FRESHBOS_BACKUP_DIR ??
      "./backups",
  );
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    ...businessHeaders(),
  };

  const call = async (method: "GET" | "POST", body?: unknown) => {
    const res = await fetch(`${base}/api/admin/export`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok)
      throw new Error(`${method} /api/admin/export failed (${res.status}): ${text.slice(0, 300)}`);
    return JSON.parse(text);
  };

  const backup = await buildBackupSql(
    {
      list: () => call("GET"),
      page: (table, afterRowid) =>
        call("POST", { table, afterRowid, limit: 1000 }) as ReturnType<ExportApi["page"]>,
    },
    { source: base, onProgress: (rows) => process.stdout.write(`\rExported ${rows} rows...`) },
  );
  const fileKeys = backup.r2FileKeys;
  const listing = { exportedAt: backup.exportedAt, tables: backup.tables };

  const dir = path.join(destRoot, `bosbooks-${listing.exportedAt.replaceAll(/[:.]/g, "-")}`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(path.join(dir, "database.sql"), backup.sql, { mode: 0o600 });
  await writeFile(
    path.join(dir, "manifest.json"),
    `${JSON.stringify({ source: base, ...listing, files: fileKeys.length, databaseFiles: backup.databaseFiles }, null, 2)}\n`,
  );
  const filesDir = path.join(dir, "files");
  const failed: string[] = [];
  for (const [i, key] of fileKeys.entries()) {
    process.stdout.write(`\rDownloading file ${i + 1} of ${fileKeys.length}...`);
    try {
      await downloadFile(base, headers, key, fileDestination(filesDir, key));
    } catch (err) {
      failed.push(`${key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  console.log(
    `\nBackup written to ${dir} (${backup.rows} rows in ${listing.tables.length} tables, ${fileKeys.length - failed.length} of ${fileKeys.length} files in files/${backup.databaseFiles ? `, ${backup.databaseFiles} files stored in the database and included in database.sql` : ""}).`,
  );
  if (failed.length) {
    await writeFile(path.join(dir, "missing-files.txt"), `${failed.join("\n")}\n`);
    throw new Error(
      `${failed.length} of ${fileKeys.length} files couldn't be downloaded (listed in missing-files.txt). The database part of the backup is complete.`,
    );
  }
}

main().catch((err) => {
  console.error(`Backup failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
