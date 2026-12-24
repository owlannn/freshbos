/**
 * Receipt scanning (/api/expenses/scan-receipt): reads an uploaded receipt and returns the fields to
 * prefill a new expense with. Nothing is saved: the member reviews the form and creates the expense.
 * When AI is off (or the receipt can't be read) it answers `{ scanned: false, reason }` with 200, so
 * the form just stays empty for manual entry. See src/server/ai/receipt-scan.ts.
 */
import { assertFileAllowed } from "./domain-files";
import { requireInboxFile } from "./document-inbox";
import { isBillDocument } from "./document-attachments";
import { z } from "zod";
import { suggestExpenseCategory } from "../ai/categorize";
import {
  MAX_SCAN_BYTES,
  resolveReceiptScanConfig,
  scanBill,
  scanProblemFor,
  scanReceipt,
  TOO_LARGE_TO_SCAN,
} from "../ai/receipt-scan";
import { rateLimit } from "../services/auth-store";
import { scopedExpensesSql } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

export const ScanReceiptInput = z.object({
  fileSourceId: z.string().trim().min(1).max(300),
});

/**
 * Scans a member may start in an hour (each is a paid model call): far more than a person files by
 * hand, and receipts emailed in or imported aren't counted here.
 */
export const SCAN_RATE_LIMIT = 120;
const SCAN_RATE_WINDOW_MS = 60 * 60 * 1000;

async function readBounded(
  body: Uint8Array | ReadableStream,
  maxBytes: number,
): Promise<Uint8Array | null> {
  if (body instanceof Uint8Array) return body.byteLength > maxBytes ? null : body;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * The stored file, if this member may read it: a file attached to someone else's expense is hidden
 * from employees (who only see their own expenses), like the expense itself.
 */
function scopedFile(ctx: OpContext, fileSourceId: string) {
  const row = ctx.sqlite.prepare("SELECT * FROM files WHERE source_id = ?").get(fileSourceId) as
    | Record<string, unknown>
    | undefined;
  if (!row) throw new OpError(404, "File not found");
  // Invoice/estimate attachments need that document's permissions, receipts the expense's scope.
  assertFileAllowed(ctx, fileSourceId, "read");
  const own = scopedExpensesSql(ctx, "e");
  if (own) {
    const foreign = ctx.sqlite
      .prepare(
        `SELECT 1 FROM expense_attachments ea JOIN expenses e ON e.source_id = ea.expense_source_id
         WHERE ea.file_source_id = ? AND NOT (${own.clause}) LIMIT 1`,
      )
      .get(fileSourceId, ...own.params);
    if (foreign) throw new OpError(404, "File not found");
  }
  return row;
}

/** GET-like status for the expense form: is scanning available? */
export const scanStatus = defineOp({
  access: "session",
  run: (ctx) => {
    const { config, problem } = resolveReceiptScanConfig(ctx.db);
    return {
      available: Boolean(config) && !problem,
      reason: problem,
      provider: config?.provider ?? null,
      model: config?.model ?? null,
    };
  },
});

type LoadScanResult =
  | { ok: true; file: { bytes: Uint8Array; mediaType: string; filename: string } }
  | { ok: false; reason: string };

/**
 * Checks access, availability, media type, rate limit, and file size BEFORE loading file bytes
 * from storage so disabled scans or large files never read full objects into memory.
 */
async function loadScanFile(ctx: OpContext, fileSourceId: string): Promise<LoadScanResult> {
  const row = scopedFile(ctx, fileSourceId);
  const { config, problem } = resolveReceiptScanConfig(ctx.db);
  if (!config || problem) {
    return { ok: false, reason: problem ?? "Receipt scanning is off." };
  }
  const rawMediaType = String(row.media_type ?? "");
  const mediaType = rawMediaType === "image/jpg" ? "image/jpeg" : rawMediaType;
  const recordedSize = Number(row.byte_length ?? 0);
  const fileProblem = scanProblemFor(mediaType, Number.isFinite(recordedSize) ? recordedSize : 0);
  if (fileProblem) return { ok: false, reason: fileProblem };
  const actorKey = ctx.session?.userSourceId ?? "anonymous";
  if (!rateLimit(ctx.sqlite, `receipt-scan:${actorKey}`, SCAN_RATE_LIMIT, SCAN_RATE_WINDOW_MS)) {
    throw new OpError(429, "Too many scan requests. Wait a bit and try again.");
  }
  const key = typeof row.local_path === "string" && row.local_path ? row.local_path : null;
  if (!key) throw new OpError(404, "File content is missing from storage");
  if (ctx.storage.head) {
    const meta = await ctx.storage.head(key);
    if (!meta) throw new OpError(404, "File content is missing from storage");
    if (meta.size > MAX_SCAN_BYTES) return { ok: false, reason: TOO_LARGE_TO_SCAN };
  }
  const obj = await ctx.storage.get(key);
  if (!obj) throw new OpError(404, "File content is missing from storage");
  if (typeof obj.size === "number" && obj.size > MAX_SCAN_BYTES) {
    return { ok: false, reason: TOO_LARGE_TO_SCAN };
  }
  const bytes = await readBounded(obj.body, MAX_SCAN_BYTES);
  if (!bytes) return { ok: false, reason: TOO_LARGE_TO_SCAN };
  return {
    ok: true,
    file: {
      bytes,
      mediaType,
      filename: String(row.original_filename ?? ""),
    },
  };
}

/**
 * POST /api/bills/scan { fileSourceId }: reads a vendor's bill (vendor, bill number, issue and due
 * dates, total, tax, currency) to prefill New Bill. Uses receipt scanning's provider and opt-in.
 * Saves nothing. FreshBooks reads uploaded bills the same way (Bills → New Bill → Upload Bill).
 */
export const scanBillOp = defineOp({
  access: "session",
  input: ScanReceiptInput,
  run: async (ctx, { fileSourceId }) => {
    // Scanning a document from Uploads also requires access to the inbox.
    if (!isBillDocument(ctx, fileSourceId)) requireInboxFile(ctx, fileSourceId);
    const loaded = await loadScanFile(ctx, fileSourceId);
    if (!loaded.ok) return { scanned: false as const, reason: loaded.reason };
    const result = await scanBill(ctx.db, loaded.file);
    if (!result.scanned) return { scanned: false as const, reason: result.reason };
    ctx.services.recordEvent("bills.scan", "receipt-scan", {
      userSourceId: ctx.session?.userSourceId ?? null,
      fileSourceId,
      provider: result.provider,
      model: result.model,
      readTotal: Boolean(result.fields.total),
    });
    return {
      scanned: true as const,
      fields: result.fields,
      provider: result.provider,
      model: result.model,
    };
  },
});

/** POST /api/expenses/scan-receipt { fileSourceId } */
export const scan = defineOp({
  access: "session",
  input: ScanReceiptInput,
  run: async (ctx, { fileSourceId }) => {
    const loaded = await loadScanFile(ctx, fileSourceId);
    if (!loaded.ok) return { scanned: false as const, reason: loaded.reason };

    const result = await scanReceipt(ctx.db, loaded.file);
    if (!result.scanned) return { scanned: false as const, reason: result.reason };

    const f = result.fields;
    const category = await suggestExpenseCategory(ctx.db, {
      merchant: f.vendor,
      amount: f.total,
      currency: f.currency,
      date: f.date,
    });
    ctx.services.recordEvent("expenses.scanReceipt", "receipt-scan", {
      userSourceId: ctx.session?.userSourceId ?? null,
      fileSourceId,
      provider: result.provider,
      model: result.model,
      readTotal: Boolean(f.total),
    });
    return {
      scanned: true as const,
      fields: f,
      category,
      provider: result.provider,
      model: result.model,
    };
  },
});
