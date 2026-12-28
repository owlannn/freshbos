/**
 * POST /api/clients/:sourceId/merge { duplicateSourceId }: merges a duplicate client into this one.
 *
 * FreshBooks has no merge button: its help tells you to move every invoice, recurring template,
 * retainer, credit, expense, estimate, time entry and project from the duplicate to the original one
 * by one, then delete the duplicate ("How do I merge two duplicate client profiles?",
 * https://support.freshbooks.com/hc/en-us/articles/217181797). This does the same in one step:
 *
 * - Every record of the duplicate moves to the client you keep: invoices, estimates, payments,
 *   credits, expenses, mileage trips, time, projects, retainers, recurring templates, checkout
 *   orders, comments, sent emails, journal lines and other linked records. Their stored FreshBooks
 *   client id moves too.
 * - Team members' Client Access (and the team default) that names the duplicate names the kept
 *   client instead.
 * - Contacts move (an address the kept client already has is not added twice). The duplicate's own
 *   email becomes a contact, so the people who used it still get documents and can still sign in.
 * - Client portal access moves: the client's invited team, open sessions and sign-in links.
 * - Saved cards and bank accounts move: the kept client has both clients' (#1252). Its default
 *   stays the default, or the duplicate's becomes it when it had none.
 * - The duplicate's draft invoices and estimates take the kept client's name, address, tax number
 *   and email, as if they had been written for it. Sent documents keep what they were issued with.
 * - The duplicate is deleted (it stays in Deleted, marked as merged, and can't be merged again),
 *   balances are worked out again, and the merge is written to the activity log.
 *
 * All in one database transaction: either everything moves or nothing does. Owners and admins only.
 * The kept client's profile (name, address, currency, language) is left as it is.
 */
import { readdressDocuments } from "../repositories/document-client";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { clientContacts, clients, estimates, invoices } from "../../db/schema";
import {
  defaultClientAccess,
  normalizeClientAccess,
  remapClientAccess,
} from "../../shared/client-access";
import { creditRefunds } from "../../shared/credits";
import { isRecord } from "../app-helpers";
import { getSavedCard } from "../payments/saved-cards";
import { financialLockDate } from "../repositories/lock-date";
import { inTransaction, recomputeClientBalances } from "../repositories/resources";
import { moveClientPortalRows } from "../services/client-portal-store";
import { businessDate, readSettings, writeSettingsSection } from "../settings-store";
import { clientDisplayName } from "./client-portal";
import { sessionOf } from "./domain-shared";
import { assertVisible } from "./record-scope";
import { POSSIBLE_DUPLICATES } from "./stripe";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

export const MergeClientsBody = z.object({ duplicateSourceId: z.string().min(1).max(200) });
export const MergeClientsInput = MergeClientsBody.extend({ sourceId: z.string().min(1).max(200) });
export const DismissDuplicatesInput = z.object({ sourceId: z.string().min(1).max(200) });

/**
 * Tables whose rows belong to a client through `client_source_id`, with what each is called in the
 * result. Contacts, the saved card and the portal team are handled on their own.
 */
export const CLIENT_LINKED_TABLES = [
  ["invoices", "invoices"],
  ["estimates", "estimates"],
  ["payments", "payments"],
  ["credit_notes", "credits"],
  ["expenses", "expenses"],
  ["time_entries", "timeEntries"],
  ["projects", "projects"],
  ["retainers", "retainers"],
  ["recurring_profiles", "recurringTemplates"],
  ["online_payment_orders", "paymentOrders"],
  ["document_comments", "comments"],
  ["sent_emails", "emails"],
  ["notification_emails", "notificationEmails"],
  ["journal_entry_details", "journalLines"],
  ["business_resources", "otherRecords"],
  ["mileage_trips", "mileageTrips"],
  ["other_incomes", "otherIncome"],
] as const;

/** Keys FreshBooks-shaped raw records use for the client id. */
const RAW_CLIENT_KEYS = ["customerid", "clientid", "client_id"] as const;

/** Keys JSON templates and drafts use for the client id. */
const JSON_CLIENT_KEYS = ["clientSourceId", "client_source_id"] as const;

type ClientRow = typeof clients.$inferSelect;
type Counts = Record<string, number>;

const lc = (v: unknown) =>
  String(v ?? "")
    .trim()
    .toLowerCase();

function changes(result: unknown): number {
  return Number((result as { changes?: number } | undefined)?.changes ?? 0);
}

function hasColumn(ctx: OpContext, table: string, column: string): boolean {
  const cols = ctx.sqlite.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
  return cols.some((c) => c.name === column);
}

function requireClient(ctx: OpContext, sourceId: string, what: string): ClientRow {
  const client = ctx.db.select().from(clients).where(eq(clients.sourceId, sourceId)).get();
  if (!client || client.visibilityState === 1) throw new OpError(404, `${what} not found`);
  assertVisible(ctx, "clients", client);
  return client;
}

/** The kept client's stored id the way FreshBooks-shaped records hold it (a number when it is one). */
function rawIdJson(sourceId: string): string {
  return /^\d+$/.test(sourceId) && Number.isSafeInteger(Number(sourceId))
    ? sourceId
    : JSON.stringify(sourceId);
}

/**
 * Team members' Client Access (and the team default) that names the duplicate names the kept
 * client instead (src/shared/client-access.ts remapClientAccess), so a member limited to the
 * duplicate keeps seeing its records once they're on the kept client. Returns the members changed.
 */
function moveClientAccess(ctx: OpContext, keep: ClientRow, dup: ClientRow): number {
  const changed = new Set<string>();
  // A pending invite's cap (clientAccessCap: what its inviter could see) is remapped the same way,
  // or an invite capped at "all except the duplicate" would see it once it's merged.
  for (const key of ["clientAccess", "clientAccessCap"] as const) {
    for (const table of ["users", "memberships"] as const) {
      const rows = ctx.sqlite
        .prepare(
          `SELECT id, raw_json FROM "${table}"
           WHERE json_valid(raw_json) AND json_type(raw_json, '$.${key}') = 'object'`,
        )
        .all() as Array<{ id: number; raw_json: string }>;
      for (const row of rows) {
        const raw = JSON.parse(row.raw_json) as Record<string, unknown>;
        const next = remapClientAccess(
          normalizeClientAccess(raw[key]),
          dup.sourceId,
          keep.sourceId,
        );
        if (!next) continue;
        ctx.sqlite
          .prepare(
            `UPDATE "${table}" SET raw_json = json_set(raw_json, '$.${key}', json(?)) WHERE id = ?`,
          )
          .run(JSON.stringify(next), row.id);
        changed.add(String(raw.email ?? `${table}:${row.id}`).toLowerCase());
      }
    }
  }
  const teamDefault = remapClientAccess(
    defaultClientAccess(readSettings(ctx.db)),
    dup.sourceId,
    keep.sourceId,
  );
  if (teamDefault) writeSettingsSection(ctx.db, "team", { defaultClientAccess: teamDefault });
  return changed.size;
}

/** Rewrites client ids stored inside a JSON template or draft column (`clientSourceId`). */
function moveJsonClientField(
  ctx: OpContext,
  table: "recurring_expenses" | "expense_drafts",
  column: "template_json" | "fields_json",
  keepId: string,
  dupId: string,
  now?: string,
): number {
  const { sqlite } = ctx;
  const rows = sqlite
    .prepare(
      `SELECT id, "${column}" AS payload FROM "${table}"
       WHERE json_valid("${column}")
         AND (CAST(json_extract("${column}", '$.clientSourceId') AS TEXT) = ?
           OR CAST(json_extract("${column}", '$.client_source_id') AS TEXT) = ?)`,
    )
    .all(dupId, dupId) as Array<{ id: number; payload: string }>;
  let moved = 0;
  for (const row of rows) {
    const obj = JSON.parse(row.payload) as Record<string, unknown>;
    let changed = false;
    for (const key of JSON_CLIENT_KEYS) {
      if (obj[key] !== undefined && obj[key] !== null && String(obj[key]) === dupId) {
        obj[key] = keepId;
        changed = true;
      }
    }
    if (!changed) continue;
    if (now && hasColumn(ctx, table, "updated_at")) {
      sqlite
        .prepare(`UPDATE "${table}" SET "${column}" = ?, updated_at = ? WHERE id = ?`)
        .run(JSON.stringify(obj), now, row.id);
    } else {
      sqlite
        .prepare(`UPDATE "${table}" SET "${column}" = ? WHERE id = ?`)
        .run(JSON.stringify(obj), row.id);
    }
    moved += 1;
  }
  return moved;
}

function moveContacts(ctx: OpContext, keep: ClientRow, dup: ClientRow): number {
  const existing = ctx.db
    .select()
    .from(clientContacts)
    .where(eq(clientContacts.clientSourceId, keep.sourceId))
    .all();
  const emails = new Set([lc(keep.email), ...existing.map((c) => lc(c.email))].filter(Boolean));
  const ids = new Set(existing.map((c) => c.sourceId).filter(Boolean));
  const dupRestricted = isRecord(dup.rawJson) && dup.rawJson.portalRestricted === true;
  const dupEmail = lc(dup.email);
  let moved = 0;
  for (const contact of ctx.db
    .select()
    .from(clientContacts)
    .where(eq(clientContacts.clientSourceId, dup.sourceId))
    .all()) {
    const email = lc(contact.email);
    if (email && emails.has(email)) continue; // already on the kept client
    let sourceId = contact.sourceId;
    if (sourceId && ids.has(sourceId))
      sourceId = `${sourceId}-merged-${crypto.randomUUID().slice(0, 8)}`;
    const contactRaw = isRecord(contact.rawJson) ? contact.rawJson : {};
    const keepRestricted =
      contactRaw.portalRestricted === true ||
      (dupRestricted && Boolean(email) && email === dupEmail);
    ctx.db
      .update(clientContacts)
      .set({
        clientSourceId: keep.sourceId,
        sourceId,
        isPrimary: false,
        ...(keepRestricted && contactRaw.portalRestricted !== true
          ? { rawJson: { ...contactRaw, portalRestricted: true } }
          : {}),
      })
      .where(eq(clientContacts.id, contact.id))
      .run();
    if (email) emails.add(email);
    if (sourceId) ids.add(sourceId);
    moved += 1;
  }
  // Whatever stayed behind was already on the kept client.
  ctx.db.delete(clientContacts).where(eq(clientContacts.clientSourceId, dup.sourceId)).run();

  // The duplicate's own address carries on as a contact.
  if (dupEmail && !emails.has(dupEmail)) {
    const sourceId = `contact-${crypto.randomUUID()}`;
    ctx.db
      .insert(clientContacts)
      .values({
        clientSourceId: keep.sourceId,
        sourceId,
        firstName: dup.firstName,
        lastName: dup.lastName,
        email: dup.email?.trim() ?? null,
        phone: dup.phone ?? dup.busPhone ?? null,
        mobilePhone: dup.mobPhone ?? null,
        isPrimary: false,
        rawJson: {
          id: sourceId,
          fname: dup.firstName ?? "",
          lname: dup.lastName ?? "",
          email: dup.email?.trim() ?? "",
          merged_from_client: dup.sourceId,
          ...(dupRestricted ? { portalRestricted: true } : {}),
        },
      })
      .run();
    moved += 1;
  }
  return moved;
}

const isDraft = (...values: Array<string | null | undefined>) =>
  values.some((v) => lc(v) === "draft");

type Merged = { counts: Counts };

type LockedMergeRecord = { what: string; date: string };

const ISO_DATE_GLOB = "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]";

/**
 * The first live financial record of `dupSourceId` dated on or before `lock`, if any. Moving it
 * onto another client would alter closed-period reports (Revenue by Client, Accounts Aging,
 * client statements, General Ledger). Deleted records (`visibility_state = 1`) are out of the
 * books and don't block a merge.
 */
function findLockedMergeRecord(
  ctx: OpContext,
  dupSourceId: string,
  lock: string,
): LockedMergeRecord | null {
  const { sqlite } = ctx;
  const inv = sqlite
    .prepare(
      `SELECT invoice_number, substr(create_date, 1, 10) AS d
       FROM invoices
       WHERE client_source_id = ? AND coalesce(visibility_state, 0) <> 1
         AND create_date IS NOT NULL
         AND substr(create_date, 1, 10) GLOB '${ISO_DATE_GLOB}'
         AND substr(create_date, 1, 10) <= ?
       ORDER BY d, id LIMIT 1`,
    )
    .get(dupSourceId, lock) as { invoice_number: string | null; d: string } | undefined;
  if (inv) {
    const num = inv.invoice_number?.trim();
    return {
      what: num ? `invoice ${num.startsWith("#") ? num : `#${num}`}` : "an invoice",
      date: inv.d,
    };
  }

  // Payments Collected falls back to the invoice's client for imports without a client id.
  const pay = sqlite
    .prepare(
      `SELECT substr(date, 1, 10) AS d
       FROM payments
       WHERE (client_source_id = ? OR (client_source_id IS NULL AND invoice_source_id IN (
                SELECT source_id FROM invoices WHERE client_source_id = ?
              )))
         AND coalesce(visibility_state, 0) <> 1
         AND date IS NOT NULL
         AND substr(date, 1, 10) GLOB '${ISO_DATE_GLOB}'
         AND substr(date, 1, 10) <= ?
       ORDER BY d, id LIMIT 1`,
    )
    .get(dupSourceId, dupSourceId, lock) as { d: string } | undefined;
  if (pay) return { what: "a payment", date: pay.d };

  const credit = sqlite
    .prepare(
      `SELECT credit_number, substr(date, 1, 10) AS d
       FROM credit_notes
       WHERE client_source_id = ? AND coalesce(visibility_state, 0) <> 1
         AND date IS NOT NULL
         AND substr(date, 1, 10) GLOB '${ISO_DATE_GLOB}'
         AND substr(date, 1, 10) <= ?
       ORDER BY d, id LIMIT 1`,
    )
    .get(dupSourceId, lock) as { credit_number: string | null; d: string } | undefined;
  if (credit) {
    const num = credit.credit_number?.trim();
    return {
      what: num ? `credit ${num.startsWith("#") ? num : `#${num}`}` : "a credit",
      date: credit.d,
    };
  }

  const creditRows = sqlite
    .prepare(
      `SELECT credit_number, raw_json
       FROM credit_notes
       WHERE client_source_id = ? AND coalesce(visibility_state, 0) <> 1`,
    )
    .all(dupSourceId) as Array<{ credit_number: string | null; raw_json: string | null }>;
  for (const row of creditRows) {
    if (!row.raw_json) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(row.raw_json);
    } catch {
      continue;
    }
    for (const r of creditRefunds(raw)) {
      const d = String(r.date ?? "").slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d <= lock) {
        const num = row.credit_number?.trim();
        return {
          what: num
            ? `a refund on credit ${num.startsWith("#") ? num : `#${num}`}`
            : "a credit refund",
          date: d,
        };
      }
    }
  }

  const exp = sqlite
    .prepare(
      `SELECT vendor, substr(date, 1, 10) AS d
       FROM expenses
       WHERE client_source_id = ? AND coalesce(visibility_state, 0) <> 1
         AND date IS NOT NULL
         AND substr(date, 1, 10) GLOB '${ISO_DATE_GLOB}'
         AND substr(date, 1, 10) <= ?
       ORDER BY d, id LIMIT 1`,
    )
    .get(dupSourceId, lock) as { vendor: string | null; d: string } | undefined;
  if (exp) {
    const vendor = exp.vendor?.trim();
    return { what: vendor ? `an expense (${vendor})` : "an expense", date: exp.d };
  }

  const oi = sqlite
    .prepare(
      `SELECT substr(date, 1, 10) AS d
       FROM other_incomes
       WHERE client_source_id = ? AND coalesce(visibility_state, 0) <> 1
         AND date IS NOT NULL
         AND substr(date, 1, 10) GLOB '${ISO_DATE_GLOB}'
         AND substr(date, 1, 10) <= ?
       ORDER BY d, id LIMIT 1`,
    )
    .get(dupSourceId, lock) as { d: string } | undefined;
  if (oi) return { what: "an other income entry", date: oi.d };

  const je = sqlite
    .prepare(
      `SELECT substr(user_entered_date, 1, 10) AS d
       FROM journal_entry_details
       WHERE client_source_id = ?
         AND user_entered_date IS NOT NULL
         AND substr(user_entered_date, 1, 10) GLOB '${ISO_DATE_GLOB}'
         AND substr(user_entered_date, 1, 10) <= ?
       ORDER BY d, id LIMIT 1`,
    )
    .get(dupSourceId, lock) as { d: string } | undefined;
  if (je) return { what: "a journal entry", date: je.d };

  return null;
}

/** Moves everything of `dup` onto `keep` and deletes `dup`. Runs inside one transaction. */
export function mergeClientRecords(ctx: OpContext, keep: ClientRow, dup: ClientRow): Merged {
  const lock = financialLockDate(ctx.db);
  if (lock) {
    const blocker = findLockedMergeRecord(ctx, dup.sourceId, lock);
    if (blocker) {
      throw new OpError(
        409,
        `Your books are locked through ${businessDate(ctx.db, lock)}, and merging ${clientDisplayName(dup)} would move ${blocker.what} dated ${businessDate(ctx.db, blocker.date)} in the locked period. To merge these clients, move the lock date back in Settings → Accounting, merge them, and set the lock date again.`,
      );
    }
  }
  const { sqlite } = ctx;
  const counts: Counts = {};
  // Found before anything moves: only the duplicate's drafts are readdressed.
  const draftInvoiceIds = ctx.db
    .select()
    .from(invoices)
    .where(eq(invoices.clientSourceId, dup.sourceId))
    .all()
    .filter((d) => isDraft(d.status, d.v3Status, d.displayStatus))
    .map((d) => d.sourceId);
  const draftEstimateIds = ctx.db
    .select()
    .from(estimates)
    .where(eq(estimates.clientSourceId, dup.sourceId))
    .all()
    .filter((d) => isDraft(d.status, d.uiStatus, d.v3Status, d.displayStatus))
    .map((d) => d.sourceId);
  const rawId = rawIdJson(keep.sourceId);
  for (const [table, label] of CLIENT_LINKED_TABLES) {
    if (!hasColumn(ctx, table, "client_source_id")) continue;
    counts[label] = changes(
      sqlite
        .prepare(`UPDATE "${table}" SET client_source_id = ? WHERE client_source_id = ?`)
        .run(keep.sourceId, dup.sourceId),
    );
    if (!counts[label] || !hasColumn(ctx, table, "raw_json")) continue;
    // The FreshBooks client id inside the stored record, on the rows that just moved.
    for (const key of RAW_CLIENT_KEYS) {
      sqlite
        .prepare(
          `UPDATE "${table}" SET raw_json = json_set(raw_json, '$.${key}', json(?))
           WHERE client_source_id = ? AND json_valid(raw_json)
             AND CAST(json_extract(raw_json, '$.${key}') AS TEXT) = ?`,
        )
        .run(rawId, keep.sourceId, dup.sourceId);
    }
  }

  // As if they had been written for the kept client: name, address, tax number and email.
  counts.draftsReaddressed = readdressDocuments(
    ctx.db,
    keep,
    { invoiceIds: draftInvoiceIds, estimateIds: draftEstimateIds },
    { contacts: true },
  );
  counts.contacts = moveContacts(ctx, keep, dup);
  counts.clientAccess = moveClientAccess(ctx, keep, dup);

  // Client portal: the invited team (an address the kept client already has stays once), then the
  // open sessions and sign-in links, which stay valid because the addresses moved with them.
  counts.portalTeam = changes(
    sqlite
      .prepare(
        "UPDATE OR IGNORE client_portal_members SET client_source_id = ? WHERE client_source_id = ?",
      )
      .run(keep.sourceId, dup.sourceId),
  );
  sqlite.prepare("DELETE FROM client_portal_members WHERE client_source_id = ?").run(dup.sourceId);
  moveClientPortalRows(sqlite, dup.sourceId, keep.sourceId);

  // Saved cards and bank accounts (#1252): all of the duplicate's move to the kept client. The kept
  // client's default stays the default (the duplicate's becomes it when the kept client had none).
  // The same Stripe method on both is kept once. Templates that named one keep naming it.
  const keepHasDefault = Boolean(getSavedCard(ctx.db, keep.sourceId));
  sqlite
    .prepare(
      `DELETE FROM client_payment_methods WHERE client_source_id = ? AND payment_method_id IN
        (SELECT payment_method_id FROM client_payment_methods WHERE client_source_id = ?)`,
    )
    .run(dup.sourceId, keep.sourceId);
  if (keepHasDefault)
    sqlite
      .prepare("UPDATE client_payment_methods SET is_default = 0 WHERE client_source_id = ?")
      .run(dup.sourceId);
  counts.savedCard = changes(
    sqlite
      .prepare("UPDATE client_payment_methods SET client_source_id = ? WHERE client_source_id = ?")
      .run(keep.sourceId, dup.sourceId),
  );
  // Cards being saved without a payment (card-setup.ts) are recorded on the client that's kept.
  sqlite
    .prepare("UPDATE stripe_card_setups SET client_source_id = ? WHERE client_source_id = ?")
    .run(keep.sourceId, dup.sourceId);
  // AutoPay retries follow the client whose charge was declined: they move with the invoices, so a
  // merge doesn't stop a retry.
  sqlite
    .prepare("UPDATE autobill_retries SET client_source_id = ? WHERE client_source_id = ?")
    .run(keep.sourceId, dup.sourceId);
  // Agreements (#361) move to the client that's kept.
  counts.agreements = changes(
    sqlite
      .prepare("UPDATE agreements SET client_source_id = ? WHERE client_source_id = ?")
      .run(keep.sourceId, dup.sourceId),
  );
  // Recurring expense templates and pending receipt drafts hold the client id inside JSON.
  const now = new Date().toISOString();
  counts.recurringExpenses = moveJsonClientField(
    ctx,
    "recurring_expenses",
    "template_json",
    keep.sourceId,
    dup.sourceId,
    now,
  );
  for (const key of RAW_CLIENT_KEYS) {
    sqlite
      .prepare(
        `UPDATE recurring_expenses SET raw_json = json_set(raw_json, '$.${key}', json(?))
         WHERE json_valid(raw_json)
           AND CAST(json_extract(raw_json, '$.${key}') AS TEXT) = ?`,
      )
      .run(rawId, dup.sourceId);
  }
  counts.expenseDrafts = moveJsonClientField(
    ctx,
    "expense_drafts",
    "fields_json",
    keep.sourceId,
    dup.sourceId,
  );
  // Files linked directly to the duplicate client move onto the kept client (without duplicates).
  sqlite
    .prepare(
      `DELETE FROM file_links
       WHERE entity_type = 'client' AND entity_source_id = ?
         AND EXISTS (
           SELECT 1 FROM file_links k
           WHERE k.entity_type = 'client'
             AND k.entity_source_id = ?
             AND k.file_source_id = file_links.file_source_id
             AND k.relation = file_links.relation
         )`,
    )
    .run(dup.sourceId, keep.sourceId);
  counts.files = changes(
    sqlite
      .prepare(
        "UPDATE file_links SET entity_source_id = ? WHERE entity_type = 'client' AND entity_source_id = ?",
      )
      .run(keep.sourceId, dup.sourceId),
  );

  // Delete the duplicate (FreshBooks: "delete the duplicate client profile"), noting where it went.
  const raw = isRecord(dup.rawJson) ? dup.rawJson : {};
  ctx.db
    .update(clients)
    .set({
      visibilityState: 1,
      updatedAt: now,
      rawJson: { ...raw, vis_state: 1, merged_into: keep.sourceId, merged_at: now },
    })
    .where(eq(clients.sourceId, dup.sourceId))
    .run();

  recomputeClientBalances(ctx.db, keep.sourceId);
  recomputeClientBalances(ctx.db, dup.sourceId);
  return { counts };
}

export const mergeClients = defineOp({
  access: "session",
  input: MergeClientsInput,
  run: async (ctx, { sourceId, duplicateSourceId }) => {
    const auth = sessionOf(ctx);
    if (auth.member.role !== "owner" && auth.member.role !== "admin")
      throw new OpError(403, "Only owners and admins can merge clients");
    if (sourceId === duplicateSourceId)
      throw new OpError(400, "Choose two different clients to merge.");

    const result = inTransaction(ctx.db, () => {
      // Read inside the transaction, so nothing changes between the check and the move.
      const keep = requireClient(ctx, sourceId, "Client");
      const dup = requireClient(ctx, duplicateSourceId, "Duplicate client");
      const merged = mergeClientRecords(ctx, keep, dup);
      // The activity log entry is written in the same transaction as the merge.
      ctx.services.recordEvent("clients.merged", "domain-api", {
        userSourceId: auth.userSourceId,
        clientSourceId: keep.sourceId,
        clientName: clientDisplayName(keep),
        mergedClientSourceId: dup.sourceId,
        mergedClientName: clientDisplayName(dup),
        moved: merged.counts,
      });
      return { ...merged, keepName: clientDisplayName(keep), dupName: clientDisplayName(dup) };
    });

    return {
      ok: true as const,
      data: {
        sourceId,
        name: result.keepName,
        mergedSourceId: duplicateSourceId,
        mergedName: result.dupName,
        moved: result.counts,
        // Both clients' saved cards are kept since #1252: nothing is removed or detached. Kept
        // (always null) for older callers.
        removedCard: null,
        cardDetached: null,
      },
    };
  },
});

/**
 * POST /api/clients/:sourceId/dismiss-duplicates: clears `possible_duplicates` from a client made
 * by a checkout-link sale when staff confirm it's a different person (#949). A later checkout-link
 * sale with the same email flags it again (src/server/ops/stripe.ts). Owners and admins only.
 */
export const dismissClientDuplicates = defineOp({
  access: "session",
  input: DismissDuplicatesInput,
  run: (ctx, { sourceId }) => {
    const auth = sessionOf(ctx);
    if (auth.member.role !== "owner" && auth.member.role !== "admin")
      throw new OpError(403, "Only owners and admins can dismiss duplicate client notices");
    if (!auth.member.permissions.modules.clients)
      throw new OpError(403, "Your role doesn't have access to Clients");

    return inTransaction(ctx.db, () => {
      const client = requireClient(ctx, sourceId, "Client");
      const raw = isRecord(client.rawJson) ? client.rawJson : {};
      const dismissed = Array.isArray(raw[POSSIBLE_DUPLICATES])
        ? (raw[POSSIBLE_DUPLICATES] as unknown[]).map(String)
        : [];
      if (POSSIBLE_DUPLICATES in raw) {
        const nextRaw = { ...raw };
        delete nextRaw[POSSIBLE_DUPLICATES];
        const now = new Date().toISOString();
        ctx.db
          .update(clients)
          .set({ updatedAt: now, rawJson: nextRaw })
          .where(eq(clients.sourceId, client.sourceId))
          .run();
        if (dismissed.length > 0) {
          ctx.services.recordEvent("clients.duplicates_dismissed", "domain-api", {
            userSourceId: auth.userSourceId,
            clientSourceId: client.sourceId,
            clientName: clientDisplayName(client),
            dismissedSourceIds: dismissed,
          });
        }
      }
      return {
        ok: true as const,
        data: {
          sourceId: client.sourceId,
          dismissed,
        },
      };
    });
  },
});

export const clientMergeOps = {
  "clients.merge": mergeClients,
  "clients.dismissDuplicates": dismissClientDuplicates,
} as const;
