import { createFileRoute } from "@tanstack/react-router";
import { SetupOffsiteRestoreInput } from "../../../../server/ops/setup";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** POST /api/setup/offsite/restore: restores a fresh deployment from an off-site backup (#941). */
export const Route = createFileRoute("/api/setup/offsite/restore")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "setup.offsiteRestore", await readJson(request, SetupOffsiteRestoreInput)),
    }),
  },
});
