import { createFileRoute } from "@tanstack/react-router";
import { validateListUrlState } from "../../client/components/kit/list-url-state";
import { ClientsPage } from "../../client/pages/clients";

export const Route = createFileRoute("/clients")({
  staticData: { module: "clients" },
  validateSearch: validateListUrlState,
  component: ClientsPage,
});
