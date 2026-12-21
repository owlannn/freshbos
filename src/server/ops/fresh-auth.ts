/**
 * Owner-only actions that need the owner's password again (and the two-factor code, when it's on):
 * backups (./backups.ts, ./offsite-backups.ts) and the payment gateway keys (./settings.ts).
 */
import { z } from "zod";
import { rateLimitIp } from "../client-ip";
import { rateLimit } from "../services/auth-store";
import { requestInfo } from "./auth";
import { OpError } from "./types";
import type { OpContext } from "./types";

const FIFTEEN_MIN = 15 * 60 * 1000;

/**
 * The signed-in owner, with a browser session. Throws 403 otherwise.
 * `what` finishes "Only the account owner can …"; `feature` starts "… need a signed-in browser session".
 */
export function requireOwnerSession(ctx: OpContext, what: string, feature: string) {
  const session = ctx.session;
  if (!session || session.member.role !== "owner")
    throw new OpError(403, `Only the account owner can ${what}`);
  if (session.apiTokenId || session.oauthGrantId)
    throw new OpError(403, `${feature} need a signed-in browser session, not an API token`);
  return session;
}

export const FreshAuthInput = z.object({
  password: z.string().max(1024).default(""),
  /** The two-factor code (authenticator app) or a backup code, when two-factor is on. */
  code: z.string().trim().max(64).optional(),
});

/**
 * The owner's password again (and the two-factor code, when it's on). Rate limited per owner and
 * per address, one budget for every check here. Answers 403, not 401, to a wrong password: 401
 * would sign the browser out.
 */
export async function requireFreshOwnerAuth(
  ctx: OpContext,
  input: z.infer<typeof FreshAuthInput>,
  opts: {
    what: string;
    feature: string;
    /** The activity log's event for a wrong password, and where it came from. */
    failedEvent?: string;
    source?: string;
  },
): Promise<{ userSourceId: string }> {
  const session = requireOwnerSession(ctx, opts.what, opts.feature);
  const identity = ctx.services.identity;
  if (
    !rateLimit(ctx.sqlite, `backup-auth:${session.userSourceId}`, 10, FIFTEEN_MIN) ||
    !rateLimit(ctx.sqlite, `backup-auth-ip:${rateLimitIp(ctx.request.clientIp)}`, 20, FIFTEEN_MIN)
  )
    throw new OpError(429, "Too many attempts. Try again in a few minutes.");
  if (
    !input.password ||
    !(await identity.hasCredential(session.userSourceId)) ||
    !(await identity.verifyPassword(session.userSourceId, input.password))
  ) {
    ctx.services.recordEvent(
      opts.failedEvent ?? "backup.password_check_failed",
      opts.source ?? "backups",
      { userSourceId: session.userSourceId },
    );
    throw new OpError(403, "Your password is incorrect", { reauth: "password" });
  }
  if (await identity.hasTwoFactor(session.userSourceId)) {
    if (!input.code)
      throw new OpError(403, "Enter the code from your authenticator app, or a backup code", {
        reauth: "twoFactor",
        twoFactorRequired: true,
      });
    if (!(await identity.verifyTwoFactorCode(requestInfo(ctx), input.code)))
      throw new OpError(403, "That two-factor code isn't right", {
        reauth: "twoFactor",
        twoFactorRequired: true,
      });
  }
  return { userSourceId: session.userSourceId };
}
