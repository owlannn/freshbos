import { createFileRoute } from "@tanstack/react-router";
import { CloseBannerInput } from "../../server/ops/closed-banners";
import { apiHandlers, callDb, readJson } from "../../server/rpc";

/** GET/POST /api/closed-banners: the introduction blocks the signed-in member closed ({ id } adds one). */
export const Route = createFileRoute("/api/closed-banners")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "banners.closed"),
      POST: async ({ request }) =>
        callDb(request, "banners.close", await readJson(request, CloseBannerInput)),
    }),
  },
});
