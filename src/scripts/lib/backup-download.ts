/**
 * Downloading stored files for `pnpm run backup` with the backup token (/api/admin/export-file).
 */
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

/**
 * Where a stored file's key is written under `files/`. Keys come from the database, so a key that
 * would leave the folder (`..`, an absolute path) is refused rather than trusted.
 */
export function fileDestination(filesDir: string, key: string): string {
  const target = path.resolve(filesDir, key);
  if (!key || path.isAbsolute(key) || !target.startsWith(`${path.resolve(filesDir)}${path.sep}`))
    throw new Error(`Refusing to write the file key "${key}" outside the backup folder.`);
  return target;
}

export async function downloadFile(
  base: string,
  headers: Record<string, string>,
  key: string,
  dest: string,
): Promise<void> {
  const res = await fetch(`${base}/api/admin/export-file?key=${encodeURIComponent(key)}`, {
    headers,
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => "");
    throw new Error(`${res.status} ${text.slice(0, 200)}`);
  }
  await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
  const partial = `${dest}.partial`;
  try {
    await pipeline(
      Readable.fromWeb(res.body as NodeReadableStream),
      createWriteStream(partial, { mode: 0o600 }),
    );
    await rename(partial, dest);
  } catch (err) {
    await rm(partial, { force: true });
    throw err;
  }
}
