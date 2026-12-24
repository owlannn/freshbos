/**
 * "These clients have a retainer in FreshBooks": the clients a FreshBooks import couldn't bring the
 * retainer over for (#435), each with a link that opens Set Up Retainer. Shown in the import summary
 * and on the Retainers page until each client has a retainer or is marked "No longer needed".
 * Server: src/server/ops/retainer-setup.ts.
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { apiGet, apiSend, errorMessage } from "../lib/api";
import { writeQueryData } from "../lib/query-cache";
import { useCanRequest } from "../lib/can";
import { useToast } from "./toast";

type SetupClient = { sourceId: string; name: string };

const LIST_PATH = "/api/retainers/setup";
const DISMISS_PATH = "/api/retainers/setup/dismiss";
/** Under the retainers' key, so creating, deleting or restoring a retainer reloads the list. */
const QUERY_KEY = ["resources", "retainers", "setup"] as const;
const SHOWN = 10;

export function RetainerSetupNotice() {
  const can = useCanRequest();
  const qc = useQueryClient();
  const toast = useToast();
  const [showAll, setShowAll] = useState(false);
  const { data } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: () => apiGet<{ data: SetupClient[] }>(LIST_PATH),
    enabled: can("GET", LIST_PATH),
    // An import, a merge or a deleted client changes the list too.
    refetchOnMount: "always",
  });
  const dismiss = useMutation({
    mutationFn: (clientSourceIds: string[]) =>
      apiSend<{ data: SetupClient[] }>(DISMISS_PATH, "POST", { clientSourceIds }),
    onSuccess: (res) => writeQueryData(qc, QUERY_KEY, { data: res.data }),
    onError: (err) => toast(errorMessage(err, "Couldn't update the list"), "error"),
  });

  const clients = data?.data ?? [];
  if (!clients.length) return null;
  const canDismiss = can("POST", DISMISS_PATH);
  const shown = showAll ? clients : clients.slice(0, SHOWN);
  return (
    <section
      className="notice"
      aria-label="Retainers to set up"
      style={{ display: "grid", gap: 8, marginBottom: 16 }}
    >
      <strong>These clients have a retainer in FreshBooks</strong>
      <span style={{ fontSize: 13.5 }}>
        FreshBooks&apos; API doesn&apos;t list retainers, so they weren&apos;t imported. Set each
        one up again here.
      </span>
      <ul style={{ margin: 0, padding: 0, listStyle: "none", display: "grid", gap: 6 }}>
        {shown.map((c) => (
          <li
            key={c.sourceId}
            style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 12px" }}
          >
            <span style={{ fontWeight: 600 }}>{c.name}</span>
            <Link
              className="text-link"
              to="/clients/$clientId"
              params={{ clientId: c.sourceId }}
              search={{ new: "retainer" } as never}
              aria-label={`Set Up Retainer for ${c.name}`}
            >
              Set Up Retainer
            </Link>
            {canDismiss ? (
              <button
                type="button"
                className="btn sm"
                disabled={dismiss.isPending}
                aria-label={`No longer needed for ${c.name}`}
                onClick={() => dismiss.mutate([c.sourceId])}
              >
                No longer needed
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {clients.length > SHOWN || (canDismiss && clients.length > 1) ? (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          {clients.length > SHOWN ? (
            <button type="button" className="btn sm" onClick={() => setShowAll(!showAll)}>
              {showAll ? "Show fewer" : `Show all ${clients.length}`}
            </button>
          ) : null}
          {canDismiss && clients.length > 1 ? (
            <button
              type="button"
              className="btn sm"
              disabled={dismiss.isPending}
              onClick={() => dismiss.mutate(clients.map((c) => c.sourceId))}
            >
              Dismiss all {clients.length}
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
