import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

const Body = z.object({ read: z.boolean() });

/** PATCH /api/notifications/:id { read: boolean }: mark a single notification read or unread. */
export const Route = createFileRoute("/api/notifications/$id")({
  server: {
    handlers: apiHandlers({
      PATCH: async ({ request, params }) => {
        const body = await readJson(request, Body);
        return callDb(request, "notifications.setRead", { id: params.id, read: body.read });
      },
    }),
  },
});
