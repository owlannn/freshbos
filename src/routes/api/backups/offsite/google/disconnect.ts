import { createFileRoute } from "@tanstack/react-router";
import { GoogleDisconnectInput } from "../../../../../server/ops/offsite-backups";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

/** POST /api/backups/offsite/google/disconnect: disconnects Google Drive off-site backups (#939). */
export const Route = createFileRoute("/api/backups/offsite/google/disconnect")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(
          request,
          "backups.offsite.google.disconnect",
          await readJson(request, GoogleDisconnectInput),
        ),
    }),
  },
});
