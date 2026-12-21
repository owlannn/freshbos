/**
 * The WHERE of `app_events_security_advisory_idx` (migration 60), on its own so ./schema.ts,
 * ./migrations.ts and the update check (src/server/ops/system.ts) can all import it without an import
 * cycle. The update check repeats it word for word, which is how SQLite knows it can read the index:
 * never change it here, add a migration with a new index instead.
 */
export const SECURITY_ADVISORY_WHERE_SQL = "type = 'security.advisory_published'";
