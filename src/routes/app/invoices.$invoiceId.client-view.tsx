import { createFileRoute } from "@tanstack/react-router";
import { InvoiceClientViewPage } from "../../client/pages/public-portal";

export const Route = createFileRoute("/invoices/$invoiceId/client-view")({
  staticData: { module: "invoices" },
  component: InvoiceClientViewPage,
});
