/**
 * A recurring template's own To and Cc addresses that aren't its client's: neither the client's
 * email nor one of its contacts' emails (case-insensitive). Templates moved to another client
 * before v0.8.51 can still hold the previous client's addresses (#1496, #1499), so the editor and
 * the recurring templates list point them out. Typed addresses are allowed on purpose, so this is
 * a notice, not a block.
 */
export function templateEmailAddresses(email: unknown): string[] {
  if (!email || typeof email !== "object") return [];
  const e = email as Record<string, unknown>;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const field of [e.to, e.cc]) {
    if (typeof field !== "string") continue;
    for (const raw of field.split(/[,;]/)) {
      const a = raw.trim();
      if (!a || seen.has(a.toLowerCase())) continue;
      seen.add(a.toLowerCase());
      out.push(a);
    }
  }
  return out;
}

/** The template's To and Cc addresses (from its `email` options) that aren't in `clientEmails`. */
export function recipientsNotOnClient(
  email: unknown,
  clientEmails: Iterable<string | null | undefined>,
): string[] {
  const known = new Set<string>();
  for (const c of clientEmails) {
    const a = typeof c === "string" ? c.trim().toLowerCase() : "";
    if (a) known.add(a);
  }
  return templateEmailAddresses(email).filter((a) => !known.has(a.toLowerCase()));
}
