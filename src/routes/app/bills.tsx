import { createFileRoute } from "@tanstack/react-router";
import { validateBillListSearch } from "../../client/lib/bill-search";
import { BillsPage } from "../../client/pages/expenses";

export const Route = createFileRoute("/bills")({
  staticData: { module: "bills" },
  validateSearch: validateBillListSearch,
  component: BillsPage,
});
