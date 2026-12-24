import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** GET /api/invoices/:sourceId/client-view: the invoice as its client sees it, read-only and without a share token. */
export const Route = createFileRoute("/api/invoices/$sourceId/client-view")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "public.invoiceClientView", { sourceId: params.sourceId }),
    }),
  },
});
