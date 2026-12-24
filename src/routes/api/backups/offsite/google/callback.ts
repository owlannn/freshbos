import { createFileRoute } from "@tanstack/react-router";
import { oauthCallbackBusiness } from "../../../../../server/business-id";
import { apiHandlers, callOp } from "../../../../../server/rpc";

const BACKUPS_PAGE = "/settings/backups";

/**
 * GET /api/backups/offsite/google/callback: Google OAuth redirect target for off-site backups (#939).
 * Routes to the exact business carried in `state` (so multi-business installs share one redirect
 * URI), verifies state, exchanges the code, saves the sealed refresh token, and redirects back to
 * Settings → Backups.
 */
export const Route = createFileRoute("/api/backups/offsite/google/callback")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request: incoming }) => {
        const params = new URL(incoming.url).searchParams;
        const pick = (name: string, max: number) => params.get(name)?.slice(0, max) || undefined;
        const state = pick("state", 200);
        const { request, cookie } = oauthCallbackBusiness(incoming, state);
        const result = await callOp(request, "backups.offsite.google.callback", {
          code: pick("code", 2000),
          state,
          error: pick("error", 200),
          error_description: pick("error_description", 500),
        });
        const target = new URL(BACKUPS_PAGE, incoming.url);
        if (result.ok) {
          target.searchParams.set("google", "connected");
        } else {
          target.searchParams.set(
            "google_error",
            result.status === 401
              ? "Sign in to BosBooks, then connect Google Drive again."
              : result.error,
          );
        }
        const headers = new Headers({ Location: `${target.pathname}${target.search}` });
        if (result.ok && cookie) headers.append("Set-Cookie", cookie);
        for (const [name, value] of result.headers) headers.append(name, value);
        return new Response(null, { status: 303, headers });
      },
    }),
  },
});
