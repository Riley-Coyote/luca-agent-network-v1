import { QueryClient } from "@tanstack/react-query";

import { keepListReads } from "@/shared/lib/listStanding";

export function createBuzzQueryClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: 1,
        refetchOnWindowFocus: false,
        networkMode: "always",
        gcTime: 5 * 60 * 1_000,
      },
      mutations: {
        networkMode: "always",
      },
    },
  });
  // From its first read on, so a list only live events have touched is
  // never taken as answered (WP-68 round 3).
  keepListReads(client);
  return client;
}
