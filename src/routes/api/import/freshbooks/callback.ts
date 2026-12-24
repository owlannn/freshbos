import { createFileRoute } from "@tanstack/react-router";
import { oauthCallbackBusiness } from "../../../../server/business-id";
import { apiHandlers, callOp } from "../../../../server/rpc";

const IMPORT_PAGE = "/settings/import";

/**
 * The OAuth redirect URI registered in the FreshBooks app. FreshBooks sends the browser here with
 * `code` and `state`; the op of the business the state names checks it, exchanges the code and
 * discovers the FreshBooks businesses. The browser always ends up back on the import page, with the
 * outcome in the query string.
 */
export const Route = createFileRoute("/api/import/freshbooks/callback")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request: incoming }) => {
        const params = new URL(incoming.url).searchParams;
        // Trimmed to the op's input limits, so a long error_description from FreshBooks can't turn into a validation error.
        const pick = (name: string, max: number) => params.get(name)?.slice(0, max) || undefined;
        const state = pick("state", 200);
        const { request, cookie } = oauthCallbackBusiness(incoming, state);
        const result = await callOp(request, "import.freshbooks.callback", {
          code: pick("code", 2000),
          state,
          error: pick("error", 200),
          error_description: pick("error_description", 500),
        });
        const target = new URL(IMPORT_PAGE, incoming.url);
        if (result.ok) target.searchParams.set("connected", "1");
        else
          target.searchParams.set(
            "error",
            result.status === 401
              ? "Sign in to BosBooks, then connect FreshBooks again."
              : result.error,
          );
        const headers = new Headers({ Location: `${target.pathname}${target.search}` });
        if (result.ok && cookie) headers.append("Set-Cookie", cookie);
        for (const [name, value] of result.headers) headers.append(name, value);
        return new Response(null, { status: 303, headers });
      },
    }),
  },
});
