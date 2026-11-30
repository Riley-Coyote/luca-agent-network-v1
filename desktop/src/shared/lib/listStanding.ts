import {
  hashKey,
  notifyManager,
  type QueryClient,
  type QueryKey,
  type QueryState,
  useQueryClient,
} from "@tanstack/react-query";
import * as React from "react";

/**
 * The queries a read has answered or failed at least once (WP-68 round 3):
 * only a read answers a list, never rows a live event put in the cache
 * before any read. The marks are kept on the queries themselves, so each
 * community's go with its own query client, and a query made anew is unread.
 */
const readEnded = new WeakSet<object>();

/** Has `client` keep, from now on, which of its queries a read has answered
 *  or failed; the app's clients do from the start (queryClient.ts). */
export function keepListReads(client: QueryClient): void {
  client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated") return;
    const { action } = event;
    if (
      action.type === "error" ||
      (action.type === "success" && !action.manual)
    )
      readEnded.add(event.query);
  });
}

/** Whether a read of `queryKey` has ended in `client`, answered or failed. */
export function listReadEnded(
  client: QueryClient,
  queryKey: QueryKey,
): boolean {
  const query = client.getQueryCache().find({ exact: true, queryKey });
  return query ? readEnded.has(query) : false;
}

/**
 * Where a list stands (WP-68): not answered yet, answered, or failed. It is
 * the outcome of the list's latest read, and it stands while a new read is
 * under way, so a reader can tell "nothing is waiting" from "could not find
 * out".
 */
export type ListStanding = "unanswered" | "answered" | "failed";

/** A list's rows, where it stands, and a way to read it again. */
export type StandingList<Row> = {
  rows: Row[];
  standing: ListStanding;
  retry: () => void;
};

/**
 * Where a list kept in the query cache stands, from what the cache holds for
 * it and whether a read of it has ended (`read`): failed when its latest read
 * failed, even if rows were set by hand from live events since (the cache
 * counts the failure until a read answers); answered when a read brought its
 * rows and no read is under way; otherwise not answered yet, whatever live
 * events put in the cache before any read (WP-68 round 3).
 */
export function queryListStanding(
  state:
    | Pick<QueryState, "fetchFailureCount" | "fetchStatus" | "status">
    | undefined,
  read: boolean,
): ListStanding {
  if (state?.status === "error") return "failed";
  if (state?.status !== "success" || state.fetchStatus !== "idle")
    return "unanswered";
  if (state.fetchFailureCount > 0) return "failed";
  return read ? "answered" : "unanswered";
}

/**
 * Where a list kept in the query cache stands, as the cache tells it when a
 * read of `queryKey` ends. Rows set by hand from a live event are no read of
 * the list, so they never answer it. A list already read before its reader
 * came stands as its reads left it; one only live events have touched has
 * not answered (WP-68 round 3). The standing is told in the same flush as
 * the list's own readers, so it never arrives a render before the rows it
 * speaks for.
 */
export function useQueryListStanding(queryKey: QueryKey): ListStanding {
  const queryClient = useQueryClient();
  const queryHash = hashKey(queryKey);
  const held = React.useCallback(() => {
    const query = queryClient.getQueryCache().get(queryHash);
    return queryListStanding(
      query?.state,
      query ? readEnded.has(query) : false,
    );
  }, [queryClient, queryHash]);
  const [standing, setStanding] = React.useState(held);
  React.useEffect(() => {
    const stop = queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.query.queryHash !== queryHash)
        return;
      const { action } = event;
      const next =
        action.type === "error"
          ? "failed"
          : action.type === "success" && !action.manual
            ? "answered"
            : null;
      // Queued with the list's readers, so both come in one render.
      if (next) notifyManager.schedule(() => setStanding(next));
    });
    // A read that ended before this began to listen.
    setStanding((current) => (current === "unanswered" ? held() : current));
    return stop;
  }, [held, queryClient, queryHash]);
  return standing;
}
