import { createFileRoute } from "@tanstack/react-router";
import {
  BUSINESS_COOKIE,
  BUSINESS_HEADER,
  businessOfToken,
  CLEAR_BUSINESS_COOKIE,
} from "../../../../../server/business-id";
import { apiHandlers, callOp } from "../../../../../server/rpc";

const BACKUPS_PAGE = "/settings/backups";

function stripBusinessCookie(cookieHeader: string): string {
  return cookieHeader
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part && !part.startsWith(`${BUSINESS_COOKIE}=`))
    .join("; ");
}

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
        const stateBusiness = state ? businessOfToken(state) : null;
        const isPrimaryState = Boolean(state?.startsWith("primary."));

        let request = incoming;
        if (stateBusiness) {
          const headers = new Headers(incoming.headers);
          headers.set(BUSINESS_HEADER, stateBusiness);
          request = new Request(incoming.url, { method: incoming.method, headers });
        } else if (isPrimaryState && incoming.headers.has("cookie")) {
          const headers = new Headers(incoming.headers);
          const cleaned = stripBusinessCookie(headers.get("cookie") ?? "");
          if (cleaned) headers.set("cookie", cleaned);
          else headers.delete("cookie");
          request = new Request(incoming.url, { method: incoming.method, headers });
        }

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
              ? "Sign in to Freshbos, then connect Google Drive again."
              : result.error,
          );
        }
        const headers = new Headers({ Location: `${target.pathname}${target.search}` });
        if (result.ok) {
          if (stateBusiness) {
            headers.append(
              "Set-Cookie",
              `${BUSINESS_COOKIE}=${stateBusiness}; Path=/; SameSite=Lax; Max-Age=31536000`,
            );
          } else if (isPrimaryState) {
            headers.append("Set-Cookie", CLEAR_BUSINESS_COOKIE);
          }
        }
        for (const [name, value] of result.headers) headers.append(name, value);
        return new Response(null, { status: 303, headers });
      },
    }),
  },
});
