/**
 * Which introduction blocks the member closed, kept on the server so they stay closed on every
 * device (GET/POST /api/closed-banners, src/server/ops/closed-banners.ts, #1287).
 */
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiGet, apiSend } from "./api";
import { writeQueryData } from "./query-cache";
import { SESSION_QUERY_KEY } from "./session";
import type { SessionState } from "./session";
import { readStorage, removeStorage, writeStorage } from "./storage";
import { businessStorageKey } from "./tab-business";

export function useClosedBanner(id: string) {
  const qc = useQueryClient();
  const session = qc.getQueryData<SessionState>(SESSION_QUERY_KEY);
  const member = session?.user?.id;
  const queryKey = ["closed-banners", member];
  const legacyKey = `bosbooks:onboard:${id}`;
  const localKey = businessStorageKey(`${legacyKey}:${member}`);
  const query = useQuery({
    queryKey,
    // Render the right height on the first frame, even if the next read is slow or fails.
    initialData: session?.closedBanners,
    initialDataUpdatedAt: qc.getQueryState(SESSION_QUERY_KEY)?.dataUpdatedAt,
    gcTime: Infinity,
    queryFn: () => apiGet<{ data: string[] }>("/api/closed-banners").then((r) => r.data),
    staleTime: 5 * 60_000,
    meta: { silentError: true },
  });
  const { mutate: close } = useMutation({
    mutationFn: () => apiSend<{ data: string[] }>("/api/closed-banners", "POST", { id }),
    onMutate: () => {
      // Kept here until the server has it: a reload or a lost connection can cut the request off.
      writeStorage(localKey, "1");
      removeStorage(legacyKey);
      return writeQueryData(qc, queryKey, [...(qc.getQueryData<string[]>(queryKey) ?? []), id]);
    },
    onSuccess: (r) => {
      removeStorage(localKey);
      // Saves only add IDs. An older reply can arrive after the next page's dismissal.
      qc.setQueryData<string[]>(queryKey, (ids = []) => [...new Set([...ids, ...r.data])]);
    },
  });

  // Closed here but not on the server yet (from before the move, or cut off): send it.
  const closedHere =
    readStorage(localKey) === "1" || readStorage(legacyKey, `fb:onboard:${id}`) === "1";
  const [sendOnLoad] = useState(closedHere);
  const send = sendOnLoad && query.isSuccess;
  useEffect(() => {
    if (send) close();
  }, [send, close]);

  // Nothing while it loads, so a closed block never flashes.
  return { closed: closedHere || query.isPending || Boolean(query.data?.includes(id)), close };
}
