/**
 * Names of off-site backup folders under `<prefix>backups/`. New backups are `bosbooks-<time>`;
 * backups made before the rename are `freshbos-<time>`. Both are listed, kept and restored, and
 * ordered by their time, not by name, so retention keeps the newest whatever their prefix.
 */

/** Prefix of the folders new backups write. */
export const BACKUP_FOLDER_PREFIX = "bosbooks-";
/** Prefixes of backup folders BosBooks reads: the current one and the one from before the rename. */
export const BACKUP_FOLDER_PREFIXES = [BACKUP_FOLDER_PREFIX, "freshbos-"] as const;

/** Safe folder name under `<prefix>backups/`: one path segment starting with a backup prefix. */
export const VALID_BACKUP_FOLDER = /^(?:bosbooks|freshbos)-[A-Za-z0-9._-]+$/;

/** The folder name for a backup started at `time`. */
export function backupFolderFor(time: number | Date): string {
  return `${BACKUP_FOLDER_PREFIX}${new Date(time).toISOString().replaceAll(/[:.]/g, "-")}`;
}

/** The part of a folder name (or path ending in it) after its backup prefix, or null. */
export function backupFolderStamp(folder: string): string | null {
  const name = folder.split("/").filter(Boolean).at(-1) ?? "";
  const prefix = BACKUP_FOLDER_PREFIXES.find((p) => name.startsWith(p));
  return prefix ? name.slice(prefix.length) : null;
}

/** Orders backup folder names or paths oldest first by their time (ties by full name). */
export function compareBackupFolders(a: string, b: string): number {
  const byStamp = (backupFolderStamp(a) ?? "").localeCompare(backupFolderStamp(b) ?? "");
  return byStamp || a.localeCompare(b);
}
