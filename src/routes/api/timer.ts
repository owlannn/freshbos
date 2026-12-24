import { createFileRoute } from "@tanstack/react-router";
import { SaveTimerInput } from "../../server/ops/domain-timer";
import { apiHandlers, callDb, readJson } from "../../server/rpc";

/**
 * GET / PUT / DELETE /api/timer: the signed-in member's active timer, synced across devices (#695).
 */
export const Route = createFileRoute("/api/timer")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "timer.get"),
      PUT: async ({ request }) =>
        callDb(request, "timer.save", await readJson(request, SaveTimerInput)),
      DELETE: ({ request }) => {
        const updatedAtMs = new URL(request.url).searchParams.get("updatedAtMs");
        return callDb(
          request,
          "timer.clear",
          updatedAtMs === null ? {} : { updatedAtMs: Number(updatedAtMs) },
        );
      },
    }),
  },
});
