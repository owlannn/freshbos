import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** DELETE /api/portal/saved-cards/:methodId: the account holder removes one of their saved cards (#1252). */
export const Route = createFileRoute("/api/portal/saved-cards/$methodId")({
  server: {
    handlers: apiHandlers({
      DELETE: ({ request, params }) =>
        callDb(request, "portal.removeSavedMethod", { methodId: params.methodId }),
    }),
  },
});
