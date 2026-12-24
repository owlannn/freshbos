import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../../server/rpc";

/** POST /api/portal/saved-cards/:methodId/default: the account holder picks their default saved card (#1252). */
export const Route = createFileRoute("/api/portal/saved-cards/$methodId/default")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) =>
        callDb(request, "portal.setDefaultSavedMethod", { methodId: params.methodId }),
    }),
  },
});
