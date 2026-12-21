import { createFileRoute } from "@tanstack/react-router";
import { GoogleConnectInput } from "../../../../../server/ops/offsite-backups";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

/** POST /api/backups/offsite/google/connect: starts Google Drive OAuth for off-site backups (#939). */
export const Route = createFileRoute("/api/backups/offsite/google/connect")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(
          request,
          "backups.offsite.google.connect",
          await readJson(request, GoogleConnectInput),
        ),
    }),
  },
});
