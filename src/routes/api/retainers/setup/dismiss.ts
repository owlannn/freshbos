import { createFileRoute } from "@tanstack/react-router";
import { DismissRetainerSetupInput } from "../../../../server/ops/retainer-setup";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** Takes clients off the "set up a retainer again" list for good. Owners and admins only. */
export const Route = createFileRoute("/api/retainers/setup/dismiss")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(
          request,
          "retainers.setup.dismiss",
          await readJson(request, DismissRetainerSetupInput),
        ),
    }),
  },
});
