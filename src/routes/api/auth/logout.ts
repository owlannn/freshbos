import { createFileRoute } from "@tanstack/react-router";
import { LogoutInput } from "../../../server/ops/auth";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** POST /api/auth/logout: revokes the session, clears this browser's push subscription, and clears the cookie. */
export const Route = createFileRoute("/api/auth/logout")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "auth.logout", await readJson(request, LogoutInput)),
    }),
  },
});
