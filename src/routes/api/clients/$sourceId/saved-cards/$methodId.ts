import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../../server/rpc";

/** DELETE /api/clients/:sourceId/saved-cards/:methodId: removes one of the client's saved cards (#1252). */
export const Route = createFileRoute("/api/clients/$sourceId/saved-cards/$methodId")({
  server: {
    handlers: apiHandlers({
      DELETE: ({ request, params }) =>
        callDb(request, "clients.removeSavedMethod", {
          sourceId: params.sourceId,
          methodId: params.methodId,
        }),
    }),
  },
});
