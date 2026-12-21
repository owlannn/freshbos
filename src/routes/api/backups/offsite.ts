import { createFileRoute } from "@tanstack/react-router";
import { OffsiteSaveInput } from "../../../server/ops/offsite-backups";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/**
 * Settings → Backups → Off-site backups (owner only, #911). GET: the destination (secrets
 * redacted) and the last results. PUT `{ password, code?, config }`: save it.
 */
export const Route = createFileRoute("/api/backups/offsite")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "backups.offsite.get"),
      PUT: async ({ request }) =>
        callDb(request, "backups.offsite.save", await readJson(request, OffsiteSaveInput)),
    }),
  },
});
