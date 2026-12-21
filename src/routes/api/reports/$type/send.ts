import { createFileRoute } from "@tanstack/react-router";
import { ReportSendInput } from "../../../../server/ops/domain-reporting";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/**
 * POST /api/reports/:type/send: emails the report as a PDF or CSV attachment (More Actions → Send…,
 * #962). The body has the report's query (start, end, asOf, currency, method, filters, sort) and
 * to, cc, subject, message and format ("pdf" or "csv"). Allowed to whoever may view the report.
 */
export const Route = createFileRoute("/api/reports/$type/send")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) =>
        callDb(request, "reports.send", {
          ...(await readJson(request, ReportSendInput.omit({ type: true }))),
          type: params.type,
        }),
    }),
  },
});
