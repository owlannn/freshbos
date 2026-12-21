import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../../server/rpc";

/** POST /api/agreements/templates/:templateId/restore: brings back a soft-deleted template. */
export const Route = createFileRoute("/api/agreements/templates/$templateId/restore")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) =>
        callDb(request, "agreements.restoreTemplate", { sourceId: params.templateId }),
    }),
  },
});
