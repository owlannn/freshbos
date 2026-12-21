import { createFileRoute } from "@tanstack/react-router";
import { SetupOffsiteListInput } from "../../../../server/ops/setup";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** POST /api/setup/offsite/list: lists off-site backups during first-run setup (#941). */
export const Route = createFileRoute("/api/setup/offsite/list")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "setup.offsiteList", await readJson(request, SetupOffsiteListInput)),
    }),
  },
});
