import { type QueryKey, useQueryClient } from "@tanstack/react-query";
import * as React from "react";

/**
 * Home's Try again, asking a list again (WP-69 round 3). A first read that
 * never answered has nothing yet, and asked again the library hands back
 * that same read, still waiting: so a read still out is dropped first, then
 * the list is read anew. A read that has failed, or has answered, is simply
 * read again. Only Home's own Try again does this; the list's hook and its
 * options are as they were.
 */
export function useAskAgain() {
  const client = useQueryClient();
  return React.useCallback(
    (queryKey: QueryKey, read: () => unknown) => {
      void client.cancelQueries({ exact: true, queryKey }).then(() => read());
    },
    [client],
  );
}
