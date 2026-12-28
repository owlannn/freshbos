/**
 * Session helpers shared by the auth, team and setup ops: the signed-in user's public shape, the
 * GET /api/auth/session payload, and the "does this install still need first-run setup?" check.
 */
import { eq } from "drizzle-orm";
import { users } from "../../db/schema";
import type { AppServices, RuntimeEnv } from "../app-context";
import { ROLE_DEFINITIONS, getPrimaryBusiness, listTeamMembers } from "../services/auth-service";
import type { TeamMemberRecord } from "../services/auth-service";
import { demoExpiry } from "../demo/seed-state";
import { getBusinessProfile } from "../settings-store";
import { OpError } from "./types";
import type { RequestMeta } from "./types";
import type { SqlLike } from "../services/auth-store";

/** Members with these statuses cannot sign in, and their sessions are ignored. */
export const INACTIVE_STATUSES = new Set(["Suspended", "Archived", "Deleted"]);

export type SessionUser = {
  sourceId: string;
  username: string;
  firstName: string;
  lastName: string;
  fullName: string;
  email: string;
  phone: string;
  jobTitle: string;
  role: string;
  roleLabel: string;
  level: number;
  status: string;
  timezone: string;
  language: string;
  assignedProjectIds: string[];
  lastLoginAt: string | null;
};

/** The signed-in user as the client sees it. Never includes credentials. */
export function toSessionUser(
  services: Pick<AppServices, "db">,
  member: TeamMemberRecord,
): SessionUser {
  const row = services.db.select().from(users).where(eq(users.sourceId, member.userSourceId)).get();
  return {
    sourceId: member.userSourceId,
    username: member.username,
    firstName: member.firstName,
    lastName: member.lastName,
    fullName: member.fullName,
    email: member.email,
    phone: member.phone,
    jobTitle: member.jobTitle,
    role: member.role,
    roleLabel: member.roleLabel,
    level: member.level,
    status: member.status,
    timezone: row?.timezone ?? "",
    language: row?.language ?? "",
    assignedProjectIds: member.assignedProjectIds,
    lastLoginAt: member.lastLoginAt,
  };
}

/**
 * Answered by computeNeedsSetup when it can't tell yet whether an owner can sign in: the directory
 * can't be reached, or this start's copy of sign-in data to it hasn't finished. A retryable 503,
 * never "needs setup": an install that has an owner must not offer its setup wizard.
 */
export const SETUP_STATUS_UNKNOWN_MESSAGE =
  "BosBooks is starting up or finishing an update. Try again in a few seconds.";
export const SETUP_STATUS_RETRY_SECONDS = 5;

function setupStatusUnknown(err: unknown): OpError {
  console.warn(
    "[setup] Couldn't check whether setup is done; answering 503.",
    err instanceof Error ? err.message : err,
  );
  return new OpError(503, SETUP_STATUS_UNKNOWN_MESSAGE, {
    retryAfterSeconds: SETUP_STATUS_RETRY_SECONDS,
  });
}

function tableExists(sqlite: SqlLike, table: string): boolean {
  return Boolean(
    sqlite.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
  );
}

/**
 * Members with a password in the business database's own identity tables: where versions before
 * the directory kept them (Better Auth's `auth_account`, and before that `auth_credentials`). They
 * stay there after the copy to the directory, and a backup download refreshes them.
 */
export function legacyCredentialUsers(sqlite: SqlLike, userIds: string[]): Set<string> {
  const wanted = new Set(userIds);
  const found = new Set<string>();
  if (!wanted.size) return found;
  if (tableExists(sqlite, "auth_account")) {
    const rows = sqlite
      .prepare(
        "SELECT user_id FROM auth_account WHERE provider_id = 'credential' AND password IS NOT NULL AND password <> ''",
      )
      .all() as Array<{ user_id: string }>;
    for (const r of rows) if (wanted.has(r.user_id)) found.add(r.user_id);
  }
  if (tableExists(sqlite, "auth_credentials")) {
    const rows = sqlite
      .prepare(
        "SELECT user_source_id FROM auth_credentials WHERE password_hash IS NOT NULL AND password_hash <> ''",
      )
      .all() as Array<{ user_source_id: string }>;
    for (const r of rows) if (wanted.has(r.user_source_id)) found.add(r.user_source_id);
  }
  return found;
}

/**
 * True when no owner account can sign in yet (fresh install, or an import without an owner
 * password). An owner with a password in either place counts: the business database's own identity
 * tables (versions before the directory, and the copy they keep) or the directory. Before asking
 * the directory this waits for the business's registration, which copies an older install's sign-in
 * data there on its first start. If that can't finish, or the directory can't be reached, it throws
 * a retryable 503 (OpError) instead of answering true.
 */
export async function computeNeedsSetup(
  services: Pick<AppServices, "db" | "sqlite" | "identity"> & { env?: AppServices["env"] },
): Promise<boolean> {
  // Nobody sets up the public demo: visitors start one of their own (docs/demo.md).
  if (services.env?.demo) return false;
  const owners = listTeamMembers(services.db)
    .filter((m) => m.role === "owner" && !INACTIVE_STATUSES.has(m.status))
    .map((m) => m.userSourceId);
  if (!owners.length) return true;
  if (legacyCredentialUsers(services.sqlite, owners).size) return false;
  let withPassword: string[];
  try {
    await services.identity.registration();
    withPassword = await services.identity.usersWithCredentials(owners);
  } catch (err) {
    throw setupStatusUnknown(err);
  }
  return withPassword.length === 0;
}

/** GET /api/auth/session payload. Login, setup and password reset return the same shape. */
export async function buildSessionPayload(services: AppServices, member: TeamMemberRecord | null) {
  if (!member) {
    return {
      ok: true as const,
      authenticated: false,
      user: null,
      business: null,
      permissions: null,
      needsSetup: await computeNeedsSetup(services),
      ...(services.env.demo ? { demo: { expiresAt: null } } : {}),
    };
  }
  const biz = getPrimaryBusiness(services.db);
  const profile = getBusinessProfile(services.db);
  return {
    ok: true as const,
    authenticated: true,
    user: toSessionUser(services, member),
    business: biz ? { id: biz.sourceId, name: profile.name || biz.name || "" } : null,
    permissions: member.permissions,
    role: member.role,
    roleLabel: member.roleLabel,
    level: member.level,
    roles: Object.values(ROLE_DEFINITIONS),
    needsSetup: false,
    ...(services.env.demo ? { demo: { expiresAt: demoExpiry(services.sqlite) } } : {}),
  };
}

/** True when the database has user rows (e.g. an import) but nobody can sign in as owner. */
export function hasAnyUser(services: Pick<AppServices, "db">): boolean {
  return Boolean(services.db.select({ id: users.sourceId }).from(users).limit(1).get());
}

/**
 * Base URL for links sent by email (password reset, invites). Uses APP_URL. Without it, falls back
 * to the request origin only when `allowRequestOrigin` (staff-initiated links) or in local development,
 * so an anonymous caller can't make the server email links to a host they control.
 */
export function emailLinkBase(
  env: RuntimeEnv,
  request: RequestMeta,
  allowRequestOrigin: boolean,
): string | null {
  if (env.appUrl) return env.appUrl.replace(/\/$/, "");
  const url = new URL(request.url);
  if (allowRequestOrigin) return url.origin;
  if (!env.production && (url.hostname === "localhost" || url.hostname === "127.0.0.1"))
    return url.origin;
  return null;
}
