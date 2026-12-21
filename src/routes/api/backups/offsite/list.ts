import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** GET /api/backups/offsite/list: available off-site backups, newest first (#941). */
export const Route = createFileRoute("/api/backups/offsite/list")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "backups.offsite.list"),
    }),
  },
});
