import { sql } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";

/**
 * Deleted clients: visibility_state 1 (merged clients included: a merge deletes the client it
 * folds in), and ones the FreshBooks import brought in archived because FreshBooks had deleted them.
 */
const deletedClientsSql = sql`SELECT source_id AS id FROM clients
  WHERE visibility_state = 1
     OR (visibility_state = 2 AND json_valid(raw_json) AND json_extract(raw_json, '$.deleted_in_freshbooks') = 1)`;

/** Existing invoices' reminders and late fees depend only on the client's deletion (#342). */
export function deletedClientIds(db: DatabaseClient): Set<string> {
  return new Set(db.all<{ id: string }>(deletedClientsSql).map((r) => r.id));
}

/** Templates and retainers stop for deleted or missing clients. Archived clients still bill. */
export function stoppedBillingClientIds(db: DatabaseClient): Set<string> {
  return new Set(
    db
      .all<{ id: string }>(
        sql`${deletedClientsSql}
            UNION SELECT client_source_id FROM recurring_profiles
            WHERE client_source_id NOT IN (SELECT source_id FROM clients)
            UNION SELECT client_source_id FROM retainers
            WHERE client_source_id NOT IN (SELECT source_id FROM clients)`,
      )
      .map((r) => r.id),
  );
}

/** Why a client can't be given new work, or null when it can (or doesn't exist: callers check that). */
export type ClosedClient = { code: "client_deleted" | "client_merged"; message: string };

/**
 * A deleted client, or one merged into another, can't be given new templates, retainers, projects,
 * expenses, time or credits (#1471), as it can't be given new invoices or estimates (#691): they
 * would sit on a client nobody sees, and a template or retainer on one never bills. Archived clients
 * still can, as in FreshBooks.
 */
export function closedClient(
  db: DatabaseClient,
  clientSourceId: string,
  noun: string,
  opts: { allowFreshBooksDeleted?: boolean } = {},
): ClosedClient | null {
  const row = db.get<{ v: number | null; deletedInFb: unknown; mergedInto: unknown }>(
    sql`SELECT visibility_state AS v,
               CASE WHEN json_valid(raw_json) THEN json_extract(raw_json, '$.deleted_in_freshbooks') END AS deletedInFb,
               CASE WHEN json_valid(raw_json) THEN json_extract(raw_json, '$.merged_into') END AS mergedInto
        FROM clients WHERE source_id = ${clientSourceId}`,
  );
  if (!row) return null;
  const v = Number(row.v ?? 0);
  if (v === 1 && row.mergedInto != null && String(row.mergedInto) !== "")
    return {
      code: "client_merged",
      message: `This client was merged into another client. Choose the client that was kept for this ${noun}.`,
    };
  if (v === 1 || (!opts.allowFreshBooksDeleted && v === 2 && Boolean(row.deletedInFb)))
    return {
      code: "client_deleted",
      message:
        noun === "invoice" || noun === "estimate"
          ? "This client was deleted. Restore the client to invoice them again."
          : `This client was deleted. Restore the client first to add a ${noun} for them.`,
    };
  return null;
}
