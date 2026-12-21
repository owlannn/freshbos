import { createFileRoute } from "@tanstack/react-router";
import { OffsiteTestInput } from "../../../../server/ops/offsite-backups";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** POST /api/backups/offsite/test: "Test connection" for an off-site backup destination (#911). */
export const Route = createFileRoute("/api/backups/offsite/test")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "backups.offsite.test", await readJson(request, OffsiteTestInput)),
    }),
  },
});
