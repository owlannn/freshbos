import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { localDatabasePath } from "./node-sqlite";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bosbooks-db-path-"));
  dirs.push(dir);
  return dir;
};

describe("the local database file", () => {
  it("is bosbooks.sqlite in a new data folder", () => {
    const dir = tempDir();
    expect(localDatabasePath(dir)).toBe(path.join(dir, "bosbooks.sqlite"));
  });

  it("keeps using freshbos.sqlite, its name before the rename, when only it exists", () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "freshbos.sqlite"), "");
    expect(localDatabasePath(dir)).toBe(path.join(dir, "freshbos.sqlite"));
    writeFileSync(path.join(dir, "bosbooks.sqlite"), "");
    expect(localDatabasePath(dir)).toBe(path.join(dir, "bosbooks.sqlite"));
  });
});
