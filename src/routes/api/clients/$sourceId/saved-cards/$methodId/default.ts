import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../../../server/rpc";

/** POST /api/clients/:sourceId/saved-cards/:methodId/default: makes it the client's default saved card (#1252). */
export const Route = createFileRoute("/api/clients/$sourceId/saved-cards/$methodId/default")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) =>
        callDb(request, "clients.setDefaultSavedMethod", {
          sourceId: params.sourceId,
          methodId: params.methodId,
        }),
    }),
  },
});
