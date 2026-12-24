import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callOp, opResponse } from "../../server/rpc";
import { APP_COMMIT, APP_VERSION } from "../../shared/version";

/**
 * GET /api/health: `version` and `commit` are the database Durable Object's, `worker` the Worker's.
 * They can differ for a few minutes after a deploy (docs/updating.md, #1212).
 */
export const Route = createFileRoute("/api/health")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request }) => {
        const result = await callOp(request, "system.health");
        if (!result.ok) return opResponse(result);
        const worker = { version: APP_VERSION, commit: APP_COMMIT };
        return opResponse({ ...result, data: { ...result.data, worker } });
      },
    }),
  },
});
