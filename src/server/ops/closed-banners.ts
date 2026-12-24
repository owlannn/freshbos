/**
 * GET/POST /api/closed-banners: the introduction blocks the signed-in member closed, kept on the
 * server so they stay closed on every device and browser (#1287). Stored in the member's user row
 * (raw_json), as the dashboard layout is. The ids are the client's (OnboardingBanner's `storageKey`).
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { users } from "../../db/schema";
import { defineOp } from "./types";
import type { OpContext } from "./types";

const ClosedIds = z.array(z.string().regex(/^[a-z][a-z0-9-]{0,39}$/)).max(60);

export const CloseBannerInput = z.object({ id: ClosedIds.element });

const KEY = "closedBanners";

export function readClosed(ctx: OpContext) {
  const row = ctx.db
    .select({ rawJson: users.rawJson })
    .from(users)
    .where(eq(users.sourceId, ctx.session!.userSourceId))
    .get();
  const raw = (row?.rawJson ?? {}) as Record<string, unknown>;
  const saved = ClosedIds.safeParse(raw[KEY]);
  return { raw, closed: saved.success ? saved.data : [] };
}

export const closedBanners = defineOp({
  access: "session",
  run: (ctx) => ({ data: readClosed(ctx).closed }),
});

/** Adds one block to the closed ones. */
export const closeBanner = defineOp({
  access: "session",
  input: CloseBannerInput,
  run: (ctx, { id }) => {
    const { raw, closed } = readClosed(ctx);
    if (closed.includes(id)) return { data: closed };
    // The newest 60: more than the app has, so the row can't grow without end.
    const next = [...closed, id].slice(-60);
    ctx.db
      .update(users)
      .set({ rawJson: { ...raw, [KEY]: next } })
      .where(eq(users.sourceId, ctx.session!.userSourceId))
      .run();
    return { data: next };
  },
});
