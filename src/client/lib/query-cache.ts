import type { QueryClient, QueryKey } from "@tanstack/react-query";

/**
 * Put a mutation's answer in the cache. A load that started before the mutation
 * (a first load, or a stale refetch) is cancelled first: otherwise it finishes
 * later and its older list replaces the answer (#1241).
 */
export async function writeQueryData<T>(qc: QueryClient, queryKey: QueryKey, data: T) {
  await qc.cancelQueries({ queryKey });
  qc.setQueryData(queryKey, data);
}

/**
 * Reload a query after a mutation. `invalidateQueries` alone joins a first load
 * that is still running (it only cancels a refetch when there is data already),
 * so it can resolve with the list from before the mutation (#1241). Cancelling
 * first makes the refetch a fresh request.
 */
export async function refetchAfterMutation(qc: QueryClient, queryKey: QueryKey) {
  await qc.cancelQueries({ queryKey });
  await qc.invalidateQueries({ queryKey });
}
