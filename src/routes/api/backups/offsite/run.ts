import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** POST /api/backups/offsite/run: "Back up now" (#911). The alarm runs it right away. */
export const Route = createFileRoute("/api/backups/offsite/run")({
  server: {
    handlers: apiHandlers({
      POST: ({ request }) => callDb(request, "backups.offsite.runNow"),
    }),
  },
});
