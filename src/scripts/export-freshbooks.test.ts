import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { SnapshotManifest } from "../shared/types";

let dir: string;
const saved = { argv: process.argv, env: { ...process.env } };

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "freshbos-export-"));
  process.env.BOSBOOKS_DATA_DIR = path.join(dir, "data");
  process.env.FRESHBOOKS_ACCESS_TOKEN = "test-token";
  delete process.env.FRESHBOOKS_ACCOUNT_ID;
  delete process.env.FRESHBOOKS_BUSINESS_ID;
  delete process.env.FRESHBOOKS_BUSINESS_UUID;
  process.exitCode = undefined;
});

afterEach(() => {
  process.argv = saved.argv;
  process.env = { ...saved.env };
  process.exitCode = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function json(body: unknown, status = 200) {
  // No statusText: matches HTTP/2 responses from Node fetch against live FreshBooks.
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function runExport(fetchImpl: typeof fetch): Promise<{
  manifest: SnapshotManifest;
  exportDir: string;
}> {
  vi.stubGlobal("fetch", fetchImpl);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  process.argv = ["node", "export-freshbooks.ts", "--only=invoices,invoicePaymentOptions"];
  vi.resetModules();
  await import("./export-freshbooks");
  const rawDir = path.join(process.env.BOSBOOKS_DATA_DIR!, "freshbooks", "raw");
  const exportId = readdirSync(rawDir).sort().at(-1)!;
  const exportDir = path.join(rawDir, exportId);
  const manifest = JSON.parse(
    readFileSync(path.join(exportDir, "manifest.json"), "utf-8"),
  ) as SnapshotManifest;
  return { manifest, exportDir };
}

function makeUsersMeResponse() {
  return json({
    response: {
      id: 501,
      business_memberships: [
        {
          role: "owner",
          business: {
            id: 77,
            name: "Acme Inc.",
            account_id: "AbC1",
            business_uuid: "uuid-77",
          },
        },
      ],
    },
  });
}

describe("export-freshbooks invoicePaymentOptions 404 handling", () => {
  it("treats HTTP 404 (even without 'Not Found' statusText) as an invoice with no payment options", async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/auth/api/v1/users/me") return makeUsersMeResponse();
      if (url.pathname === "/accounting/account/AbC1/invoices/invoices") {
        return json({
          response: {
            result: {
              invoices: [
                { id: 101, invoiceid: 101, invoice_number: "INV-101" },
                { id: 102, invoiceid: 102, invoice_number: "INV-102" },
              ],
              page: 1,
              pages: 1,
              per_page: 100,
              total: 2,
            },
          },
        });
      }
      if (url.pathname === "/payments/account/AbC1/invoice/101/payment_options") {
        return json({
          payment_options: { entity_id: "101", gateway_name: "stripe", has_credit_card: true },
        });
      }
      if (url.pathname === "/payments/account/AbC1/invoice/102/payment_options") {
        return json({ error: "Invoice has no payment options" }, 404);
      }
      throw new Error(`Unexpected URL: ${url.toString()}`);
    };

    const { manifest, exportDir } = await runExport(fetchImpl);
    const entry = manifest.entries.find((e) => e.endpointId === "invoicePaymentOptions")!;
    expect(entry.status).toBe("ok");
    expect(entry.error).toBeUndefined();
    expect(entry.records).toBe(1);

    const records = JSON.parse(
      readFileSync(path.join(exportDir, "invoicePaymentOptions", "records.json"), "utf-8"),
    ) as Array<Record<string, unknown>>;
    expect(records).toHaveLength(1);
    expect(records[0]!.parentSourceId).toBe("101");
  });

  it("still marks invoicePaymentOptions failed on a non-404 error, even for an invoice whose id is 404", async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/auth/api/v1/users/me") return makeUsersMeResponse();
      if (url.pathname === "/accounting/account/AbC1/invoices/invoices") {
        return json({
          response: {
            result: {
              invoices: [{ id: 404, invoiceid: 404, invoice_number: "INV-404" }],
              page: 1,
              pages: 1,
              per_page: 100,
              total: 1,
            },
          },
        });
      }
      if (url.pathname === "/payments/account/AbC1/invoice/404/payment_options") {
        return json({ error: "Forbidden" }, 403);
      }
      throw new Error(`Unexpected URL: ${url.toString()}`);
    };

    const { manifest } = await runExport(fetchImpl);
    const entry = manifest.entries.find((e) => e.endpointId === "invoicePaymentOptions")!;
    expect(entry.status).toBe("failed");
    expect(entry.error).toContain("403");
  });
});
