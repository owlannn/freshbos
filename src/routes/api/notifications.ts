import { createFileRoute } from "@tanstack/react-router";
import { query, queryInt } from "../../server/ops/domain-http";
import { ApiError, apiHandlers, callDb } from "../../server/rpc";

/** GET /api/notifications[?limit=&offset=&filter=all|unread]: activity with the signed-in user's read state. */
export const Route = createFileRoute("/api/notifications")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => {
        const rawFilter = query(request, "filter");
        if (rawFilter !== undefined && rawFilter !== "all" && rawFilter !== "unread") {
          throw new ApiError(400, 'filter must be "all" or "unread"');
        }
        return callDb(request, "notifications.list", {
          limit: queryInt(request, "limit"),
          offset: queryInt(request, "offset"),
          ...(rawFilter !== undefined ? { filter: rawFilter } : {}),
        });
      },
    }),
  },
});
