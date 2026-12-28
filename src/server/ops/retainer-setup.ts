/**
 * Clients to set a retainer up for again after a FreshBooks import (#435).
 *
 *   list     GET  /api/retainers/setup          the clients still to do
 *   dismiss  POST /api/retainers/setup/dismiss  { clientSourceIds }: "No longer needed"
 *
 * FreshBooks' API has no endpoint that lists retainers: its clients only say that they have one
 * (`has_retainer`, kept in the client's raw JSON). A client is listed until it has a retainer here
 * (a deleted one doesn't count) or is dismissed. Dismissals are kept in the business settings by
 * client id, not on the client, so a re-import that overwrites the client keeps them.
 *
 * Listing needs what setting up a retainer needs, and shows only clients the member may see.
 * Dismissing hides a client for everyone, so it is for owners and admins.
 * Both rules are in src/shared/api-permissions.ts.
 */
import { sql } from "drizzle-orm";
import { z } from "zod";
import { clients, retainers } from "../../db/schema";
import { inJsonArray } from "../../db/sql-lists";
import { isRecord } from "../app-helpers";
import { inTransaction } from "../repositories/resources";
import { readSettings, writeSettingsSection } from "../settings-store";
import { clientDisplayName } from "./client-portal";
import { sessionOf } from "./domain-shared";
import { filterVisible } from "./record-scope";
import { defineOp } from "./types";
import type { OpContext } from "./types";

const SECTION = "retainerSetup";

export type RetainerSetupClient = { sourceId: string; name: string };

function dismissedClientIds(ctx: OpContext): Set<string> {
  const section = readSettings(ctx.db)[SECTION];
  const ids = isRecord(section) ? section.dismissedClientIds : null;
  return new Set(Array.isArray(ids) ? ids.map(String) : []);
}

/** The clients FreshBooks says have a retainer that still need one here, as this member sees them. */
export function clientsToSetUp(ctx: OpContext): RetainerSetupClient[] {
  const flagged = ctx.db
    .select()
    .from(clients)
    .where(sql`json_extract(${clients.rawJson}, '$.has_retainer') IN (1, '1', 'true')`)
    .all();
  if (!flagged.length) return [];

  const dismissed = dismissedClientIds(ctx);
  // A duplicate merged into another client (client-merge.ts) leaves its retainer to that client.
  const wanted = new Set<string>();
  for (const client of flagged) {
    if (dismissed.has(client.sourceId)) continue;
    const mergedInto = isRecord(client.rawJson) ? client.rawJson.merged_into : null;
    wanted.add(mergedInto ? String(mergedInto) : client.sourceId);
  }
  const ids = [...wanted].filter((id) => !dismissed.has(id));
  if (!ids.length) return [];

  const done = new Set(
    ctx.db
      .select({ clientSourceId: retainers.clientSourceId })
      .from(retainers)
      .where(sql`COALESCE(${retainers.visibilityState}, 0) != 1`)
      .all()
      .map((r) => r.clientSourceId),
  );
  const rows = ctx.db
    .select()
    .from(clients)
    .where(inJsonArray(clients.sourceId, ids))
    .all()
    .filter(
      (c) =>
        Number(c.visibilityState ?? 0) !== 1 &&
        !(
          Number(c.visibilityState ?? 0) === 2 &&
          isRecord(c.rawJson) &&
          c.rawJson.deleted_in_freshbooks === true
        ) &&
        !done.has(c.sourceId),
    );
  return filterVisible(ctx, "clients", rows)
    .map((c) => ({ sourceId: c.sourceId, name: clientDisplayName(c) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export const list = defineOp({
  access: "session",
  run: (ctx) => ({ data: clientsToSetUp(ctx) }),
});

export const DismissRetainerSetupInput = z.object({
  /** The clients to take off the list: one, or every client shown. */
  clientSourceIds: z.array(z.string().min(1).max(200)).min(1).max(10_000),
});

export const dismiss = defineOp({
  access: "session",
  input: DismissRetainerSetupInput,
  run: (ctx, input) => {
    const auth = sessionOf(ctx);
    return inTransaction(ctx.db, () => {
      // Only clients on this member's list: one hidden by Client Access stays on it for others.
      const asked = new Set(input.clientSourceIds);
      const ids = clientsToSetUp(ctx)
        .map((c) => c.sourceId)
        .filter((id) => asked.has(id));
      if (ids.length) {
        writeSettingsSection(ctx.db, SECTION, {
          dismissedClientIds: [...dismissedClientIds(ctx), ...ids],
        });
        ctx.services.recordEvent(`settings.${SECTION}.update`, "domain-api", {
          userSourceId: auth.userSourceId,
          dismissedClientSourceIds: ids,
        });
      }
      return { ok: true as const, data: clientsToSetUp(ctx) };
    });
  },
});

export const retainerSetupOps = {
  "retainers.setup.list": list,
  "retainers.setup.dismiss": dismiss,
} as const;
