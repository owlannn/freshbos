import { createFileRoute } from "@tanstack/react-router";
import { query, queryInt } from "../../server/ops/domain-http";
import { apiHandlers, callDbList } from "../../server/rpc";

/** Sent emails per Durable Object call when the whole list is streamed (bodies included). */
const EMAILS_PER_CALL = 200;

/**
 * GET /api/emails?entityType=&entitySourceId=&clientSourceId=&q=&limit=&offset=: sent emails,
 * newest first. With `limit` (at most 500), one page and `nextOffset` (null on the last page).
 * Without it, every matching email, streamed a page at a time (#899).
 */
export const Route = createFileRoute("/api/emails")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDbList(
          request,
          "emails.list",
          {
            entityType: query(request, "entityType"),
            entitySourceId: query(request, "entitySourceId"),
            clientSourceId: query(request, "clientSourceId"),
            q: query(request, "q"),
            limit: queryInt(request, "limit"),
            offset: queryInt(request, "offset"),
          },
          EMAILS_PER_CALL,
        ),
    }),
  },
});
