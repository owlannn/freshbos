import { createFileRoute } from "@tanstack/react-router";
import { validateListUrlState } from "../../client/components/kit/list-url-state";
import { EstimatesPage } from "../../client/pages/estimates";

export const Route = createFileRoute("/estimates")({
  staticData: { module: "estimates" },
  validateSearch: validateListUrlState,
  component: EstimatesPage,
});
