import { createFileRoute } from "@tanstack/react-router";
import { TemplateBody } from "../../../server/ops/agreements";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** GET /api/agreements/templates and POST (a new template). */
export const Route = createFileRoute("/api/agreements/templates")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => {
        const q = new URL(request.url).searchParams;
        const deleted = q.get("deleted") === "1" || q.get("deleted") === "true" || undefined;
        return callDb(request, "agreements.templates", deleted ? { deleted } : undefined);
      },
      POST: async ({ request }) =>
        callDb(request, "agreements.saveTemplate", {
          body: await readJson(request, TemplateBody),
        }),
    }),
  },
});
