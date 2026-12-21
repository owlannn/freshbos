import { createFileRoute } from "@tanstack/react-router";
import { forgotPasswordResponse } from "../../../server/auth/forgot-password";
import { apiHandlers } from "../../../server/rpc";

/** POST /api/auth/magic-link: older name for POST /api/auth/forgot-password. */
export const Route = createFileRoute("/api/auth/magic-link")({
  server: {
    handlers: apiHandlers({
      POST: ({ request }) => forgotPasswordResponse(request),
    }),
  },
});
