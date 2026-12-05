import * as React from "react";

import { useQuery } from "@tanstack/react-query";

import {
  ALL_RUNTIME_TASKS_KEY,
  useAllRuntimeTasks,
} from "@/features/capabilities/useAllRuntimeTasks";
import { listAllRuntimeTasks } from "@/shared/api/tauriRuntimeTasks";
import type { NotificationSettings } from "@/features/notifications/hooks";
import { sendDesktopNotification } from "@/features/notifications/lib/desktop";
import {
  type FollowedNeed,
  followedNeeds,
  followedNotification,
  takeNewNeeds,
} from "@/features/notifications/lib/followedNotifications";
import {
  playNotificationSound,
  resolveSlotSound,
} from "@/features/notifications/lib/sound";
import { shouldNotifyWaitingCard } from "@/shared/lib/waitingOnYou";

/** Which needs were considered, and each notification's random click id
 *  mapped to the hand-off row it opens. Reset on a community switch. */
const memory = { considered: new Set<string>(), seeded: false };
const clickRows = new Map<string, string>();
const MAX_CLICK_IDS = 64;

/** Forget what was considered and every click id (community switch). */
export function resetFollowedNeedsYouNotifications() {
  memory.considered.clear();
  memory.seeded = false;
  clickRows.clear();
}

/** The hand-off row a notification's click id opens, if still known. */
export function followedRowForNotification(id: string): string | null {
  return clickRows.get(id) ?? null;
}

function clickIdFor(taskId: string): string {
  const id = crypto.randomUUID();
  clickRows.set(id, taskId);
  while (clickRows.size > MAX_CLICK_IDS) {
    const oldest = clickRows.keys().next().value;
    if (oldest === undefined) break;
    clickRows.delete(oldest);
  }
  return id;
}

/**
 * A followed message's session starts needing you, and tells you (WP-80,
 * Decided 3): one desktop notification per occurrence, through the waiting
 * cards' own rules (the same switches, never while you are looking at that
 * conversation, asked again just before it shows, a random id for the
 * click). Clicking opens the conversation at the hand-off's row.
 */
export function useFollowedNeedsYouNotifications({
  activeChannelId,
  mutedChannelIds,
  settings,
}: {
  activeChannelId: string | null;
  mutedChannelIds?: ReadonlySet<string>;
  settings: NotificationSettings;
}) {
  const tasks = useAllRuntimeTasks();
  // Seeded only from a real list: what already needed you before this
  // window read it never notifies.
  const loaded = useQuery({
    queryKey: ALL_RUNTIME_TASKS_KEY,
    queryFn: listAllRuntimeTasks,
    enabled: false,
  }).isSuccess;
  const needs = React.useMemo(() => followedNeeds(tasks), [tasks]);
  const open = React.useRef<ReadonlySet<string>>(new Set());
  open.current = new Set(needs.map((need) => need.key));

  const deliver = React.useEffectEvent((need: FollowedNeed) => {
    const notify = shouldNotifyWaitingCard({
      alreadyConsidered: false,
      appInFront: typeof document !== "undefined" && document.hasFocus(),
      conversationId: need.conversationId,
      conversationMuted: mutedChannelIds?.has(need.conversationId) ?? false,
      desktopEnabled: settings.desktopEnabled,
      directMessageAlertsEnabled: settings.slotAlertsEnabled.dm,
      stillOpen: open.current.has(need.key),
      viewingConversationId: activeChannelId,
    });
    if (!notify) return;
    const { body, title } = followedNotification(need);
    void sendDesktopNotification({
      body,
      stillWanted: () => open.current.has(need.key),
      target: {
        channelId: need.conversationId,
        eventId: null,
        kind: null,
        followedRowClickId: clickIdFor(need.taskId),
      },
      title,
    }).then((didSend) => {
      if (didSend) playNotificationSound(resolveSlotSound(settings, "dm"));
    });
  });

  React.useEffect(() => {
    if (!loaded) return;
    for (const need of takeNewNeeds(memory, needs)) deliver(need);
  }, [loaded, needs]);
}
