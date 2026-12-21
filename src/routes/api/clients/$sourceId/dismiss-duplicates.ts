import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/**
 * POST /api/clients/:sourceId/dismiss-duplicates: clears possible-duplicate flags on a client
 * created by a checkout-link sale. Owners and admins only.
 */
export const Route = createFileRoute("/api/clients/$sourceId/dismiss-duplicates")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) =>
        callDb(request, "clients.dismissDuplicates", { sourceId: params.sourceId }),
    }),
  },
});
