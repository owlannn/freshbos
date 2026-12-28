import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createDatabase } from "../../db/client";
import { recordSourceExport } from "../../importers/records";

let dir: string;
const originalCwd = process.cwd();
const saved = { argv: process.argv, env: { ...process.env } };

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "freshbos-config-dotenv-"));
  process.exitCode = undefined;
});

afterEach(() => {
  process.chdir(originalCwd);
  process.argv = saved.argv;
  process.env = { ...saved.env };
  process.exitCode = undefined;
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("CLI config dotenv loading", () => {
  it("loads .env without printing dotenv's banner so --json output stays valid JSON", async () => {
    const dbPath = path.join(dir, "books.sqlite");
    const { sqlite } = createDatabase(dbPath);
    recordSourceExport(
      sqlite,
      { id: "exp-1", createdAt: "2026-01-15T00:00:00.000Z", accountId: "a1", businessId: "b1" },
      { id: "exp-1", createdAt: "2026-01-15T00:00:00.000Z", entries: [] },
    );
    sqlite.close();

    writeFileSync(
      path.join(dir, ".env"),
      `DATABASE_URL=${dbPath}\nBOSBOOKS_DATA_DIR=${path.join(dir, "data")}\n`,
    );
    delete process.env.DATABASE_URL;
    delete process.env.BOSBOOKS_DATA_DIR;
    process.chdir(dir);

    const logged: string[] = [];
    const stderr: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      stderr.push(args.map(String).join(" "));
    });
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    vi.spyOn(console, "table").mockImplementation(() => {});

    // 1. Direct config import should still read .env, silently (nothing on stdout or stderr).
    vi.resetModules();
    const { getConfig } = await import("./config");
    const cfg = await getConfig();
    expect(cfg.databaseUrl).toBe(dbPath);
    expect(logged).toEqual([]);
    expect(stderr.join("")).not.toContain("injected env");

    // 2. compare-freshbooks-reports --json produces pure parseable JSON and no dotenv noise.
    logged.length = 0;
    stderr.length = 0;
    process.argv = ["node", "compare-freshbooks-reports.ts", "--json"];
    vi.resetModules();
    await import("../compare-freshbooks-reports");
    expect(logged.join("\n")).not.toContain("injected env");
    expect(stderr.join("")).not.toContain("injected env");
    expect(() => JSON.parse(logged.join("\n"))).not.toThrow();

    // 3. validate-migration prints no dotenv noise.
    logged.length = 0;
    stderr.length = 0;
    process.argv = ["node", "validate-migration.ts"];
    vi.resetModules();
    await import("../validate-migration");
    expect(logged.join("\n")).not.toContain("injected env");
    expect(stderr.join("")).not.toContain("injected env");
  });
});
