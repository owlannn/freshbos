import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/**
 * GET /api/retainers/setup: clients with a retainer in FreshBooks that don't have one here yet,
 * for members who can set up retainers.
 */
export const Route = createFileRoute("/api/retainers/setup")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "retainers.setup.list"),
    }),
  },
});
