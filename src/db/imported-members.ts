import type { MigratableDatabase } from "./migrations";

/**
 * Migration 65: members the FreshBooks import added before imports marked them, brought in line
 * with what an import does now (src/importers/journal-and-team.ts importedMemberAccess):
 * - Someone imported who never signed in and was never sent an invite by email is marked as not
 *   invited yet (`importedUninvited`): no reset link or sign-in lets them in until someone sends an
 *   invite from Team Members.
 * - An imported Owner who never signed in becomes an Admin: only an owner makes an owner.
 *
 * Imported people are the team import's (`fb-team-…`) and the connected FreshBooks login (a user
 * row holding FreshBooks' `business_memberships`). Nothing changes unless the business has an
 * owner who has signed in, so the person who runs it can never be locked out by this. Safe to
 * re-run.
 */
export function markImportedMembers(db: MigratableDatabase): void {
  const parse = (text: unknown): Record<string, unknown> => {
    if (typeof text !== "string") return {};
    try {
      const value: unknown = JSON.parse(text);
      return value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  };
  type UserRow = { sourceId: string; raw: string | null };
  type MembershipRow = {
    id: number;
    userSourceId: string;
    role: string | null;
    raw: string | null;
  };
  const users = db
    .prepare("SELECT source_id AS sourceId, raw_json AS raw FROM users")
    .all() as UserRow[];
  const memberships = db
    .prepare("SELECT id, user_source_id AS userSourceId, role, raw_json AS raw FROM memberships")
    .all() as MembershipRow[];
  const membershipsOf = (userSourceId: string) =>
    memberships.filter((m) => m.userSourceId === userSourceId);
  const signedIn = (raw: Record<string, unknown>) =>
    raw.hasPassword === true || (typeof raw.lastLoginAt === "string" && raw.lastLoginAt !== "");
  const isOwner = (role: unknown) =>
    ["owner", "business_owner"].includes(
      String(role ?? "")
        .trim()
        .toLowerCase(),
    );
  const deleted = (raw: Record<string, unknown>) =>
    raw.deleted === true || raw.vis_state === 2 || String(raw.status).toLowerCase() === "deleted";

  // A business with no owner who has signed in is left alone.
  const hasRealOwner = users.some((u) => {
    const raw = parse(u.raw);
    if (!signedIn(raw) || deleted(raw)) return false;
    const mine = membershipsOf(u.sourceId);
    return mine.length ? mine.some((m) => isOwner(m.role)) : isOwner(raw.role);
  });
  if (!hasRealOwner) return;

  const invitedByEmail = db.prepare(
    "SELECT 1 FROM sent_emails WHERE entity_type = 'team_invite' AND entity_source_id = ? LIMIT 1",
  );
  const updateUser = db.prepare("UPDATE users SET raw_json = ? WHERE source_id = ?");
  const updateMembership = db.prepare("UPDATE memberships SET role = ?, raw_json = ? WHERE id = ?");

  for (const user of users) {
    const raw = parse(user.raw);
    const response = parse(JSON.stringify(raw.response ?? null));
    const imported =
      user.sourceId.startsWith("fb-team-") ||
      Array.isArray(raw.business_memberships) ||
      Array.isArray(response.business_memberships);
    if (!imported || signedIn(raw)) continue;
    const mine = membershipsOf(user.sourceId);
    const memberIds = [
      `team-${user.sourceId}`,
      ...mine.map((m) => {
        const mRaw = parse(m.raw);
        return String(mRaw.sourceId ?? mRaw.id ?? `mem-${m.id}`);
      }),
    ];
    // An invite emailed before the upgrade still lets them accept it.
    if (memberIds.some((id) => invitedByEmail.all(id).length > 0)) continue;

    const nextUser: Record<string, unknown> = { ...raw, importedUninvited: true };
    if (isOwner(nextUser.role)) nextUser.role = "admin";
    updateUser.run(JSON.stringify(nextUser), user.sourceId);
    for (const m of mine) {
      const mRaw: Record<string, unknown> = { ...parse(m.raw), importedUninvited: true };
      if (isOwner(mRaw.role)) mRaw.role = "admin";
      updateMembership.run(isOwner(m.role) ? "admin" : m.role, JSON.stringify(mRaw), m.id);
    }
  }
}
