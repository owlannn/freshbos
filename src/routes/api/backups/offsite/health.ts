import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/**
 * GET /api/backups/offsite/health: whether the owner's last good off-site backup is overdue
 * (#911), for the warning after sign-in. An overdue backup is tried again.
 */
export const Route = createFileRoute("/api/backups/offsite/health")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "backups.offsite.health"),
    }),
  },
});
