import * as React from "react";

import { useAppShell } from "@/app/AppShellContext";
import { newestMainFlowReadAt } from "@/features/messages/lib/threading";
import type { RelayEvent } from "@/shared/api/types";

/**
 * While a conversation's main flow is on screen in the main window it is being
 * read: its marker goes to the newest main-flow message by the passive path,
 * as on the conversation page. For the places that show a conversation
 * besides that page (the mini chat, Home's Luca panel).
 */
export function useReadWhileShown({
  channelId,
  isMember,
  messages,
  shown,
}: {
  channelId: string | null;
  isMember: boolean | undefined;
  messages: RelayEvent[] | undefined;
  shown: boolean;
}) {
  const { markChannelRead } = useAppShell();
  const readAt = React.useMemo(
    () => newestMainFlowReadAt(messages ?? []),
    [messages],
  );
  React.useEffect(() => {
    if (!shown || !channelId || isMember === false) return;
    markChannelRead(channelId, readAt, { topLevelOnly: true });
  }, [shown, channelId, isMember, readAt, markChannelRead]);
}
