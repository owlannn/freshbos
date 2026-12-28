/**
 * Setup status while an existing install upgrades: an install that has an owner never reports
 * `needsSetup: true` and never accepts first-run setup, not while the business's sign-in data is
 * still being copied to the directory, not while the directory can't be reached, and not while a
 * deploy resets the Durable Object. When the answer can't be known yet it is a retryable 503.
 *
 * The installs are made the way older versions kept them: sign-in data in the business database's
 * own tables (Better Auth's, before the directory), or the older `auth_credentials` table only
 * (before Better Auth), and a new, empty directory on the first start of this version.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { IDENTITY_TABLES } from "../directory/schema";
import { createTestDirectory } from "../directory/test-directory";
import type { TestDirectory } from "../directory/test-directory";
import { directoryClient, invokeDirectory } from "../directory/service";
import { prepareSetupCode } from "./setup";

type App = ReturnType<typeof createTestApp>;
type Database = { db: App["db"]; sqlite: App["sqlite"] };

const closers: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (closers.length) closers.pop()!();
});

let ipCounter = 0;
const ip = () => ({ "cf-connecting-ip": `198.51.100.${(ipCounter++ % 250) + 1}` });

const ANOTHER_OWNER = {
  firstName: "Sam",
  lastName: "Lee",
  email: "sam@example.com",
  password: "another-horse-battery",
};

/** The directory, as this business reaches it: `down` makes every call fail (not reachable yet). */
function reachable(directory: TestDirectory) {
  const state = { down: false };
  const copy = <T>(v: T): T => (v === undefined ? v : structuredClone(v));
  const client = directoryClient(async (method, args) => {
    if (state.down) throw new Error("Directory is starting");
    return copy(await invokeDirectory(directory.service, method, copy(args)));
  });
  return { directory: { ...directory, client }, state };
}

/**
 * An install of a version before the directory, with its owner: identity in the business's own
 * tables. `shape: "auth_credentials"` is older still: only a password hash in `auth_credentials`.
 */
async function olderInstall(shape: "better-auth" | "auth_credentials"): Promise<Database> {
  const built = createTestApp();
  const res = await built.request(
    "POST",
    "/api/setup",
    { business: TEST_BUSINESS, owner: TEST_OWNER },
    ip(),
  );
  expect(res.status).toBe(200);
  const { sqlite } = built;
  const source = built.directory.sqlite;
  sqlite.transaction(() => {
    for (const table of [...IDENTITY_TABLES].reverse())
      sqlite.prepare(`DELETE FROM "${table}"`).run();
    if (shape === "better-auth") {
      for (const table of IDENTITY_TABLES)
        for (const full of source.prepare(`SELECT * FROM "${table}"`).all() as Array<
          Record<string, unknown>
        >) {
          const { business_id: _b, ...row } = full;
          const cols = Object.keys(row);
          sqlite
            .prepare(
              `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
            )
            .run(...cols.map((c) => row[c] as never));
        }
      sqlite
        .prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('better_auth_secret', ?)")
        .run(built.directory.service.meta("better_auth_secret"));
    } else {
      const { user_id, password } = source
        .prepare("SELECT user_id, password FROM auth_account WHERE provider_id = 'credential'")
        .get() as { user_id: string; password: string };
      sqlite
        .prepare(
          "INSERT INTO auth_credentials (user_source_id, password_hash, updated_at) VALUES (?, ?, ?)",
        )
        .run(user_id, password, new Date().toISOString());
    }
  })();
  built.directory.sqlite.close();
  closers.push(() => sqlite.close());
  return { db: built.db, sqlite };
}

/** This version's first start on `database`, with a new directory that isn't reachable yet. */
function upgrade(database: Database, directory: TestDirectory = createTestDirectory()) {
  closers.push(() => directory.sqlite.close());
  const flaky = reachable(directory);
  flaky.state.down = true;
  const app = createTestApp({}, { database, directory: flaky.directory });
  return { app, state: flaky.state, directory };
}

const setupAttempt = (app: App) =>
  app.request(
    "POST",
    "/api/setup",
    { business: { ...TEST_BUSINESS, name: "Other Co." }, owner: ANOTHER_OWNER },
    ip(),
  );

/** The one-time setup code is printed with console.warn; none may be printed for an owned install. */
function watchSetupCodes() {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  return () =>
    warn.mock.calls.filter((args) => String(args[0]).includes("one-time setup code")).length;
}

describe("setup status while an existing install upgrades", { timeout: 30_000 }, () => {
  for (const shape of ["better-auth", "auth_credentials"] as const) {
    it(`never reports needsSetup for an install that kept sign-in data in ${shape}`, async () => {
      const database = await olderInstall(shape);
      const codes = watchSetupCodes();
      const { app, state } = upgrade(database);

      // The object's start-up: registering with the directory (and copying sign-in data) fails.
      await expect(app.services.identity.registration()).rejects.toThrow();
      await prepareSetupCode(app.services);

      const status = await app.request("GET", "/api/setup/status");
      expect(status.status).toBe(200);
      expect(status.json.needsSetup).toBe(false);
      expect(status.json.setupCodeRequired).toBe(false);
      const session = await app.request("GET", "/api/auth/session");
      expect(session.json.needsSetup).toBe(false);
      expect((await setupAttempt(app)).status).toBe(409);

      // The directory comes up: still set up, the copy happens, and the owner signs in.
      state.down = false;
      expect((await app.request("GET", "/api/setup/status")).json.needsSetup).toBe(false);
      expect((await setupAttempt(app)).status).toBe(409);
      const login = await app.request(
        "POST",
        "/api/auth/login",
        { identifier: TEST_OWNER.email, password: TEST_OWNER.password },
        { ...ip(), Origin: "https://books.example.com" },
      );
      expect(login.status).toBe(200);
      expect(codes()).toBe(0);
      app.close();
    });
  }

  it("answers a retryable 503, not needsSetup, when it can't tell yet", async () => {
    // An install made by a version with the directory: the owner's password is only there.
    const database = await olderInstall("better-auth");
    const first = upgrade(database);
    first.state.down = false;
    await first.app.services.identity.registration();
    for (const table of [...IDENTITY_TABLES].reverse())
      database.sqlite.prepare(`DELETE FROM "${table}"`).run();
    database.sqlite.prepare("DELETE FROM auth_credentials").run();

    // The next deploy: the directory can't be reached for a moment.
    const codes = watchSetupCodes();
    const flaky = reachable(first.directory);
    flaky.state.down = true;
    const app = createTestApp({}, { database, directory: flaky.directory });
    await prepareSetupCode(app.services).catch(() => {});

    const status = await app.request("GET", "/api/setup/status");
    expect(status.status).toBe(503);
    expect(status.headers.get("Retry-After")).toBe("5");
    expect(status.json.needsSetup).toBeUndefined();
    expect((await app.request("GET", "/api/auth/session")).status).toBe(503);
    expect((await setupAttempt(app)).status).toBe(503);

    flaky.state.down = false;
    const after = await app.request("GET", "/api/setup/status");
    expect(after.status).toBe(200);
    expect(after.json.needsSetup).toBe(false);
    expect((await setupAttempt(app)).status).toBe(409);
    expect(codes()).toBe(0);
    app.close();
  });

  it("answers a retryable 503 instead of a 500 while a deploy resets the object", async () => {
    const app = createTestApp();
    closers.push(() => app.close());
    expect(
      (
        await app.request(
          "POST",
          "/api/setup",
          { business: TEST_BUSINESS, owner: TEST_OWNER },
          ip(),
        )
      ).status,
    ).toBe(200);
    app.setCookie("");

    // One reset: a read is tried again and answers.
    app.backend.resetCalls = 1;
    const retried = await app.request("GET", "/api/setup/status");
    expect(retried.status).toBe(200);
    expect(retried.json.needsSetup).toBe(false);

    // Still resetting: 503 with Retry-After.
    app.backend.resetCalls = 2;
    const busy = await app.request("GET", "/api/setup/status");
    expect(busy.status).toBe(503);
    expect(busy.headers.get("Retry-After")).toBe("5");

    // A change isn't tried twice: it may have run.
    app.backend.resetCalls = 1;
    expect((await setupAttempt(app)).status).toBe(503);
    expect(app.backend.resetCalls).toBe(0);
  });
});
