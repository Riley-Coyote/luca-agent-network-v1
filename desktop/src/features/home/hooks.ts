import { useQuery } from "@tanstack/react-query";

import { getHomeFeed, getOwnerNativeInbox } from "@/shared/api/tauri";
import type { HomeFeedResponse } from "@/shared/api/types";
import { useRelayConnection } from "@/shared/api/useRelayConnection";

/**
 * The feed with the moment it was read set aside. Each read stamps a new
 * time, so a reader that never shows it would redraw every 30 s for a feed
 * that did not change; through this it keeps the same data (WP-88).
 */
export function feedWithoutReadTime(
  response: HomeFeedResponse,
): HomeFeedResponse {
  return response.meta.generatedAt === 0
    ? response
    : { ...response, meta: { ...response.meta, generatedAt: 0 } };
}

export function useHomeFeedQuery(options?: {
  select?: (response: HomeFeedResponse) => HomeFeedResponse;
}) {
  const connectionState = useRelayConnection();
  const connected = connectionState === "connected";

  return useQuery({
    queryKey: ["home-feed"],
    queryFn: () =>
      getHomeFeed({
        limit: 50,
        types: "mentions,needs_action,activity,agent_activity",
      }),
    staleTime: 15_000,
    gcTime: 5 * 60 * 1_000,
    // Pause background polling on degraded/stalled/disconnected connections.
    // The relay can't serve the request anyway, and the spurious failures
    // consume quota that the recovery path needs.
    refetchInterval: connected ? 30_000 : false,
    select: options?.select,
  });
}

export function useOwnerNativeInboxQuery() {
  const connectionState = useRelayConnection();
  const connected = connectionState === "connected";

  return useQuery({
    queryKey: ["owner-native-inbox"],
    queryFn: () => getOwnerNativeInbox({ limit: 100 }),
    enabled: connected,
    staleTime: 15_000,
    gcTime: 5 * 60 * 1_000,
    refetchInterval: connected ? 30_000 : false,
    // A native source failure is represented by the command's source reports.
    // A missing/unregistered bridge should remain a quiet compatibility gap,
    // not a retry loop that disrupts the legacy Inbox.
    retry: false,
  });
}
