import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** POST /api/agreements/:sourceId/restore: brings back a soft-deleted agreement. */
export const Route = createFileRoute("/api/agreements/$sourceId/restore")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) =>
        callDb(request, "agreements.restore", { sourceId: params.sourceId }),
    }),
  },
});
