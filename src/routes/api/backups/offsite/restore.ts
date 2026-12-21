import { createFileRoute } from "@tanstack/react-router";
import { OffsiteRestoreInput } from "../../../../server/ops/offsite-backups";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** POST /api/backups/offsite/restore: restores an off-site backup from Settings (#941). */
export const Route = createFileRoute("/api/backups/offsite/restore")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "backups.offsite.restore", await readJson(request, OffsiteRestoreInput)),
    }),
  },
});
