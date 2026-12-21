import { createFileRoute } from "@tanstack/react-router";
import { query, queryFlag, queryInt } from "../../../server/ops/domain-http";
import { apiHandlers, callDbPage } from "../../../server/rpc";

/**
 * GET /api/bills/list?view=&q=&status=&vendor=&aging=&from=&to=&currency=&sort=&dir=&offset=&limit=&all=1:
 * the Bills list, filtered, sorted, paged and totalled on the server
 * (src/server/ops/domain-list-pages-documents.ts).
 */
export const Route = createFileRoute("/api/bills/list")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDbPage(request, "bills.listPage", {
          view: query(request, "view") as "active" | "archived" | "deleted" | undefined,
          q: query(request, "q"),
          status: query(request, "status"),
          vendor: query(request, "vendor"),
          aging: query(request, "aging"),
          from: query(request, "from"),
          to: query(request, "to"),
          currency: query(request, "currency"),
          sort: query(request, "sort") as "vendor" | "date" | "amount" | undefined,
          dir: query(request, "dir") as "asc" | "desc" | undefined,
          offset: queryInt(request, "offset"),
          limit: queryInt(request, "limit"),
          all: queryFlag(request, "all") || undefined,
        }),
    }),
  },
});
