/**
 * Command-line FreshBooks export -> import -> validate for clients deleted in FreshBooks whose
 * live records stay in the books. All data is fictional.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createDatabase } from "../db/client";
import {
  createFakeFreshBooks,
  FAKE_ACCOUNT_ID,
  FAKE_BUSINESS_ID,
} from "../server/freshbooks/fake-freshbooks";

let dir: string;
const saved = { argv: process.argv, env: { ...process.env }, exitCode: process.exitCode };

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "freshbos-cli-deleted-clients-"));
  process.env.DATABASE_URL = path.join(dir, "freshbos.sqlite");
  process.env.FRESHBOS_DATA_DIR = path.join(dir, "data");
  process.env.FRESHBOOKS_CLIENT_ID = "cli-client-id";
  process.env.FRESHBOOKS_CLIENT_SECRET = "cli-client-secret";
  process.env.FRESHBOOKS_REDIRECT_URI = "https://example.com/cb";
  process.env.FRESHBOOKS_ACCOUNT_ID = FAKE_ACCOUNT_ID;
  process.env.FRESHBOOKS_BUSINESS_ID = String(FAKE_BUSINESS_ID);
  process.exitCode = undefined;
});

afterEach(() => {
  process.argv = saved.argv;
  process.env = { ...saved.env };
  process.exitCode = saved.exitCode;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function setupFake(options: Parameters<typeof createFakeFreshBooks>[0] = {}) {
  const fb = createFakeFreshBooks({
    clientId: "cli-client-id",
    clientSecret: "cli-client-secret",
    perPage: 50,
    ...options,
  });
  const token = `fake-cli-token-${crypto.randomUUID()}`;
  fb.state.accessTokens.add(token);
  process.env.FRESHBOOKS_ACCESS_TOKEN = token;
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl = input instanceof Request ? input.url : String(input);
    const rewritten = rawUrl.replace(/^https:\/\/api\.freshbooks\.com/, "http://fake.freshbooks");
    return fb.fetch(rewritten, init);
  });
  return fb;
}

async function runScript(
  script:
    | "./export-freshbooks"
    | "./download-freshbooks-files"
    | "./import-snapshot"
    | "./validate-migration",
  ...args: string[]
) {
  process.argv = ["node", `${script}.ts`, ...args];
  process.exitCode = undefined;
  vi.resetModules();
  await import(script);
  return process.exitCode;
}

function latestSnapshotDir(): string {
  const rawDir = path.join(dir, "data", "freshbooks", "raw");
  const name = readdirSync(rawDir).sort().at(-1)!;
  return path.join(rawDir, name);
}

describe("CLI freshbooks:export, freshbooks:import, freshbooks:validate with deleted clients", () => {
  it("can download files, import and validate the subset in the FreshBooks guide", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "table").mockImplementation(() => {});
    setupFake();
    const guide = readFileSync("docs/importing-from-freshbooks.md", "utf-8");
    const subset = guide.match(/--only=[\w,:]+/)![0];
    await runScript("./export-freshbooks", subset);
    expect(await runScript("./download-freshbooks-files")).toBeUndefined();
    expect(await runScript("./import-snapshot", "--no-backup")).toBeUndefined();
    expect(await runScript("./validate-migration")).toBeUndefined();
  });

  it("exports needed deleted clients as archived, leaves unused 6112 out, validates cleanly, and fails validation when a client is missing", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "table").mockImplementation(() => {});

    const fb = setupFake();
    const data = fb.state.data;
    // Add a deleted client 6120 with a live invoice and project.
    data.deleted.clients.push({
      ...data.deleted.clients[0]!,
      id: 6120,
      userid: 6120,
      organization: "Former Client Co",
      fname: "Pat",
      lname: "Former",
      email: "former@example.com",
      vis_state: 1,
    });
    data.invoices.push({
      ...data.invoices[0]!,
      id: 74010,
      invoiceid: 74010,
      invoice_number: "FB-4010",
      customerid: 6120,
      organization: "Former Client Co",
    });

    await runScript("./export-freshbooks", "--only=users,clients,invoices,projects");
    const snapDir = latestSnapshotDir();
    const manifestJson = JSON.parse(readFileSync(path.join(snapDir, "manifest.json"), "utf-8"));
    expect(manifestJson.entries.find((e: any) => e.endpointId === "clients")).toMatchObject({
      status: "ok",
    });
    const exportedClients = JSON.parse(
      readFileSync(path.join(snapDir, "clients", "records.json"), "utf-8"),
    ) as Array<{ id: number; vis_state: number }>;
    expect(exportedClients.map((c) => c.id)).toContain(6120);
    expect(exportedClients.map((c) => c.id)).not.toContain(6112);
    // Used list endpoint search[vis_state]=1, never single-client GET.
    expect(fb.calls.filter((c) => /\/users\/clients\/\d+$/.test(c.url.pathname))).toHaveLength(0);

    // Import snapshot (6113 from fake-freshbooks + 6120 added above = 2 deleted clients).
    log.mockClear();
    await runScript("./import-snapshot", "--no-backup", `--snapshot=${snapDir}`);
    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(/2 clients deleted in FreshBooks were imported as archived/i),
    );

    let { sqlite } = createDatabase(process.env.DATABASE_URL);
    expect(
      sqlite.prepare("SELECT visibility_state FROM clients WHERE source_id = '6120'").get(),
    ).toEqual({ visibility_state: 2 });
    expect(sqlite.prepare("SELECT 1 FROM clients WHERE source_id = '6112'").get()).toBeUndefined();
    sqlite.close();

    // Validate passes and counts the archived deleted client.
    const passCode = await runScript("./validate-migration");
    expect(passCode).toBeUndefined();

    // Restoring 6120 in BosBooks survives both merge and refresh CLI re-imports.
    ({ sqlite } = createDatabase(process.env.DATABASE_URL));
    sqlite.prepare("UPDATE clients SET visibility_state = 0 WHERE source_id = '6120'").run();
    sqlite.close();

    await runScript("./import-snapshot", "--no-backup", `--snapshot=${snapDir}`, "--mode=merge");
    await runScript("./import-snapshot", "--no-backup", `--snapshot=${snapDir}`, "--mode=refresh");
    ({ sqlite } = createDatabase(process.env.DATABASE_URL));
    expect(
      sqlite.prepare("SELECT visibility_state FROM clients WHERE source_id = '6120'").get(),
    ).toEqual({ visibility_state: 0 });

    // Remove 6120 to simulate an older import where the client is missing -> validate MUST fail!
    sqlite.prepare("DELETE FROM clients WHERE source_id = '6120'").run();
    sqlite
      .prepare("DELETE FROM source_records WHERE endpoint_id = 'clients' AND source_id = '6120'")
      .run();
    sqlite.close();

    const failCode = await runScript("./validate-migration");
    expect(failCode).toBe(1);

    // Re-running import in merge mode repairs the missing client!
    await runScript("./import-snapshot", "--no-backup", `--snapshot=${snapDir}`, "--mode=merge");
    ({ sqlite } = createDatabase(process.env.DATABASE_URL));
    expect(
      sqlite.prepare("SELECT visibility_state FROM clients WHERE source_id = '6120'").get(),
    ).toEqual({ visibility_state: 2 });
    sqlite.close();

    const passAgain = await runScript("./validate-migration");
    expect(passAgain).toBeUndefined();
  });

  it("skips search[vis_state]=1 when no client is missing, and finishes export when search[vis_state] is refused", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const fb = setupFake();
    // Remove any fixture referencing a deleted client so nothing is missing.
    fb.state.data.invoices = fb.state.data.invoices.filter((i) => i.customerid !== 6113);
    fb.state.data.projects = fb.state.data.projects.filter((p) => p.client_id !== 6113);

    fb.calls.length = 0;
    await runScript("./export-freshbooks", "--only=users,clients,invoices");
    expect(
      fb.calls.filter(
        (c) =>
          c.url.pathname.endsWith("/users/clients") &&
          c.url.searchParams.get("search[vis_state]") === "1",
      ),
    ).toHaveLength(0);

    // Now reference a deleted client AND refuse search[vis_state]=1 -> export still completes.
    fb.state.data.deleted.clients.push({
      ...fb.state.data.deleted.clients[0]!,
      id: 6121,
      userid: 6121,
      vis_state: 1,
    });
    fb.state.data.invoices.push({
      ...fb.state.data.invoices[0]!,
      id: 74011,
      invoiceid: 74011,
      customerid: 6121,
    });
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const rawUrl = input instanceof Request ? input.url : String(input);
      const rewritten = rawUrl.replace(/^https:\/\/api\.freshbooks\.com/, "http://fake.freshbooks");
      const url = new URL(rewritten);
      if (
        url.pathname.endsWith("/users/clients") &&
        url.searchParams.get("search[vis_state]") === "1"
      ) {
        return Promise.resolve(
          new Response(JSON.stringify({ response: { errors: [{ message: "Bad filter" }] } }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return fb.fetch(rewritten, init);
    });
    await runScript("./export-freshbooks", "--only=users,clients,invoices");
    const snap = latestSnapshotDir();
    expect(existsSync(path.join(snap, "manifest.json"))).toBe(true);
  });

  it("ignores unused deleted clients in an older snapshot and still passes validate-migration", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "table").mockImplementation(() => {});

    const snap = path.join(dir, "snapshots", "old-snap");
    const write = (ep: string, recs: unknown[]) => {
      mkdirSync(path.join(snap, ep), { recursive: true });
      writeFileSync(path.join(snap, ep, "records.json"), JSON.stringify(recs));
    };
    write("users", [
      {
        id: 1,
        identity_id: 1,
        first_name: "Jane",
        last_name: "Doe",
        email: "jane@example.com",
        business_memberships: [
          { business: { id: 10, account_id: "acct-1", name: "Acme", base_currency_code: "USD" } },
        ],
      },
    ]);
    write("clients", [
      { id: 100, userid: 100, organization: "Active Co", vis_state: 0 },
      { id: 101, userid: 101, organization: "Unused Deleted", vis_state: 1 },
      { id: 102, userid: 102, organization: "Needed Deleted", vis_state: 1 },
    ]);
    write("invoices", [
      {
        id: 500,
        invoiceid: 500,
        invoice_number: "INV-500",
        customerid: 102,
        amount: { amount: "50.00", code: "USD" },
        outstanding: { amount: "50.00", code: "USD" },
        paid: { amount: "0.00", code: "USD" },
        create_date: "2025-05-01",
        v3_status: "sent",
        status: 2,
        vis_state: 0,
        lines: [],
      },
    ]);
    const entry = (ep: string, records: number) => ({
      endpointId: ep,
      label: ep,
      path: ep,
      exportedAt: "2026-01-01T00:00:00.000Z",
      pages: 1,
      total: records,
      records,
      files: [`${ep}/records.json`],
      checksum: "x",
      status: "ok",
    });
    // Also place snapshot under data/freshbooks/raw/old-snap so validate-migration finds it.
    const rawSnap = path.join(dir, "data", "freshbooks", "raw", "old-snap");
    mkdirSync(rawSnap, { recursive: true });
    for (const ep of ["users", "clients", "invoices"]) {
      mkdirSync(path.join(rawSnap, ep), { recursive: true });
      writeFileSync(
        path.join(rawSnap, ep, "records.json"),
        readFileSync(path.join(snap, ep, "records.json")),
      );
    }
    writeFileSync(
      path.join(rawSnap, "manifest.json"),
      JSON.stringify({
        id: "old-snap",
        createdAt: "2026-01-01T00:00:00.000Z",
        accountId: "acct-1",
        businessId: "10",
        entries: [entry("users", 1), entry("clients", 3), entry("invoices", 1)],
      }),
    );

    await runScript("./import-snapshot", "--no-backup", `--snapshot=${rawSnap}`);
    const { sqlite } = createDatabase(process.env.DATABASE_URL);
    expect(
      sqlite.prepare("SELECT source_id, visibility_state FROM clients ORDER BY source_id").all(),
    ).toEqual([
      { source_id: "100", visibility_state: 0 },
      { source_id: "102", visibility_state: 2 },
    ]);
    sqlite.close();

    const code = await runScript("./validate-migration");
    expect(code).toBeUndefined();
  });
});
