/**
 * The dev server (reachable through a quick tunnel) must not serve the command-line tools' local
 * database, FreshBooks token or backups, while the app's own files stay reachable.
 */
import { matchesGlob } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { devServerDeniedFiles } from "./dev-server-files";

const root = "/home/acme/freshbos";
/** Whether Vite would refuse the file (it matches each entry against the full path, or its name). */
const denied = (file: string, checkout = root) =>
  devServerDeniedFiles(`${checkout}/`).some(
    (pattern) =>
      matchesGlob(file, pattern) ||
      (!pattern.includes("/") && matchesGlob(file.split("/").at(-1)!, pattern)),
  );

describe("files the dev server refuses", () => {
  it("refuses the local database, FreshBooks token and backups", () => {
    for (const file of [
      `${root}/data/bosbooks.sqlite`,
      `${root}/data/freshbos.sqlite`,
      `${root}/data/freshbooks-token.json`,
      `${root}/data/freshbooks/raw/clients.json`,
      `${root}/data/backups/pre-import-2026.sqlite`,
      `${root}/backups/bosbooks-2026-01-01/database.sql`,
      `${root}/backups/freshbos-2026-01-01/database.sql`,
      `${root}/.env`,
      `${root}/freshbos.sqlite-wal`,
    ])
      expect(denied(file), file).toBe(true);
  });

  it("keeps serving the app's own files", () => {
    for (const file of [
      `${root}/src/routes/api/backups/download.ts`,
      `${root}/src/client/main.tsx`,
      `${root}/public/favicon.svg`,
    ])
      expect(denied(file), file).toBe(false);
    // A checkout that sits inside a folder named "data".
    expect(denied("/srv/data/freshbos/src/client/main.tsx", "/srv/data/freshbos")).toBe(false);
  });
});
